import { RMSTORE_TABLES as T } from "../../../../config/db/dbTables.js";

/** One QC row per coil — direct qc_uid link, or via RM rejection when qc_uid is empty. */
export function coilQcJoinForAlias(cAlias = "c", qAlias = "q") {
  return `LEFT JOIN LATERAL (
    SELECT qx.*
    FROM ${T.QC_CHECK} qx
    WHERE qx.is_deleted = false
      AND (
        qx.qc_check_uid = ${cAlias}.qc_uid
        OR (
          ${cAlias}.qc_uid IS NULL
          AND ${cAlias}.rm_uid IS NOT NULL
          AND qx.qc_reject_uid = ${cAlias}.rm_uid
        )
      )
    ORDER BY qx.qc_check_uid DESC
    LIMIT 1
  ) ${qAlias} ON true`;
}

export const COIL_QC_JOIN = coilQcJoinForAlias("c", "q");

/**
 * SA stock-in coils bypass the QC Check module.
 * Approved SA → passed (issuable). Pending SA → blank (not "QC Pending").
 * Production-return leftover → passed (already issued once; excluded from QC Check).
 * Passed QC with a failed extra spec → failed (not issuable).
 */
export function coilQcStatusExpr(cAlias = "c", qAlias = "q") {
  const isSaStockIn = `${cAlias}.sa_id IS NOT NULL AND COALESCE(${cAlias}.sa_entry_type, 'stock_in') = 'stock_in'`;
  const saApproved = `EXISTS (
    SELECT 1
    FROM ${T.STOCK_ADJUSTMENT} sa
    WHERE sa.adjustment_id = ${cAlias}.sa_id
      AND sa.is_deleted = false
      AND COALESCE(sa.approved, false) = true
  )`;
  return `CASE
  WHEN LOWER(COALESCE(${cAlias}.sa_entry_type, '')) = 'production_return' THEN 'passed'
  WHEN ${isSaStockIn} AND ${saApproved} THEN 'passed'
  WHEN ${isSaStockIn} THEN ''
  WHEN LOWER(TRIM(COALESCE(${qAlias}.status, ''))) = 'passed' AND EXISTS (
    SELECT 1 FROM jsonb_array_elements(COALESCE(${qAlias}.items, '[]'::jsonb)) AS x
    WHERE x->>'extra' = 'true' AND x->>'result' = 'fail'
  ) THEN 'failed'
  ELSE LOWER(TRIM(COALESCE(${qAlias}.status, '')))
END`;
}

/** Resolved QC status for API reads (alias as qc_check_status). */
export const COIL_QC_STATUS_EXPR = coilQcStatusExpr("c", "q");

export const COIL_QC_PASSED_COND = `(${COIL_QC_STATUS_EXPR}) = 'passed'`;

export const COIL_QC_NOT_FINAL_COND = `((${COIL_QC_STATUS_EXPR}) = '' OR (${COIL_QC_STATUS_EXPR}) NOT IN ('passed', 'failed'))`;
