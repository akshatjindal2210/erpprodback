/**
 * Rebuild `rmstore_in_process_shop_floor` (IPR Pending tab) from live issued-out coils.
 * After this, DB triggers keep it live on every coil / IPR / Store Out / job card change.
 *
 * Run from backend/:
 *   node src/backfills/rmstoreInProcessShopFloorSync.js --dry-run
 *   node src/backfills/rmstoreInProcessShopFloorSync.js
 *
 * Boot (v5.2.16): migrations/v5.2.16/03_rmstoreInProcessRequest.js
 */
import dbQuery from "../config/db/db.js";
import { columnExists, dropTableIfExists, tableExists } from "../config/db/ensureDbColumns.js";
import { RMSTORE_TABLES as T } from "../config/db/dbTables.js";
import { createRmStoreInProcessShopFloorTable } from "../apps/rmstore/lib/config/tables/in-process-request/in_process_shop_floor.table.js";
import { createRmStoreShopFloorTriggers } from "../apps/rmstore/lib/config/tables/db/shopFloorTriggers.table.js";
import { fillShopFloorReassignMachines } from "../apps/rmstore/modules/in-process-request/models/inProcessShopFloor.model.js";

const SF = T.IN_PROCESS_SHOP_FLOOR;
const COIL = T.COIL_TABLE;
const IPR = T.IN_PROCESS_REQUEST;

const ON_SHOP_FLOOR_SQL = `LOWER(COALESCE(c.status, 'active')) = 'out' AND c.out_uid IS NOT NULL AND NULLIF(TRIM(c.coil_no_uid), '') IS NOT NULL`;

/** Old layout (coil_no_uid / item copies, or no reassign columns) — cache only, drop and recreate. */
export async function ensureShopFloorLayout() {
  if (
    (await tableExists(dbQuery, SF)) &&
    ((await columnExists(dbQuery, SF, "coil_no_uid")) || !(await columnExists(dbQuery, SF, "datec")))
  ) {
    await dropTableIfExists(dbQuery, SF);
  }
  await createRmStoreInProcessShopFloorTable();
  await dbQuery(`CREATE INDEX IF NOT EXISTS rmstore_in_process_shop_floor_mrn_idx ON ${SF}(mrn_uid)`);
}

/**
 * @param {{ dryRun?: boolean }} opts
 * @returns {{ upserted: number, removed: number }}
 */
export async function syncRmstoreInProcessShopFloor(opts = {}) {
  const dryRun = Boolean(opts.dryRun);

  if (dryRun) {
    const [{ count }] = await dbQuery(`SELECT COUNT(*)::int AS count FROM ${COIL} c WHERE ${ON_SHOP_FLOOR_SQL}`);
    return { upserted: count, removed: 0, dryRun: true };
  }

  await ensureShopFloorLayout();
  if (!(await createRmStoreShopFloorTriggers())) {
    return { upserted: 0, removed: 0, skipped: "ipr_not_on_new_columns" };
  }

  const [{ count: before }] = await dbQuery(`SELECT COUNT(*)::int AS count FROM ${SF}`);
  await dbQuery(`DELETE FROM ${SF}`);
  await dbQuery(`SELECT rmstore_shop_floor_refresh(c.coil_no_uid) FROM ${COIL} c WHERE ${ON_SHOP_FLOOR_SQL}`);
  await fillShopFloorReassignMachines(
    await dbQuery(`SELECT coilno, rjc, rmachine FROM ${SF} WHERE NULLIF(TRIM(COALESCE(rjc, '')), '') IS NOT NULL`)
  );
  const [{ count: after }] = await dbQuery(`SELECT COUNT(*)::int AS count FROM ${SF}`);

  return { upserted: after, removed: Math.max(0, before - after) };
}

/** After tabular migrate — next INSERT should not reuse existing docno values. */
export async function syncRmstoreInProcessRequestDocnoSeq() {
  if (!(await tableExists(dbQuery, IPR))) return false;
  if (!(await columnExists(dbQuery, IPR, "docno"))) return false;

  await dbQuery(`
    CREATE SEQUENCE IF NOT EXISTS rmstore_in_process_request_docno_seq;
    SELECT setval(
      'rmstore_in_process_request_docno_seq',
      GREATEST(COALESCE((SELECT MAX(docno) FROM ${IPR}), 0), 1),
      true
    );
  `);
  return true;
}

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const seq = dryRun ? false : await syncRmstoreInProcessRequestDocnoSeq();
  const { upserted, removed, ...rest } = await syncRmstoreInProcessShopFloor({ dryRun });
  console.log(
    JSON.stringify(
      {
        dryRun,
        docno_seq_synced: seq,
        upserted,
        removed,
        ...rest,
      },
      null,
      2
    )
  );
}

const isCli =
  String(process.argv[1] || "").replace(/\\/g, "/").endsWith("/backfills/rmstoreInProcessShopFloorSync.js");

if (isCli) {
  main()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
