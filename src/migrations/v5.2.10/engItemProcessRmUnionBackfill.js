/** Reshape + RM upsert. Manual: …RmUnionBackfill.js [dry]
 * Approval = row columns only (is_approved / approved_by / approved_at). Not inside process JSON.
 */
import dbQuery, { withTransaction } from "../../config/db/db.js";
import { ENGINEERING_TABLES as E, RMSTORE_TABLES as R } from "../../config/db/dbTables.js";
import { columnExists } from "../../config/db/ensureDbColumns.js";

const TAG = "[v5.2.10 engRmUnion]";
const IP = E.ITEM_PROCESS;
const MP = R.MASTER_PRODUCTION;
const TMP = `${IP}_item_pk_mig`;

async function hasOldShape() {
  return (await columnExists(dbQuery, IP, "id")) && (await columnExists(dbQuery, IP, "type"));
}
async function hasNewShape() {
  return (
    (await columnExists(dbQuery, IP, "item_dcode")) &&
    (await columnExists(dbQuery, IP, "prime_process")) &&
    (await columnExists(dbQuery, IP, "finish_process")) &&
    !(await columnExists(dbQuery, IP, "id"))
  );
}

function cleanProcess(process) {
  if (process == null || typeof process !== "object") return process;
  const { is_approved: _a, approved_by: _b, approved_at: _c, ...rest } = process;
  return rest;
}

function pickAudit(a = {}, b = {}) {
  const approved = a.is_approved === true || b.is_approved === true;
  return {
    rm_items: Array.isArray(a.rm_items) && a.rm_items.length ? a.rm_items : Array.isArray(b.rm_items) ? b.rm_items : [],
    is_deleted: a.is_deleted === true && b.is_deleted === true,
    deleted_by: a.deleted_by ?? b.deleted_by ?? null,
    deleted_at: a.deleted_at ?? b.deleted_at ?? null,
    created_by: a.created_by ?? b.created_by ?? null,
    created_at: a.created_at ?? b.created_at ?? null,
    updated_by: a.updated_by ?? b.updated_by ?? a.created_by ?? b.created_by ?? null,
    updated_at: a.updated_at ?? b.updated_at ?? a.created_at ?? b.created_at ?? null,
    is_approved: approved,
    approved_by: (approved ? a.approved_by ?? b.approved_by : null) ?? null,
    approved_at: (approved ? a.approved_at ?? b.approved_at : null) ?? null,
  };
}

