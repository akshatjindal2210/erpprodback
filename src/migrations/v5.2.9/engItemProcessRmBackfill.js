/**
 * eng_item_process — ensure `rm_items` after `process`; backfill; strip nested RM;
 * re-label code/desc from live IMS (short Item_Code + ItemDesc). Idempotent.
 */
import dbQuery from "../../config/db/db.js";
import { ENGINEERING_TABLES as E } from "../../config/db/dbTables.js";
import { ensureColumns } from "../../config/db/ensureDbColumns.js";
import { labelRmItemsLive } from "../../apps/rmstore/modules/production/utils/erpItems.js";

const T = E.ITEM_PROCESS;
const STAGING = "eng_item_process__rm_ord";
const arr = (v) => (Array.isArray(v) ? v : []);

function firstRm(process) {
  for (const st of arr(process?.stages)) {
    for (const p of arr(st?.processes)) {
      if (arr(p?.rm_items).length) return p.rm_items;
      if (arr(p?.rm).length) {
        return p.rm.map((d) => ({ rm_item_dcode: Number(d), rm_item_code: "", rm_item_desc: null })).filter((r) => r.rm_item_dcode > 0);
      }
    }
  }
  return [];
}

function stripRm(process) {
  return {
    ...process,
    stages: arr(process?.stages).map((st) => ({
      ...st,
      processes: arr(st?.processes).map(({ rm_items, rm, ...rest }) => rest),
    })),
  };
}

function sameRm(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

async function colPos(name) {
  const [row] = await dbQuery(
    `SELECT ordinal_position::int AS pos FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'eng_item_process' AND column_name = $1`,
    [name]
  );
  return row?.pos ?? null;
}

/** Put `rm_items` immediately after `process` (PG has no ADD … AFTER). */
async function ensureRmAfterProcess() {
  const processPos = await colPos("process");
  const rmPos = await colPos("rm_items");
  if (processPos != null && rmPos === processPos + 1) return;

  await dbQuery(`DROP TABLE IF EXISTS ${STAGING}`);
  await dbQuery(`
    CREATE TABLE ${STAGING} (
      id          SERIAL PRIMARY KEY,
      type        SMALLINT NOT NULL,
      item_dcode  INTEGER NOT NULL,
      process     JSON NOT NULL,
      rm_items    JSONB NOT NULL DEFAULT '[]'::jsonb,
      is_deleted  BOOLEAN DEFAULT false,
      deleted_by  TEXT,
      deleted_at  TIMESTAMP,
      created_by  TEXT,
      created_at  TIMESTAMP DEFAULT NOW(),
      updated_by  TEXT,
      updated_at  TIMESTAMP,
      is_approved BOOLEAN NOT NULL DEFAULT false,
      approved_by TEXT,
      approved_at TIMESTAMP
    )
  `);

  await dbQuery(`
    INSERT INTO ${STAGING} (
      id, type, item_dcode, process, rm_items,
      is_deleted, deleted_by, deleted_at, created_by, created_at, updated_by, updated_at,
      is_approved, approved_by, approved_at
    )
    SELECT
      id, type, item_dcode, process, COALESCE(rm_items, '[]'::jsonb),
      COALESCE(is_deleted, false), deleted_by, deleted_at, created_by, created_at, updated_by, updated_at,
      COALESCE(is_approved, false), approved_by, approved_at
    FROM ${T}
    ORDER BY id
  `);

  const [{ n: src } = { n: 0 }] = await dbQuery(`SELECT COUNT(*)::int AS n FROM ${T}`);
  const [{ n: dst } = { n: 0 }] = await dbQuery(`SELECT COUNT(*)::int AS n FROM ${STAGING}`);
  if (Number(dst) !== Number(src)) {
    await dbQuery(`DROP TABLE IF EXISTS ${STAGING}`);
    throw new Error(`[migration] engItemProcessRmBackfill: reorder count mismatch ${dst}/${src}`);
  }

  const [{ max_id } = { max_id: 0 }] = await dbQuery(`SELECT COALESCE(MAX(id), 0)::int AS max_id FROM ${STAGING}`);
  await dbQuery(`DROP TABLE ${T}`);
  await dbQuery(`ALTER TABLE ${STAGING} RENAME TO eng_item_process`);
  await dbQuery(`ALTER SEQUENCE eng_item_process__rm_ord_id_seq RENAME TO eng_item_process_id_seq`);
  await dbQuery(`ALTER TABLE ${T} ALTER COLUMN id SET DEFAULT nextval('eng_item_process_id_seq'::regclass)`);
  if (Number(max_id) > 0) await dbQuery(`SELECT setval('eng_item_process_id_seq'::regclass, $1, true)`, [max_id]);

  await dbQuery(`
    CREATE UNIQUE INDEX IF NOT EXISTS eng_item_process_type_item_unique_active
      ON ${T} (type, item_dcode) WHERE is_deleted = false
  `);
}

export default async function up() {
  const ok = await dbQuery(
    `SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'eng_item_process' LIMIT 1`
  );
  if (!ok?.length) return;

  await ensureColumns(dbQuery, T, [{ name: "rm_items", addSql: "rm_items JSONB NOT NULL DEFAULT '[]'::jsonb" }]);
  await ensureRmAfterProcess();

  for (const r of (await dbQuery(`SELECT id, type, process, rm_items FROM ${T} WHERE is_deleted = false`)) || []) {
    const col = arr(r.rm_items);
    const nested = arr(r.process?.stages).some((st) =>
      arr(st?.processes).some((p) => arr(p?.rm_items).length || arr(p?.rm).length)
    );
    const fill = Number(r.type) === 1 && !col.length ? firstRm(r.process) : [];
    const nextRm = await labelRmItemsLive(fill.length ? fill : col);
    const nextProcess = nested ? stripRm(r.process) : r.process;
    if (!nextRm.length && !nested) continue;
    if (!fill.length && !nested && sameRm(col, nextRm)) continue;

    await dbQuery(
      `UPDATE ${T} SET process = $2::json, rm_items = $3::jsonb, updated_at = COALESCE(updated_at, NOW()) WHERE id = $1`,
      [r.id, JSON.stringify(nextProcess), JSON.stringify(nextRm.length ? nextRm : col)]
    );
  }
}
