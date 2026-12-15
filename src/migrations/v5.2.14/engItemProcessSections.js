/**
 * v5.2.14 AUTO migration — eng_item_process: copy old approval + who/when into the new per-part fields.
 * Columns are added by item_process.table.js (runs before migrations).
 *
 * Each saved part (RM / Prime / Finish) gets the row's is_approved in its *_approved column
 * and the row's who / when in audit.<part>. Nothing new is decided; new saves fill these themselves.
 *
 * Safe to re-run: only rows with audit = {} are touched.
 */
import dbQuery from "../../config/db/db.js";
import { ENGINEERING_TABLES as E } from "../../config/db/dbTables.js";

const T = E.ITEM_PROCESS;
const HAS_RM = `(jsonb_typeof(rm_items) = 'array' AND jsonb_array_length(rm_items) > 0)`;
const WHO = `jsonb_build_object(
  'created_by', created_by, 'created_at', created_at,
  'updated_by', updated_by, 'updated_at', updated_at,
  'approved_by', approved_by, 'approved_at', approved_at)`;

export default async function engItemProcessSections() {
  await dbQuery(`
    UPDATE ${T} SET
      rm_approved     = ${HAS_RM} AND is_approved,
      prime_approved  = prime_process IS NOT NULL AND is_approved,
      finish_approved = finish_process IS NOT NULL AND is_approved,
      audit = CASE WHEN ${HAS_RM} THEN jsonb_build_object('rm', ${WHO}) ELSE '{}'::jsonb END
           || CASE WHEN prime_process IS NOT NULL THEN jsonb_build_object('prime', ${WHO}) ELSE '{}'::jsonb END
           || CASE WHEN finish_process IS NOT NULL THEN jsonb_build_object('finish', ${WHO}) ELSE '{}'::jsonb END
    WHERE is_deleted = false
      AND audit = '{}'::jsonb
      AND (${HAS_RM} OR prime_process IS NOT NULL OR finish_process IS NOT NULL)
  `);
}
