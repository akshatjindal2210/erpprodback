/**
 * ims_shortage: number `status` → `statuscode` + text `status`, drop `approved`.
 *
 *   old status: 0 Pending · 1 Approved · 2 Rejected · 3 Cancelled · 4 Accepted
 *   statuscode: 0 pending · 1 approved · 2 accepted · 3 reject · 4 cancel · 5 complete
 *
 * Runs only while `status` is still a number → safe on every boot.
 */
import dbQuery, { withTransaction } from "../../config/db/db.js";
import { IMS_TABLES } from "../../config/db/dbTables.js";

const TABLE = IMS_TABLES.SHORTAGE;

/** Old status → new statuscode. Example: 4 (Accepted) → 2. */
const newCode = (col) => `CASE ${col} WHEN 2 THEN 3 WHEN 3 THEN 4 WHEN 4 THEN 2 ELSE ${col} END`;

export default async function up() {
  const rows = await dbQuery(
    `SELECT data_type FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = $1 AND column_name = 'status'`,
    [TABLE]
  );
  const statusIsNumber = rows.length > 0 && rows[0].data_type === "smallint";

  if (statusIsNumber) {
    await withTransaction(async (client) => {
      // 1) statuscode from old status
      await client.query(`UPDATE ${TABLE} SET statuscode = ${newCode("status")}`);

      // 2) remark history: [{ remark, status, by, at }] → same new code in each entry
      await client.query(`
        UPDATE ${TABLE} s
        SET remarks = (
          SELECT jsonb_agg(
            CASE WHEN x.el->>'status' ~ '^[0-9]+$'
              THEN jsonb_set(x.el, '{status}', to_jsonb(${newCode("(x.el->>'status')::int")}))
              ELSE x.el END   -- entry without a number status stays as it is
            ORDER BY x.ord)
          FROM jsonb_array_elements(s.remarks) WITH ORDINALITY AS x(el, ord)
        )
        WHERE jsonb_typeof(s.remarks) = 'array' AND jsonb_array_length(s.remarks) > 0`);

      // 3) number status → text status
      await client.query(`DROP INDEX IF EXISTS idx_shortage_status`);
      await client.query(`ALTER TABLE ${TABLE} DROP COLUMN status`);
      await client.query(`ALTER TABLE ${TABLE} ADD COLUMN status VARCHAR(20) NOT NULL DEFAULT 'pending'`);
      await client.query(`
        UPDATE ${TABLE} SET status = CASE statuscode
          WHEN 1 THEN 'approved' WHEN 2 THEN 'accepted' WHEN 3 THEN 'reject'
          WHEN 4 THEN 'cancel' WHEN 5 THEN 'complete' ELSE 'pending' END`);
    });
  }

  // approved true/false not needed any more (statuscode). approved_by / approved_at stay.
  await dbQuery(`DROP INDEX IF EXISTS idx_shortage_approved`);
  await dbQuery(`ALTER TABLE ${TABLE} DROP COLUMN IF EXISTS approved`);
}
