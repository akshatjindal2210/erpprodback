/**
 * prod_plan_mp — ensure ss / se (shift clock snapshot). Idempotent.
 * Legacy: shift_start|sstart → ss, shift_end|send → se; then backfill from shift master.
 */
import dbQuery from "../../config/db/db.js";
import { MST_TABLES, PRODUCTION_TABLES as T } from "../../config/db/dbTables.js";
import { columnExists, ensureColumns, patchCol } from "../../config/db/ensureDbColumns.js";

const TABLE = T.PLAN_MP;

/** Rename `from` → `to`, or drop `from` if `to` already exists. */
async function renameTo(from, to) {
  if (!(await columnExists(dbQuery, TABLE, from))) return;
  if (await columnExists(dbQuery, TABLE, to)) {
    await dbQuery(`ALTER TABLE ${TABLE} DROP COLUMN IF EXISTS ${from}`);
    return;
  }
  await dbQuery(`ALTER TABLE ${TABLE} RENAME COLUMN ${from} TO ${to}`);
}

export default async function up() {
  const tables = await dbQuery(
    `SELECT 1 FROM information_schema.tables
     WHERE table_schema = 'public' AND table_name = 'prod_plan_mp' LIMIT 1`
  );
  if (!tables?.length) return;

  await renameTo("shift_start", "ss");
  await renameTo("sstart", "ss");
  await renameTo("shift_end", "se");
  await renameTo("send", "se");
  await ensureColumns(dbQuery, TABLE, [patchCol("ss", "TIME"), patchCol("se", "TIME")]);

  const need = await dbQuery(
    `SELECT 1 FROM ${TABLE} WHERE ss IS NULL OR se IS NULL LIMIT 1`
  );
  if (!need?.length) return;

  const shifts = await dbQuery(
    `SELECT start_time, end_time
     FROM ${MST_TABLES.SHIFTS}
     WHERE is_active = true
     ORDER BY start_time ASC, code ASC`
  );

  for (let i = 0; i < (shifts || []).length; i += 1) {
    const start = shifts[i].start_time;
    const end = shifts[i].end_time;
    if (start == null || end == null) continue;
    await dbQuery(
      `UPDATE ${TABLE}
       SET ss = $1::time, se = $2::time
       WHERE shiftno = $3 AND (ss IS NULL OR se IS NULL)`,
      [start, end, i + 1]
    );
  }
}
