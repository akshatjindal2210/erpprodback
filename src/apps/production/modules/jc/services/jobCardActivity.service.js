/**
 * Maintain Job Card → Activity Log (one job card's history, newest first).
 *
 * Source: mst_activity_logs (written by logActivity on every save) — no extra table.
 *   Job card    : entity = 'production_job_card', entity_id = card docno (mjcnew / prod_jc — one series)
 *   Its shortage: entity = 'production_shortage', entity_id = prime item dcode
 */
import dbQuery from "../../../../../config/db/db.js";
import { MST_TABLES, PRODUCTION_TABLES as T } from "../../../../../config/db/dbTables.js";

const MAX_ROWS = 200;

/** Snapshot keys worth showing as changes (label shown in the drawer). Others (ids, codes) are noise. */
const FIELD_LABELS = {
  Status: "Status",
  planqty: "Plan Qty",
  Remarks: "Remarks",
  jobcarddt: "Job Date",
  pjobcardno: "Job Card No",
  Approved: "Approved",
  "tooling approved": "Tooling",
  "tooling remark": "Tooling Remark",
};

/** Changed fields between two snapshots → [{ field, from, to }]. Empty `from` omitted (no "→ value" noise). */
function diffSnapshot(next = {}, prev = {}) {
  return Object.entries(FIELD_LABELS)
    .filter(([key]) => String(next[key] ?? "") !== String(prev[key] ?? ""))
    .map(([key, field]) => {
      const from = prev[key];
      const to = next[key] ?? null;
      if (from == null || from === "") return { field, to };
      return { field, from, to };
    });
}

/** Values at that moment (create / delete / first JC save) → [{ field, to }]. */
const snapshotFields = (info = {}) =>
  Object.entries(FIELD_LABELS)
    .filter(([key]) => info[key] != null && info[key] !== "")
    .map(([key, field]) => ({ field, to: info[key] }));

/** Readable title per source + action. */
const TITLES = {
  "Job Card": { CREATE: "Job card created", UPDATE: "Job card updated", DELETE: "Job card deleted" },
  Shortage: {
    APPROVE: "Shortage accepted",
    MERGE: "Shortage merged into this job card",
    REJECT: "Shortage rejected",
    UNAPPROVE: "Shortage moved back to pending",
  },
};

/** Short details for a shortage decision row (`log_data.info` uses labeled keys). */
const shortageDetails = (info = {}) =>
  [
    info.Remark || info.remark ? { field: "Remark", to: info.Remark || info.remark } : null,
    info["Shortage ids"] || info["shortage ids"]
      ? { field: "Shortage IDs", to: info["Shortage ids"] || info["shortage ids"] }
      : null,
    info.Status != null && info.Status !== ""
      ? { field: "Status", to: info.Status }
      : info.status != null && info.status !== ""
        ? { field: "Status", to: info.status }
        : null,
  ].filter(Boolean);

const mergeDocnoOf = (info = {}) =>
  info["merge docno"] ?? info["Merge docno"] ?? info.merge_docno ?? "";

/** Activity of one job card (+ its prime item's shortage decisions), newest first. */
export async function loadJobCardActivity(docno) {
  // Job card (mjcnew) or accept row (prod_jc, deleted too) — docno is one series across both.
  const [card] = await dbQuery(
    `SELECT itemdcode FROM ${T.MJCNEW} WHERE docno = $1
     UNION ALL
     SELECT itemdcode FROM ${T.JC} WHERE docno = $1
     LIMIT 1`,
    [docno]
  );
  const itemKey = card?.itemdcode != null ? String(card.itemdcode) : null;
  // JC by docno · shortage by prime itemdcode · legacy bulk Accept (entity_id null) via merge docno / prime_items in info.
  const rows = await dbQuery(
    `SELECT id, user_name, action_type, description, entity, log_data, created_at
     FROM ${MST_TABLES.ACTIVITY_LOGS}
     WHERE (entity = 'production_job_card' AND entity_id = $1)
        OR (entity = 'production_shortage' AND entity_id = $2)
        OR (
          entity = 'production_shortage'
          AND (
            COALESCE(log_data->'info'->>'merge docno', log_data->'info'->>'Merge docno', '') = $1
            OR (
              $2::text IS NOT NULL
              AND position(
                $2 in (',' || replace(COALESCE(log_data->'info'->>'prime items', ''), ' ', '') || ',')
              ) > 0
            )
          )
        )
     ORDER BY created_at DESC, id DESC
     LIMIT ${MAX_ROWS}`,
    [String(docno), itemKey]
  );

  // Oldest → newest so each job card snapshot can be compared with the one before it.
  let prevSnapshot = null;
  const seen = new Set();
  const items = [...rows].reverse().flatMap((r) => {
    if (seen.has(r.id)) return [];
    seen.add(r.id);
    const info = r.log_data?.info || {};
    const isJobCard = r.entity === "production_job_card";
    // First JC log after Accept stub often has no CREATE — show values only (not empty → value).
    const changes = isJobCard
      ? r.action_type === "UPDATE" && prevSnapshot
        ? diffSnapshot(info, prevSnapshot)
        : snapshotFields(info)
      : shortageDetails(info);
    if (isJobCard) prevSnapshot = info;
    const merged = !isJobCard && String(mergeDocnoOf(info)) === String(docno);
    const source = isJobCard ? "Job Card" : "Shortage";
    const action = merged ? "MERGE" : r.action_type;
    return [
      {
        id: r.id,
        source,
        action,
        title: TITLES[source][action] || r.log_data?.summary || r.description,
        user: r.user_name || "System",
        at: r.created_at,
        status: isJobCard ? info.Status || null : null,
        changes,
      },
    ];
  });
  return items.reverse();
}
