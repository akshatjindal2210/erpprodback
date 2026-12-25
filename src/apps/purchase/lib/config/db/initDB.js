import { createBopShortageTable } from "../tables/bopShortage.table.js";

/** Purchase app tables (runs on server start). */
export async function initPurchaseDB() {
  await createBopShortageTable();
}
