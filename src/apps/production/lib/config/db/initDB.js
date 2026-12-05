import { createJobCardTable } from "../tables/jc/jc.table.js";
import { createProdPlanTable } from "../tables/plan/plan.table.js";
import { createProdPlanManpowerTable } from "../tables/plan/planManpower.table.js";
import { createProdPlanLogTable } from "../tables/plan/planLog.table.js";
import { createProdPlanMpLogTable } from "../tables/plan/planMpLog.table.js";
import { createProdEntryTable } from "../tables/entry/entry.table.js";
import { createProdEntryLogTable } from "../tables/entry/entryLog.table.js";
import { createProdBinTransactionTable } from "../tables/bin-transaction/bin_transaction.table.js";

export async function initProductionDB() {
  await createJobCardTable();
  await createProdPlanTable();
  await createProdPlanManpowerTable();
  await createProdPlanLogTable();
  await createProdPlanMpLogTable();
  await createProdEntryTable();
  await createProdEntryLogTable();
  await createProdBinTransactionTable();
}
