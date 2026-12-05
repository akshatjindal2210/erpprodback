/**
 * ims_shortage — status + remarks JSONB (idempotent boot). Manual: export `down`.
 * status: 0 Pending · 1 Approved · 2 Rejected · 3 Cancelled · 4 Accepted
 * remarks: [{ remark, status, by, at }, ...]
 * After backfill: drop accepted_remark + is_accepted
 */
import dbQuery from "../../config/db/db.js";
import { IMS_TABLES as T } from "../../config/db/dbTables.js";
import { columnExists, dropColumnIfExists, ensureColumns, ensureIndexes, patchCol } from "../../config/db/ensureDbColumns.js";

const TABLE = T.SHORTAGE;

const isoAt = (col) => `to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

async function tableExists() {
  const rows = await dbQuery(
    `SELECT 1 FROM information_schema.tables
     WHERE table_schema = 'public' AND table_name = $1 LIMIT 1`,
    [TABLE]
  );
  return Boolean(rows?.length);
}

async function remarksIsJsonb() {
  const rows = await dbQuery(
    `SELECT data_type, udt_name FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = $1 AND column_name = 'remarks'`,
    [TABLE]
  );
  const row = rows?.[0];
  if (!row) return false;
  return String(row.data_type).toLowerCase() === "jsonb" || String(row.udt_name).toLowerCase() === "jsonb";
}

/** TEXT remarks → JSONB array (staging column). */
async function convertRemarksToJsonb() {
  if (await remarksIsJsonb()) return;

  await ensureColumns(dbQuery, TABLE, [patchCol("remarks_json", "JSONB")]);

  await dbQuery(`
    UPDATE ${TABLE} SET remarks_json = CASE
      WHEN remarks IS NULL OR BTRIM(remarks::text) = '' THEN '[]'::jsonb
      ELSE jsonb_build_array(jsonb_build_object(
        'remark', BTRIM(remarks::text),
        'status', status,
        'by', COALESCE(NULLIF(BTRIM(created_by), ''), 'system'),
        'at', COALESCE(${isoAt("created_at")}, ${isoAt("NOW()")})
      ))
    END
    WHERE remarks_json IS NULL
  `);

  // If old TEXT was already a JSON array, prefer that parse (else keep single-entry above).
  await dbQuery(`
    DO $$
    DECLARE r RECORD;
    BEGIN
      FOR r IN
        SELECT id, remarks::text AS raw FROM ${TABLE}
        WHERE remarks IS NOT NULL AND LEFT(BTRIM(remarks::text), 1) = '['
      LOOP
        BEGIN
          UPDATE ${TABLE}
          SET remarks_json = BTRIM(r.raw)::jsonb
          WHERE id = r.id AND jsonb_typeof(BTRIM(r.raw)::jsonb) = 'array';
        EXCEPTION WHEN others THEN
          NULL;
        END;
      END LOOP;
    END $$;
  `);

  await dbQuery(`ALTER TABLE ${TABLE} DROP COLUMN IF EXISTS remarks`);
  await dbQuery(`ALTER TABLE ${TABLE} RENAME COLUMN remarks_json TO remarks`);
  await dbQuery(`ALTER TABLE ${TABLE} ALTER COLUMN remarks SET DEFAULT '[]'::jsonb`);
}

/** accepted_remark text → remarks entry, then drop column. */
async function mergeAndDropAcceptedRemark() {
  if (!(await columnExists(dbQuery, TABLE, "accepted_remark"))) return;

  await dbQuery(`
    UPDATE ${TABLE} s
    SET remarks = COALESCE(s.remarks, '[]'::jsonb) || jsonb_build_array(jsonb_build_object(
      'remark', BTRIM(s.accepted_remark),
      'status', CASE WHEN s.status = 3 THEN 3 ELSE 2 END,
      'by', COALESCE(NULLIF(BTRIM(s.updated_by), ''), NULLIF(BTRIM(s.created_by), ''), 'system'),
      'at', COALESCE(${isoAt("s.updated_at")}, ${isoAt("s.created_at")}, ${isoAt("NOW()")})
    ))
    WHERE s.accepted_remark IS NOT NULL
      AND BTRIM(s.accepted_remark) <> ''
      AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(COALESCE(s.remarks, '[]'::jsonb)) el
        WHERE BTRIM(COALESCE(el->>'remark', '')) = BTRIM(s.accepted_remark)
      )
  `);

  await dropColumnIfExists(dbQuery, TABLE, "accepted_remark");
}

export default async function up() {
  if (!(await tableExists())) return;

  await dbQuery(`ALTER TABLE ${TABLE} DROP CONSTRAINT IF EXISTS ims_shortage_type_check`);
  await ensureColumns(dbQuery, TABLE, [patchCol("status", "SMALLINT NOT NULL DEFAULT 0")]);

  // 1) status from legacy flags (or heal old dual-write: accepted was status=1 + docno)
  if (await columnExists(dbQuery, TABLE, "is_accepted")) {
    await dbQuery(`
      UPDATE ${TABLE} SET status = CASE
        WHEN is_accepted = true THEN 4
        WHEN is_accepted = false AND COALESCE(approved, false) = false THEN 2
        WHEN is_accepted = false AND approved = true THEN 3
        WHEN approved = true THEN 1
        ELSE 0
      END
    `);
  } else {
    // Already dropped is_accepted: JC-linked Approved rows were Production-accepted.
    await dbQuery(`
      UPDATE ${TABLE}
      SET status = 4
      WHERE status = 1 AND docno IS NOT NULL AND COALESCE(is_deleted, false) = false
    `);
  }

  // 2) remarks TEXT → JSONB
  await convertRemarksToJsonb();

  // 3) accepted_remark → remarks, drop column
  await mergeAndDropAcceptedRemark();

  // 4) drop is_accepted (status is enough)
  if (await columnExists(dbQuery, TABLE, "is_accepted")) {
    await dbQuery(`DROP INDEX IF EXISTS idx_shortage_is_accepted`);
    await dropColumnIfExists(dbQuery, TABLE, "is_accepted");
  }

  await ensureIndexes(dbQuery, [
    `CREATE INDEX IF NOT EXISTS idx_shortage_status ON ${TABLE}(status) WHERE is_deleted = false`,
  ]);
}

/** Manual rollback only. */
export async function down() {
  if (!(await tableExists())) return;

  await dbQuery(`DROP INDEX IF EXISTS idx_shortage_status`);

  if (await remarksIsJsonb()) {
    await ensureColumns(dbQuery, TABLE, [patchCol("remarks_text", "TEXT")]);
    await dbQuery(`
      UPDATE ${TABLE} SET remarks_text = CASE
        WHEN remarks IS NULL THEN NULL
        WHEN jsonb_typeof(remarks) = 'array' AND jsonb_array_length(remarks) > 0
          THEN NULLIF(BTRIM(remarks->-1->>'remark'), '')
        ELSE NULLIF(BTRIM(remarks::text), '')
      END
    `);
    await dbQuery(`ALTER TABLE ${TABLE} DROP COLUMN IF EXISTS remarks`);
    await dbQuery(`ALTER TABLE ${TABLE} RENAME COLUMN remarks_text TO remarks`);
  }

  if (await columnExists(dbQuery, TABLE, "status")) {
    await dbQuery(`ALTER TABLE ${TABLE} DROP COLUMN IF EXISTS status`);
  }
  if (!(await columnExists(dbQuery, TABLE, "accepted_remark"))) {
    await ensureColumns(dbQuery, TABLE, [patchCol("accepted_remark", "TEXT")]);
  }
  if (!(await columnExists(dbQuery, TABLE, "is_accepted"))) {
    await ensureColumns(dbQuery, TABLE, [patchCol("is_accepted", "BOOLEAN")]);
  }
}
