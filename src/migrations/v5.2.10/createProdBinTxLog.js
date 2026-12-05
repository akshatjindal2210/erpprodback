/** Append-only bin history — create + drop legacy fluff columns if present. */
import { createProdBinTxLogTable } from "../../apps/production/lib/config/tables/bin-transaction/bin_tx_log.table.js";
import dbQuery from "../../config/db/db.js";
import { PRODUCTION_TABLES as T } from "../../config/db/dbTables.js";
import { dropColumnsIfExist } from "../../config/db/ensureDbColumns.js";

export default async function createProdBinTxLog() {
  await createProdBinTxLogTable();
  await dropColumnsIfExist(dbQuery, T.BIN_TX_LOG, [
    "balafter",
    "bal_after",
    "maccode",
    "inbin",
    "outbin",
  ]);
}
