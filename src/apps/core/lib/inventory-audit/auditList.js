/**
 * Shared inventory audit list (ims_audit_master / ims_audit_locations).
 * Scoped by app_type — IMS (boxes) vs RM Store (coils in expected_boxes/scanned_boxes JSON).
 */

import dbQuery from "../../../../config/db/db.js";
import { MST_TABLES as M, IMS_TABLES as T } from "../../../../config/db/dbTables.js";

/** Shared inventory audit tables (`ims_audit_*`) — scope by app_type. */
export const INVENTORY_AUDIT_APP_IMS = "ims";
export const INVENTORY_AUDIT_APP_RMSTORE = "rmstore";

const ALLOWED_AUDIT_APP_TYPES = new Set([INVENTORY_AUDIT_APP_IMS, INVENTORY_AUDIT_APP_RMSTORE]);

const ALLOWED_FILTER_FIELDS = ["audit_id", "status", "approved", "from_date", "to_date"];
const ALLOWED_SORT_FIELDS = ["audit_id", "start_date", "end_date", "status", "created_at"];

const sqlLocationNo = (lm) =>
  `COALESCE(${lm}.location_no, CONCAT(${lm}.rack_no, UPPER(COALESCE(${lm}.shelf_no, ''))))`;

export function createInventoryAuditList({
  appType = INVENTORY_AUDIT_APP_IMS,
  expectedJsonKey = "expected_boxes",
  scannedJsonKey = "scanned_boxes",
} = {}) {
  const expectedCol =
    expectedJsonKey === "expected_boxes" ? "al.expected_boxes" : `al.expected_boxes AS ${expectedJsonKey}`;
  const scannedCol =
    scannedJsonKey === "scanned_boxes" ? "al.scanned_boxes" : `al.scanned_boxes AS ${scannedJsonKey}`;

  const locationTypeSql = String(appType).trim().toLowerCase();
  if (!ALLOWED_AUDIT_APP_TYPES.has(locationTypeSql)) {
    throw new Error(`Invalid inventory audit app type: ${appType}`);
  }
  const locationTypeFilter = `AND lower(trim(COALESCE(lm.type, ''))) = '${locationTypeSql}'`;

  const ASSIGNED_USERS_SUBQUERY = `
  (SELECT string_agg(DISTINCT u_al.name, ', ' ORDER BY u_al.name)
   FROM ${T.AUDIT_LOCATIONS} al_names
   LEFT JOIN ${M.USERS} u_al ON al_names.assigned_user_id = u_al.id
   WHERE al_names.audit_id = am.audit_id)`;

  const AUDIT_MASTER_COLUMNS = `
  am.audit_id, am.start_date, am.end_date, am.remarks, am.status,
  am.approved, am.approved_by, am.approved_at,
  am.is_deleted, am.deleted_by, am.deleted_at,
  am.created_by, am.created_at, am.updated_by, am.updated_at
`;

  const AUDIT_DEFAULT_SELECT_FIELDS = [
    AUDIT_MASTER_COLUMNS,
    "am.created_by AS created_by_name",
    "am.updated_by AS updated_by_name",
    "am.approved_by AS approved_by_name",
    "am.deleted_by AS deleted_by_name",
  ];

  const AUDIT_LIST_SELECT = [
    "am.audit_id",
    "am.start_date",
    "am.end_date",
    "am.remarks",
    "am.status",
    "am.approved",
    "am.approved_by",
    "am.approved_at",
    "am.created_by",
    "am.created_at",
    "am.updated_by",
    "am.updated_at",
    "am.created_by AS created_by_name",
    "am.updated_by AS updated_by_name",
    "am.approved_by AS approved_by_name",
  ].join(", ");

  const AUDIT_LOCATIONS_JSON = `
  (SELECT json_agg(al_row) FROM (
     SELECT
       al.assignment_id,
       al.audit_id,
       al.location_id,
       al.assigned_user_id,
       al.plan_assigned_user_id,
       al.status,
       ${expectedCol},
       ${scannedCol},
       al.is_active,
       al.reassigned_at,
       al.score_pct,
       al.score_at,
       COALESCE(al.result_rejected, false) AS result_rejected,
       al.complete_remarks,
       ${sqlLocationNo("lm")} AS location_no,
       u_loc.name AS assigned_user_name,
       u_plan.name AS plan_assigned_user_name
     FROM ${T.AUDIT_LOCATIONS} al
     JOIN ${T.LOCATION_MASTER} lm ON al.location_id = lm.location_id
     LEFT JOIN ${M.USERS} u_loc ON al.assigned_user_id = u_loc.id
     LEFT JOIN ${M.USERS} u_plan ON al.plan_assigned_user_id = u_plan.id
     WHERE al.audit_id = am.audit_id
       ${locationTypeFilter}
     ORDER BY al.is_active ASC, al.reassigned_at ASC NULLS FIRST,
       NULLIF(regexp_replace(lm.rack_no, '\\D', '', 'g'), '')::bigint ASC NULLS LAST,
       lm.shelf_no ASC NULLS LAST
   ) al_row)`;

  function nextParam(values, val) {
    values.push(val);
    return values.length;
  }

  function applyVisibility(user, permission, conditions, values) {
    if (user?.type === "super_admin") return;

    const isManager = Boolean(permission?.can_authorize || permission?.can_edit || permission?.can_view);
    if (isManager) return;

    const creatorName = user?.name != null ? String(user.name).trim() : "";
    const creatorIdx = nextParam(values, creatorName || null);
    const assigneeIdx = nextParam(values, user.id);
    // Assignees see their audits even before Activate; after Activate only while in date window.
    conditions.push(`(
    am.created_by = $${creatorIdx}
    OR (
      EXISTS (
        SELECT 1 FROM ${T.AUDIT_LOCATIONS} al_vis
        WHERE al_vis.audit_id = am.audit_id AND al_vis.assigned_user_id = $${assigneeIdx}
      )
      AND (
        am.approved = false
        OR CURRENT_DATE BETWEEN am.start_date AND am.end_date
      )
    )
  )`);
  }

  function applyFilters(filters, conditions, values) {
    for (const [key, rawVal] of Object.entries(filters)) {
      if (rawVal === undefined || rawVal === null || rawVal === "") continue;

      if (key === "from_date" || key === "fromDate") {
        conditions.push(`am.created_at >= $${nextParam(values, rawVal)}`);
        continue;
      }
      if (key === "to_date" || key === "toDate") {
        conditions.push(`am.created_at <= $${nextParam(values, rawVal)}`);
        continue;
      }
      if (!ALLOWED_FILTER_FIELDS.includes(key)) continue;

      if (key === "status" && rawVal === "pending") {
        const a = nextParam(values, "pending");
        const b = nextParam(values, "approved");
        conditions.push(`(am.status = $${a} OR am.status = $${b})`);
        continue;
      }

      conditions.push(`am.${key} = $${nextParam(values, rawVal)}`);
    }
  }

  function applySearch(search, conditions, values) {
    const q = search != null ? String(search).trim() : "";
    if (!q) return false;

    const idx = nextParam(values, `%${q}%`);
    const locLabel = sqlLocationNo("lm_s");

    conditions.push(`(
    am.audit_id::text ILIKE $${idx}
    OR am.remarks ILIKE $${idx}
    OR am.status ILIKE $${idx}
    OR COALESCE(am.created_by::text, '') ILIKE $${idx}
    OR COALESCE(am.approved_by::text, '') ILIKE $${idx}
    OR EXISTS (
      SELECT 1
      FROM ${T.AUDIT_LOCATIONS} al_s
      JOIN ${T.LOCATION_MASTER} lm_s ON al_s.location_id = lm_s.location_id
      LEFT JOIN ${M.USERS} u_s ON al_s.assigned_user_id = u_s.id
      LEFT JOIN ${M.USERS} u_plan ON al_s.plan_assigned_user_id = u_plan.id
      WHERE al_s.audit_id = am.audit_id
        AND lower(trim(COALESCE(lm_s.type, ''))) = '${locationTypeSql}'
        AND (
          ${locLabel} ILIKE $${idx}
          OR u_s.name ILIKE $${idx}
          OR u_plan.name ILIKE $${idx}
        )
    )
  )`);
    return true;
  }

  function buildListWhere({ filters = {}, search, permission = {}, user = {} }) {
    const values = [appType];
    const conditions = ["am.is_deleted = false", "am.app_type = $1"];

    if (permission?.can_view_days > 0) {
      conditions.push(`am.created_at >= CURRENT_DATE - INTERVAL '${permission.can_view_days - 1} days'`);
    }

    applyVisibility(user, permission, conditions, values);
    applyFilters(filters, conditions, values);
    applySearch(search, conditions, values);

    return { whereClause: `WHERE ${conditions.join(" AND ")}`, values };
  }

  async function countAudits(whereClause, values) {
    const [{ count }] = await dbQuery(
      `SELECT COUNT(*)::int AS count FROM ${T.AUDIT_MASTER} am ${whereClause}`,
      values
    );
    return Number(count) || 0;
  }

  async function findAudits(options = {}) {
    const {
      filters = {},
      search,
      sort = {},
      page = 1,
      limit = 10,
      fields = [],
      permission = {},
      user = {},
    } = options;

    const { whereClause, values } = buildListWhere({
      filters,
      search,
      permission,
      user,
    });

    const safePage = Math.max(1, Number(page) || 1);
    const safeLimit = Math.min(1000, Math.max(1, Number(limit) || 10));
    const offset = (safePage - 1) * safeLimit;

    const sortBy = ALLOWED_SORT_FIELDS.includes(sort.by) ? sort.by : "audit_id";
    const sortOrder = sort.order?.toUpperCase() === "DESC" ? "DESC" : "ASC";

    const limitIdx = values.length + 1;
    const offsetIdx = values.length + 2;
    const selectCore = fields.length ? fields.join(", ") : AUDIT_LIST_SELECT;

    const rows = await dbQuery(
      `SELECT ${selectCore},
       ${AUDIT_LOCATIONS_JSON} AS locations
     FROM ${T.AUDIT_MASTER} am
     ${whereClause}
     ORDER BY am.${sortBy} ${sortOrder}
     LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
      [...values, safeLimit, offset]
    );

    let total = rows.length;
    if (rows.length >= safeLimit || safePage > 1) {
      total = await countAudits(whereClause, values);
    }

    return {
      data: rows,
      total,
      page: safePage,
      limit: safeLimit,
      totalPages: Math.ceil(total / safeLimit) || 0,
    };
  }

  return {
    findAudits,
    ASSIGNED_USERS_SUBQUERY,
    AUDIT_DEFAULT_SELECT_FIELDS,
    AUDIT_LOCATIONS_JSON,
    appType,
  };
}

/** RM / IMS audits must only reference racks of the same `ims_location_master.type`. */
export async function assertAuditLocationIdsForAppType(locationIds, appType, { client = null } = {}) {
  const expected = String(appType ?? "").trim().toLowerCase();
  if (!ALLOWED_AUDIT_APP_TYPES.has(expected)) throw new Error("Invalid audit app type");

  const ids = [...new Set((locationIds || []).map((id) => Number(id)).filter(Number.isFinite))];
  if (!ids.length) return;

  const run = client ? (sql, params) => client.query(sql, params) : (sql, params) => dbQuery(sql, params);
  const res = await run(
    `SELECT location_id, lower(trim(COALESCE(type, ''))) AS type
     FROM ${T.LOCATION_MASTER}
     WHERE location_id = ANY($1::int[])`,
    [ids]
  );
  const rows = client ? res.rows : res;
  if ((rows || []).length !== ids.length) {
    throw new Error("One or more locations were not found");
  }
  const bad = rows.filter((r) => r.type !== expected);
  if (bad.length) {
    throw new Error(`Locations must be ${expected} racks only (${bad.length} mismatch)`);
  }
}

/** Location Complete remark (IMS + RM): required on a difference (missing / extra) or a reject. */
export function resolveCompleteRemarks({ comparison, resultRejected, remarks }) {
  const text = String(remarks ?? "").trim().slice(0, 1000) || null;
  const hasDifference = comparison?.missing?.length > 0 || comparison?.extra?.length > 0;
  if (!text && (hasDifference || resultRejected)) {
    throw Object.assign(new Error("Remark is required when the location has a difference or is rejected."), { status: 400 });
  }
  return text;
}
