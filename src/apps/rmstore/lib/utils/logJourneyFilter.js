import { sanitizeSearch } from "../../../core/lib/utils/helper/helper.js";
import { RMSTORE_TABLES as T } from "../../../../config/db/dbTables.js";

/** True when coil list should ignore date range and match across full DB. */
export function hasCoilJourneyFilter(filters = {}) {
  return Boolean(sanitizeSearch(filters.journey));
}

/**
 * Coil list journey — match MRN / coil / item / job card / machine across full DB (no date window).
 * @returns next param index after pushing journey bind values
 */
export function appendCoilJourneyCondition(conditions, values, journey, startIndex) {
  const j = sanitizeSearch(journey);
  if (!j) return startIndex;
  const exactIdx = startIndex;
  const prefixIdx = startIndex + 1;
  const containsIdx = startIndex + 2;
  values.push(j, `${j}%`, `%${j}%`);
  const IPR = T.IN_PROCESS_REQUEST;
  conditions.push(`(
    c.coil_no_uid = $${exactIdx}
    OR c.coil_no_uid ILIKE $${prefixIdx}
    OR c.coil_uid::text = $${exactIdx}
    OR TRIM(COALESCE(c.mrn_uid, '')) = $${exactIdx}
    OR COALESCE(c.mrn_uid, '') ILIKE $${prefixIdx}
    OR m.mrn_no::text = $${exactIdx}
    OR TRIM(COALESCE(m.heat_no, '')) ILIKE $${exactIdx}
    OR TRIM(COALESCE(m.item_code, '')) ILIKE $${exactIdx}
    OR COALESCE(jc.pjobcardno, '') ILIKE $${containsIdx}
    OR COALESCE(jc.macname, '') ILIKE $${containsIdx}
    OR COALESCE(ipr_r.reassign_target_pjobcardno, '') ILIKE $${containsIdx}
    OR COALESCE(ipr_r.reassign_source_pjobcardno, '') ILIKE $${containsIdx}
    OR COALESCE(ipr_r.reassign_history::text, '') ILIKE $${containsIdx}
    OR EXISTS (
      SELECT 1
      FROM ${IPR} ipr_j
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(ipr_j.coils) = 'array' THEN ipr_j.coils ELSE '[]'::jsonb END
      ) AS ln
      WHERE ipr_j.is_deleted = false
        AND COALESCE(ipr_j.approved, false) = true
        AND LOWER(TRIM(ln->>'coil_no_uid')) = LOWER(TRIM(c.coil_no_uid))
        AND (
          COALESCE(ln->>'pjobcardno', '') ILIKE $${containsIdx}
          OR COALESCE(ipr_j.reassign_jc->>'pjobcardno', '') ILIKE $${containsIdx}
        )
    )
  )`);
  return startIndex + 3;
}

function pushJourneyParams(journey, values) {
  const j = sanitizeSearch(journey);
  if (!j) return null;
  values.push(j, `${j}%`);
  return { exactIdx: values.length - 1, prefixIdx: values.length };
}

const JOURNEY_COILS_CTE = (exactIdx, prefixIdx) => `
journey_coils AS (
  SELECT c.coil_no_uid, TRIM(m.mrn_no::text) AS mrn_no
  FROM ${T.COIL_TABLE} c
  LEFT JOIN ${T.MRN} m ON m.uid = c.mrn_uid
  WHERE TRUE
    AND (
      c.coil_no_uid = $${exactIdx}
      OR c.coil_no_uid ILIKE $${prefixIdx}
      OR c.coil_uid::text = $${exactIdx}
      OR TRIM(m.mrn_no::text) = $${exactIdx}
      OR m.mrn_no::text ILIKE $${prefixIdx}
      OR TRIM(COALESCE(c.mrn_uid, '')) = $${exactIdx}
      OR COALESCE(c.mrn_uid, '') ILIKE $${prefixIdx}
    )
  LIMIT 300
)`;

/** Coil transaction journey filter (MRN / coil sticker; ignores date range). */
export function buildCoilTxJourneyFilter({ alias = "tb", journey, values }) {
  const params = pushJourneyParams(journey, values);
  if (!params) return null;
  const { exactIdx, prefixIdx } = params;

  if (alias !== "tb") return null;

  return {
    cte: JOURNEY_COILS_CTE(exactIdx, prefixIdx),
    condition: `(
      TRIM(tb.mrn_no::text) = $${exactIdx}
      OR tb.mrn_no ILIKE $${prefixIdx}
      OR tb.source_id::text = $${exactIdx}
      OR tb.mrn_no IN (SELECT mrn_no FROM journey_coils WHERE mrn_no IS NOT NULL AND mrn_no <> '')
      OR EXISTS (
        SELECT 1 FROM journey_coils jc
        WHERE tb.details @> jsonb_build_object('coil_no_uids', jsonb_build_array(jc.coil_no_uid))
      )
      OR EXISTS (
        SELECT 1 FROM journey_coils jc
        WHERE tb.details->>'coil_no_uid' = jc.coil_no_uid
      )
      OR EXISTS (
        SELECT 1
        FROM journey_coils jc,
             LATERAL jsonb_array_elements(COALESCE(tb.details->'coil_sticker_entries', '[]'::jsonb)) e
        WHERE e->>'coil_no_uid' = jc.coil_no_uid
      )
    )`,
  };
}
