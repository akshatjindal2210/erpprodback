/** Remove unused Production Shortage module — access is Maintain Job Card. */
import dbQuery from "../../config/db/db.js";
import { MST_TABLES as M } from "../../config/db/dbTables.js";

export default async function removeProductionShortageModule() {
  const [row] = await dbQuery(`SELECT id FROM ${M.MODULES} WHERE name = 'production_shortage' LIMIT 1`);
  if (!row) return;
  await dbQuery(`DELETE FROM ${M.USER_PERMISSIONS} WHERE module_id = $1`, [row.id]);
  await dbQuery(`DELETE FROM ${M.MODULES} WHERE id = $1`, [row.id]);
}