async function reshapeToItemPk() {
  const exists = await dbQuery(
    `SELECT 1 FROM information_schema.tables
     WHERE table_schema = 'public' AND table_name = $1 LIMIT 1`,
    [IP]
  );
  if (!exists?.length || (await hasNewShape()) || !(await hasOldShape())) return;

  await withTransaction(async (c) => {
    const q = async (sql, params) => (await c.query(sql, params))?.rows ?? [];

    await q(`DROP TABLE IF EXISTS ${TMP}`);
    await q(`
      CREATE TABLE ${TMP} (
        item_dcode      INTEGER PRIMARY KEY,
        rm_items        JSONB NOT NULL DEFAULT '[]'::jsonb,
        prime_process   JSONB,
        finish_process  JSONB,
        is_deleted      BOOLEAN DEFAULT false,
        deleted_by      TEXT,
        deleted_at      TIMESTAMP,
        created_by      TEXT,
        created_at      TIMESTAMP DEFAULT NOW(),
        updated_by      TEXT,
        updated_at      TIMESTAMP,
        is_approved     BOOLEAN NOT NULL DEFAULT false,
        approved_by     TEXT,
        approved_at     TIMESTAMP
      )
    `);

    const rows = await q(
      `SELECT id, type, item_dcode, process, rm_items,
              is_deleted, deleted_by, deleted_at,
              created_by, created_at, updated_by, updated_at,
              is_approved, approved_by, approved_at
       FROM ${IP} ORDER BY item_dcode, type, id`
    );

    const byItem = new Map();
    for (const r of rows || []) {
      const dcode = Number(r.item_dcode);
      if (!(dcode > 0)) continue;
      const cur = byItem.get(dcode) || {
        item_dcode: dcode,
        prime_process: null,
        finish_process: null,
        _prime: null,
        _finish: null,
      };
      const type = Number(r.type);
      // Only live rows contribute process JSON (don't resurrect soft-deleted siblings).
      if (type === 1) {
        if (r.is_deleted !== true) {
          cur.prime_process = cleanProcess(r.process ?? null);
          cur._prime = r;
        } else if (cur._prime == null) {
          cur._prime = r;
        }
      } else if (type === 2) {
        if (r.is_deleted !== true) {
          cur.finish_process = cleanProcess(r.process ?? null);
          cur._finish = r;
        } else if (cur._finish == null) {
          cur._finish = r;
        }
      }
      byItem.set(dcode, cur);
    }

    for (const cur of byItem.values()) {
      const a =
        cur._prime?.is_deleted === false
          ? cur._prime
          : cur._finish?.is_deleted === false
            ? cur._finish
            : cur._prime || cur._finish || {};
      const b = a === cur._prime ? cur._finish || {} : cur._prime || {};
      const audit = pickAudit(a, b);
      audit.is_deleted = !(cur._prime?.is_deleted === false || cur._finish?.is_deleted === false);

      await q(
        `INSERT INTO ${TMP} (
           item_dcode, rm_items, prime_process, finish_process,
           is_deleted, deleted_by, deleted_at,
           created_by, created_at, updated_by, updated_at,
           is_approved, approved_by, approved_at
         ) VALUES ($1,$2::jsonb,$3::jsonb,$4::jsonb,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [
          cur.item_dcode,
          JSON.stringify(audit.rm_items || []),
          cur.prime_process != null ? JSON.stringify(cur.prime_process) : null,
          cur.finish_process != null ? JSON.stringify(cur.finish_process) : null,
          audit.is_deleted === true,
          audit.deleted_by,
          audit.deleted_at,
          audit.created_by,
          audit.created_at,
          audit.updated_by,
          audit.updated_at,
          audit.is_approved === true,
          audit.approved_by,
          audit.approved_at,
        ]
      );
    }

    await q(`DROP TABLE ${IP}`);
    await q(`ALTER TABLE ${TMP} RENAME TO ${IP}`);
  });

  console.log(`${TAG} reshape → item_dcode PK`);
}

/** Move any JSON-embedded approval onto row columns, then strip those keys from JSON. */
async function pullApprovalOutOfJson() {
  if (!(await hasNewShape())) return;

  // Use jsonb_exists() — not `?` — because dbQuery rewrites `?` into $1,$2 placeholders.
  const hasApprovalKeys = `(
    jsonb_exists(prime_process, 'is_approved') OR jsonb_exists(finish_process, 'is_approved')
    OR jsonb_exists(prime_process, 'approved_by') OR jsonb_exists(finish_process, 'approved_by')
    OR jsonb_exists(prime_process, 'approved_at') OR jsonb_exists(finish_process, 'approved_at')
  )`;

  const [need] = await dbQuery(
    `SELECT COUNT(*)::int AS n FROM ${IP} WHERE ${hasApprovalKeys}`
  );
  if (!(Number(need?.n) > 0)) return;

  await dbQuery(
    `UPDATE ${IP} SET
       is_approved = CASE
         WHEN COALESCE((prime_process->>'is_approved')::boolean, false)
           OR COALESCE((finish_process->>'is_approved')::boolean, false)
           THEN true
         ELSE is_approved
       END,
       approved_by = CASE
         WHEN COALESCE((prime_process->>'is_approved')::boolean, false)
           THEN COALESCE(prime_process->>'approved_by', approved_by)
         WHEN COALESCE((finish_process->>'is_approved')::boolean, false)
           THEN COALESCE(finish_process->>'approved_by', approved_by)
         ELSE approved_by
       END,
       approved_at = CASE
         WHEN COALESCE((prime_process->>'is_approved')::boolean, false)
           THEN COALESCE((prime_process->>'approved_at')::timestamptz, approved_at)
         WHEN COALESCE((finish_process->>'is_approved')::boolean, false)
           THEN COALESCE((finish_process->>'approved_at')::timestamptz, approved_at)
         ELSE approved_at
       END,
       prime_process = CASE
         WHEN prime_process IS NULL THEN NULL
         ELSE (prime_process - 'is_approved' - 'approved_by' - 'approved_at')
       END,
       finish_process = CASE
         WHEN finish_process IS NULL THEN NULL
         ELSE (finish_process - 'is_approved' - 'approved_by' - 'approved_at')
       END
     WHERE ${hasApprovalKeys}`
  );
  console.log(`${TAG} approval pulled to row columns; JSON cleaned`);
}

async function syncRmFromMaster() {
  if (!(await hasNewShape())) return;

  const master = await dbQuery(
    `SELECT item_dcode, rm_items, created_by, created_at, updated_by, updated_at,
            approved_by, approved_at
     FROM ${MP} WHERE is_deleted = false`
  );
  const rows = (master || []).filter((m) => Number(m.item_dcode) > 0);
  const dry = process.env.DRY_RUN === "1";
  console.log(`${TAG} RM ${dry ? "DRY" : "APPLY"} master=${rows.length} → eng upsert`);
  if (dry || !rows.length) return;

  // Boot-safe: insert missing; refresh RM only when no process (row approved).
  // Process rows: leave rm_items + row approval alone.
  await withTransaction(async (c) => {
    for (const m of rows) {
      const rm = Array.isArray(m.rm_items) ? m.rm_items : [];
      await c.query(
        `INSERT INTO ${IP} (
           item_dcode, rm_items, prime_process, finish_process,
           created_by, created_at, updated_by, updated_at,
           is_approved, approved_by, approved_at, is_deleted
         ) VALUES (
           $1, $2::jsonb, NULL, NULL,
           $3, $4::timestamp, $5, COALESCE($6::timestamp, NOW()),
           true, COALESCE($7, 'system'), COALESCE($8::timestamp, NOW()), false
         )
         ON CONFLICT (item_dcode) DO UPDATE SET
           rm_items = CASE
             WHEN ${IP}.prime_process IS NULL AND ${IP}.finish_process IS NULL THEN EXCLUDED.rm_items
             ELSE ${IP}.rm_items
           END,
           created_by = COALESCE(${IP}.created_by, EXCLUDED.created_by),
           created_at = COALESCE(${IP}.created_at, EXCLUDED.created_at),
           updated_by = CASE
             WHEN ${IP}.prime_process IS NULL AND ${IP}.finish_process IS NULL
               THEN COALESCE(EXCLUDED.updated_by, ${IP}.updated_by)
             ELSE ${IP}.updated_by
           END,
           updated_at = CASE
             WHEN ${IP}.prime_process IS NULL AND ${IP}.finish_process IS NULL
               THEN COALESCE(EXCLUDED.updated_at, ${IP}.updated_at, NOW())
             ELSE ${IP}.updated_at
           END,
           is_approved = CASE
             WHEN ${IP}.prime_process IS NULL AND ${IP}.finish_process IS NULL THEN true
             ELSE ${IP}.is_approved
           END,
           approved_by = CASE
             WHEN ${IP}.prime_process IS NULL AND ${IP}.finish_process IS NULL
               THEN COALESCE(EXCLUDED.approved_by, ${IP}.approved_by, 'system')
             ELSE ${IP}.approved_by
           END,
           approved_at = CASE
             WHEN ${IP}.prime_process IS NULL AND ${IP}.finish_process IS NULL
               THEN COALESCE(EXCLUDED.approved_at, ${IP}.approved_at, NOW())
             ELSE ${IP}.approved_at
           END,
           is_deleted = false,
           deleted_by = NULL,
           deleted_at = NULL`,
        [
          Number(m.item_dcode),
          JSON.stringify(rm),
          m.created_by ?? null,
          m.created_at ?? null,
          m.updated_by ?? m.created_by ?? null,
          m.updated_at ?? m.created_at ?? null,
          m.approved_by ?? null,
          m.approved_at ?? null,
        ]
      );
    }
  });
}

export default async function engItemProcessRmUnionBackfill() {
  await reshapeToItemPk();
  await pullApprovalOutOfJson();
  await syncRmFromMaster();
}

if (String(process.argv[1] || "").replace(/\\/g, "/").endsWith("engItemProcessRmUnionBackfill.js")) {
  if (process.argv.includes("dry")) process.env.DRY_RUN = "1";
  engItemProcessRmUnionBackfill()
    .then(() => process.exit(0))
    .catch((e) => {
      console.error(TAG, e);
      process.exit(1);
    });
}
