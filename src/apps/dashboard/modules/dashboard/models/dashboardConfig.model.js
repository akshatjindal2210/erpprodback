import dbQuery from "../../../../../config/db/db.js";
import { MST_TABLES } from "../../../../../config/db/dbTables.js";
import { DASHBOARD_CONFIG_TABLE } from "../../../lib/config/tables/dashboard/dashboardConfig.table.js";
import { buildDashboardDocument, normalizeAttributeIds, normalizeUserIds, parseDashboardDocument, resolveDashboardAudienceScope } from "../../../lib/utils/schema/dashboardJsonSchema.js";

/** Keep user attribute_ids order (last = default winner). Dedupes only. */
function normalizeIdsPreserveOrder(ids = []) {
  if (!Array.isArray(ids)) return [];
  const out = [];
  const seen = new Set();
  for (const value of ids) {
    const n = Number(value);
    if (!Number.isInteger(n) || n <= 0 || seen.has(n)) continue;
    seen.add(n);
    out.push(n);
  }
  return out;
}

async function getUserAttributeIds(userId) {
  const uid = Number(userId);
  if (!Number.isInteger(uid) || uid <= 0) return [];
  const [row] = await dbQuery(
    `SELECT attribute_ids FROM ${MST_TABLES.USERS} WHERE id = $1 AND is_deleted = false`,
    [uid],
  );
  return normalizeIdsPreserveOrder(row?.attribute_ids || []);
}

function userMatchesAttributeTargets(userAttributeIds = [], targetAttributeIds = []) {
  if (!userAttributeIds.length || !targetAttributeIds.length) return false;
  const set = new Set(targetAttributeIds);
  return userAttributeIds.some((id) => set.has(id));
}

export async function listDashboardConfigs(appKey, pageKey, { includeDraft = true } = {}) {  
  const rows = await dbQuery(
    `SELECT * FROM ${DASHBOARD_CONFIG_TABLE}
      WHERE dashboard_json->'meta'->>'appKey' = $1
        AND dashboard_json->'meta'->>'pageKey' = $2
        AND COALESCE((dashboard_json->'meta'->>'active')::boolean, true) = true
        ${includeDraft ? "" : "AND COALESCE((dashboard_json->'meta'->>'published')::boolean, false) = true"}
      ORDER BY updated_at DESC, id DESC`,
    [appKey, pageKey],
  );
  return rows;
}

export async function getDashboardConfigByKey( appKey, pageKey, dashboardKey, { publishedOnly = false } = {} ) {
  const rows = await dbQuery(
    `SELECT * FROM ${DASHBOARD_CONFIG_TABLE}
      WHERE dashboard_json->'meta'->>'appKey' = $1
        AND dashboard_json->'meta'->>'pageKey' = $2
        AND dashboard_json->'meta'->>'dashboardKey' = $3
        AND COALESCE((dashboard_json->'meta'->>'active')::boolean, true) = true
        ${publishedOnly ? "AND COALESCE((dashboard_json->'meta'->>'published')::boolean, false) = true" : ""}
      ORDER BY updated_at DESC, id DESC
      LIMIT 1`,
    [appKey, pageKey, dashboardKey],
  );
  return rows[0] || null;
}

export async function getGlobalDashboardConfig(appKey, pageKey, { publishedOnly = false } = {}) {
  return getDashboardConfigByKey(appKey, pageKey, "default", { publishedOnly });
}

export async function getUserDashboardConfig(appKey, pageKey, userId, { publishedOnly = false } = {}) {
  const accessible = await listUserAccessibleDashboards(appKey, pageKey, userId, { publishedOnly });
  if (!accessible.length) return null;
  const defaultKey = resolveUserDefaultDashboardKey(accessible, userId);
  return getDashboardConfigByKey(appKey, pageKey, defaultKey, { publishedOnly });
}

export async function listAllPublishedDashboards(appKey, pageKey, { publishedOnly = true } = {}) {
  const rows = await listDashboardConfigs(appKey, pageKey, { includeDraft: !publishedOnly });
  const dashboards = [];

  for (const row of rows) {
    const { meta } = parseDashboardDocument(row?.dashboard_json);
    if (publishedOnly && meta?.published !== true) continue;

    const dashboardKey = String(meta?.dashboardKey || "default").trim().toLowerCase() || "default";
    const targetUserIds = normalizeUserIds(meta?.targetUserIds || []);
    const targetAttributeIds = normalizeAttributeIds(meta?.targetAttributeIds || []);
    dashboards.push({
      dashboardKey,
      dashboardName: String(meta?.dashboardName || dashboardKey).trim() || dashboardKey,
      scope: String(meta?.scope || resolveDashboardAudienceScope(targetUserIds, targetAttributeIds) || "global"),
      targetUserIds,
      defaultForUserIds: normalizeUserIds(meta?.defaultForUserIds || []),
      targetAttributeIds,
      defaultForAttributeIds: normalizeAttributeIds(meta?.defaultForAttributeIds || []),
      targetUserCount: targetUserIds.length,
      targetAttributeCount: targetAttributeIds.length,
      updatedAt: row.updated_at || null,
    });
  }

  return dashboards.sort((rowA, rowB) => {
    if (rowA.dashboardKey === "default") return -1;
    if (rowB.dashboardKey === "default") return 1;
    const timeA = new Date(rowA.updatedAt || 0).getTime();
    const timeB = new Date(rowB.updatedAt || 0).getTime();
    return timeB - timeA;
  });
}

export async function listUserAccessibleDashboards(appKey, pageKey, userId, { publishedOnly = true } = {}) {
  const numericUserId = Number(userId);
  if (!Number.isInteger(numericUserId) || numericUserId <= 0) return [];
  const userAttributeIds = await getUserAttributeIds(numericUserId);
  const rows = await listDashboardConfigs(appKey, pageKey, { includeDraft: !publishedOnly });
  const clones = [];
  let globalDefault = null;

  for (const row of rows) {
    const { meta } = parseDashboardDocument(row?.dashboard_json);
    if (publishedOnly && meta?.published !== true) continue;

    const dashboardKey = String(meta?.dashboardKey || "default");
    const targetUserIds = normalizeUserIds(meta?.targetUserIds || []);
    const targetAttributeIds = normalizeAttributeIds(meta?.targetAttributeIds || []);
    const defaultForUserIds = normalizeUserIds(meta?.defaultForUserIds || []);
    const defaultForAttributeIds = normalizeAttributeIds(meta?.defaultForAttributeIds || []);
    const scope = String(meta?.scope || resolveDashboardAudienceScope(targetUserIds, targetAttributeIds) || "global");

    if (dashboardKey === "default" && scope === "global") {
      globalDefault = {
        dashboardKey,
        dashboardName: String(meta?.dashboardName || "Default").trim() || "Default",
        scope,
        targetUserIds: [],
        defaultForUserIds,
        targetAttributeIds: [],
        defaultForAttributeIds,
        targetUserCount: 0,
        targetAttributeCount: 0,
        updatedAt: row.updated_at || null,
      };
      continue;
    }

    if (scope === "global") continue;

    const byUser = targetUserIds.includes(numericUserId);
    const byAttribute = userMatchesAttributeTargets(userAttributeIds, targetAttributeIds);
    if (!byUser && !byAttribute) continue;

    clones.push({
      dashboardKey,
      dashboardName: String(meta?.dashboardName || dashboardKey).trim() || dashboardKey,
      scope,
      targetUserIds,
      defaultForUserIds,
      targetAttributeIds,
      defaultForAttributeIds,
      targetUserCount: targetUserIds.length,
      targetAttributeCount: targetAttributeIds.length,
      updatedAt: row.updated_at || null,
      matchedByUser: byUser,
      matchedByAttribute: byAttribute,
      userAttributeIds,
    });
  }

  // Assigned clone dashboards replace the app global default for that user.
  if (clones.length) return clones;
  return globalDefault ? [globalDefault] : [];
}

export function resolveUserDefaultDashboardKey(accessible = [], userId) {
  const numericUserId = Number(userId);
  if (!accessible.length) return "default";

  // 1) Person-specific default wins
  const markedUserDefault = accessible.find((item) =>
    (item.defaultForUserIds || []).includes(numericUserId),
  );
  if (markedUserDefault) return markedUserDefault.dashboardKey;

  // 2) Attribute default — last matching attribute on the user
  const userAttributeIds = normalizeIdsPreserveOrder(accessible[0]?.userAttributeIds || []);
  if (userAttributeIds.length) {
    for (let i = userAttributeIds.length - 1; i >= 0; i -= 1) {
      const attrId = userAttributeIds[i];
      const markedAttrDefault = accessible.find((item) =>
        (item.defaultForAttributeIds || []).includes(attrId),
      );
      if (markedAttrDefault) return markedAttrDefault.dashboardKey;
    }
  }

  if (accessible.length === 1) return accessible[0].dashboardKey;

  const sorted = [...accessible].sort((rowA, rowB) => {
    const sizeA = (Number(rowA?.targetUserCount) || 0) + (Number(rowA?.targetAttributeCount) || 0);
    const sizeB = (Number(rowB?.targetUserCount) || 0) + (Number(rowB?.targetAttributeCount) || 0);
    if (sizeA !== sizeB) return sizeA - sizeB;
    const timeA = new Date(rowA.updatedAt || 0).getTime();
    const timeB = new Date(rowB.updatedAt || 0).getTime();
    return timeB - timeA;
  });
  return sorted[0]?.dashboardKey || accessible[0]?.dashboardKey || "default";
}

export async function userCanAccessDashboard(appKey, pageKey, userId, dashboardKey, { publishedOnly = true } = {}) {
  const normalizedKey = String(dashboardKey || "default").trim().toLowerCase() || "default";
  const accessible = await listUserAccessibleDashboards(appKey, pageKey, userId, { publishedOnly });
  return accessible.some((item) => item.dashboardKey === normalizedKey);
}

export async function clearDefaultForUsersFromOtherDashboards(appKey, pageKey, keepDashboardKey, userIds = [], actorId = null) {
  const normalizedKeepKey = String(keepDashboardKey || "default").trim().toLowerCase() || "default";
  const normalizedUserIds = normalizeUserIds(userIds);
  if (!normalizedUserIds.length) return;

  const rows = await listDashboardConfigs(appKey, pageKey, { includeDraft: true });
  for (const row of rows) {
    const { doc, meta, widgets } = parseDashboardDocument(row?.dashboard_json);
    const dashboardKey = String(meta?.dashboardKey || "default");
    if (dashboardKey === normalizedKeepKey) continue;

    const existingDefaults = normalizeUserIds(meta?.defaultForUserIds || []);
    const nextDefaults = existingDefaults.filter((id) => !normalizedUserIds.includes(id));
    if (nextDefaults.length === existingDefaults.length) continue;

    const payload = buildDashboardDocument({
      appKey: meta.appKey || appKey,
      pageKey: meta.pageKey || pageKey,
      dashboardKey,
      dashboardName: meta.dashboardName || dashboardKey,
      scope: meta.scope || "global",
      targetUserIds: meta.targetUserIds || [],
      defaultForUserIds: nextDefaults,
      targetAttributeIds: meta.targetAttributeIds || [],
      defaultForAttributeIds: meta.defaultForAttributeIds || [],
      widgets,
      actorId,
      isPublished: meta.published !== false,
      isActive: meta.active !== false,
      version: doc.version || 1,
      pageModule: meta.pageModule || null,
    });
    await dbQuery(
      `UPDATE ${DASHBOARD_CONFIG_TABLE}
          SET dashboard_json = $1,
              updated_at = CURRENT_TIMESTAMP
        WHERE id = $2`,
      [payload, row.id],
    );
  }
}

export async function clearDefaultForAttributesFromOtherDashboards(appKey, pageKey, keepDashboardKey, attributeIds = [], actorId = null) {
  const normalizedKeepKey = String(keepDashboardKey || "default").trim().toLowerCase() || "default";
  const normalizedAttrIds = normalizeAttributeIds(attributeIds);
  if (!normalizedAttrIds.length) return;

  const rows = await listDashboardConfigs(appKey, pageKey, { includeDraft: true });
  for (const row of rows) {
    const { doc, meta, widgets } = parseDashboardDocument(row?.dashboard_json);
    const dashboardKey = String(meta?.dashboardKey || "default");
    if (dashboardKey === normalizedKeepKey) continue;

    const existingDefaults = normalizeAttributeIds(meta?.defaultForAttributeIds || []);
    const nextDefaults = existingDefaults.filter((id) => !normalizedAttrIds.includes(id));
    if (nextDefaults.length === existingDefaults.length) continue;

    const payload = buildDashboardDocument({
      appKey: meta.appKey || appKey,
      pageKey: meta.pageKey || pageKey,
      dashboardKey,
      dashboardName: meta.dashboardName || dashboardKey,
      scope: meta.scope || "global",
      targetUserIds: meta.targetUserIds || [],
      defaultForUserIds: meta.defaultForUserIds || [],
      targetAttributeIds: meta.targetAttributeIds || [],
      defaultForAttributeIds: nextDefaults,
      widgets,
      actorId,
      isPublished: meta.published !== false,
      isActive: meta.active !== false,
      version: doc.version || 1,
      pageModule: meta.pageModule || null,
    });
    await dbQuery(
      `UPDATE ${DASHBOARD_CONFIG_TABLE}
          SET dashboard_json = $1,
              updated_at = CURRENT_TIMESTAMP
        WHERE id = $2`,
      [payload, row.id],
    );
  }
}

export async function upsertDashboardConfig({
  appKey,
  pageKey,
  dashboardKey,
  dashboardName,
  scope = "global",
  targetUserIds = [],
  targetAttributeIds = [],
  dashboardJson,
  actorId = null,
  isPublished = true,
  pageModule = null,
  defaultForUserIds = undefined,
  defaultForAttributeIds = undefined,
}) {
  const normalizedDashboardKey = String(dashboardKey || "default").trim().toLowerCase() || "default";
  const normalizedTargetUsers = normalizeUserIds(targetUserIds);
  const normalizedTargetAttrs = normalizeAttributeIds(targetAttributeIds);
  const normalizedScope =
    String(scope || "").toLowerCase() === "global" && !normalizedTargetUsers.length && !normalizedTargetAttrs.length
      ? "global"
      : resolveDashboardAudienceScope(normalizedTargetUsers, normalizedTargetAttrs);
  const incoming = parseDashboardDocument(dashboardJson);
  const rows = await listDashboardConfigs(appKey, pageKey, { includeDraft: true });
  const existing = rows.find((row) => {
    const { meta } = parseDashboardDocument(row?.dashboard_json);
    return String(meta?.dashboardKey || "") === normalizedDashboardKey;
  });
  const existingMeta = existing ? parseDashboardDocument(existing.dashboard_json).meta : {};
  const resolvedPageModule =
    pageModule !== undefined && pageModule !== null
      ? String(pageModule || "").trim() || null
      : existingMeta?.pageModule || null;
  const resolvedDefaultForUserIds =
    defaultForUserIds !== undefined
      ? normalizeUserIds(defaultForUserIds)
      : normalizeUserIds(existingMeta?.defaultForUserIds || []);
  const resolvedDefaultForAttributeIds =
    defaultForAttributeIds !== undefined
      ? normalizeAttributeIds(defaultForAttributeIds)
      : normalizeAttributeIds(existingMeta?.defaultForAttributeIds || []);

  const existingDoc = existing ? parseDashboardDocument(existing.dashboard_json).doc : {};
  const incomingLayoutPx = Array.isArray(incoming.doc?.layout_px) ? incoming.doc.layout_px : [];
  const existingLayoutPx = Array.isArray(existingDoc?.layout_px) ? existingDoc.layout_px : [];
  // Prefer incoming layout_px; if omitted (widget-only saves), keep the existing pixel layout.
  const resolvedLayoutPx = incomingLayoutPx.length ? incomingLayoutPx : existingLayoutPx;
  const incomingCanvasWidth = Number(incoming.doc?.canvas_width);
  const existingCanvasWidth = Number(existingDoc?.canvas_width);
  const resolvedCanvasWidth = Number.isFinite(incomingCanvasWidth) && incomingCanvasWidth >= 200
    ? Math.round(incomingCanvasWidth)
    : (Number.isFinite(existingCanvasWidth) && existingCanvasWidth >= 200
      ? Math.round(existingCanvasWidth)
      : null);

  const incomingLayoutPxMobile = Array.isArray(incoming.doc?.layout_px_mobile) ? incoming.doc.layout_px_mobile : [];
  const existingLayoutPxMobile = Array.isArray(existingDoc?.layout_px_mobile) ? existingDoc.layout_px_mobile : [];
  const resolvedLayoutPxMobile = incomingLayoutPxMobile.length
    ? incomingLayoutPxMobile
    : (Object.prototype.hasOwnProperty.call(incoming.doc || {}, "layout_px_mobile")
      ? incomingLayoutPxMobile
      : existingLayoutPxMobile);
  const incomingCanvasWidthMobile = Number(incoming.doc?.canvas_width_mobile);
  const existingCanvasWidthMobile = Number(existingDoc?.canvas_width_mobile);
  const resolvedCanvasWidthMobile = Number.isFinite(incomingCanvasWidthMobile) && incomingCanvasWidthMobile >= 200
    ? Math.round(incomingCanvasWidthMobile)
    : (Number.isFinite(existingCanvasWidthMobile) && existingCanvasWidthMobile >= 200
      ? Math.round(existingCanvasWidthMobile)
      : null);

  const payload = {
    ...buildDashboardDocument({
      appKey,
      pageKey,
      dashboardKey: normalizedDashboardKey,
      dashboardName: String(dashboardName || normalizedDashboardKey || "Dashboard").trim(),
      scope: normalizedScope,
      targetUserIds: normalizedTargetUsers,
      defaultForUserIds: resolvedDefaultForUserIds,
      targetAttributeIds: normalizedTargetAttrs,
      defaultForAttributeIds: resolvedDefaultForAttributeIds,
      widgets: incoming.widgets,
      actorId,
      isPublished,
      version: incoming.doc?.version || 1,
      pageModule: resolvedPageModule,
    }),
    ...(resolvedLayoutPx.length ? { layout_px: resolvedLayoutPx } : {}),
    ...(resolvedCanvasWidth != null ? { canvas_width: resolvedCanvasWidth } : {}),
    ...(resolvedLayoutPxMobile.length ? { layout_px_mobile: resolvedLayoutPxMobile } : {}),
    ...(resolvedCanvasWidthMobile != null ? { canvas_width_mobile: resolvedCanvasWidthMobile } : {}),
  };

  if (existing?.id) {
    const updated = await dbQuery(
      `UPDATE ${DASHBOARD_CONFIG_TABLE}
          SET dashboard_json = $1,
              updated_at = CURRENT_TIMESTAMP
        WHERE id = $2
        RETURNING *`,
      [payload, existing.id],
    );
    return updated[0] || null;
  }

  const inserted = await dbQuery(
    `INSERT INTO ${DASHBOARD_CONFIG_TABLE} (dashboard_json) VALUES ($1) RETURNING *`,
    [payload],
  );
  return inserted[0] || null;
}

export async function getDashboardWidgetsFromConfig(appKey, pageKey, dashboardKey = "default") {
  const row = await getDashboardConfigByKey(appKey, pageKey, dashboardKey, { publishedOnly: false });
  if (!row) return [];
  const { widgets } = parseDashboardDocument(row.dashboard_json);
  return widgets;
}

export async function saveDashboardWidgetsToConfig({
  appKey,
  pageKey,
  dashboardKey = "default",
  dashboardName = "Default",
  scope = "global",
  targetUserIds = [],
  widgets = [],
  actorId = null,
  isPublished = false,
}) {
  const existing = await getDashboardConfigByKey(appKey, pageKey, dashboardKey, { publishedOnly: false });
  const { doc } = parseDashboardDocument(existing?.dashboard_json || {});
  return upsertDashboardConfig({
    appKey,
    pageKey,
    dashboardKey,
    dashboardName,
    scope,
    targetUserIds,
    dashboardJson: {
      version: doc?.version || 1,
      widgets,
      ...(Array.isArray(doc?.layout_px) && doc.layout_px.length ? { layout_px: doc.layout_px } : {}),
      ...(Number.isFinite(Number(doc?.canvas_width)) && Number(doc.canvas_width) >= 200
        ? { canvas_width: Math.round(Number(doc.canvas_width)) }
        : {}),
      ...(Array.isArray(doc?.layout_px_mobile) && doc.layout_px_mobile.length
        ? { layout_px_mobile: doc.layout_px_mobile }
        : {}),
      ...(Number.isFinite(Number(doc?.canvas_width_mobile)) && Number(doc.canvas_width_mobile) >= 200
        ? { canvas_width_mobile: Math.round(Number(doc.canvas_width_mobile)) }
        : {}),
    },
    actorId,
    isPublished,
  });
}

export async function deactivateDashboardByKey(appKey, pageKey, dashboardKey, actorId = null) {
  const existing = await getDashboardConfigByKey(appKey, pageKey, dashboardKey, { publishedOnly: false });
  if (!existing?.id) return null;
  const { doc, meta, widgets } = parseDashboardDocument(existing.dashboard_json);
  const updatedPayload = buildDashboardDocument({
    appKey: meta.appKey || appKey,
    pageKey: meta.pageKey || pageKey,
    dashboardKey: meta.dashboardKey || dashboardKey,
    dashboardName: meta.dashboardName || dashboardKey,
    scope: meta.scope || "global",
    targetUserIds: meta.targetUserIds || [],
    defaultForUserIds: meta.defaultForUserIds || [],
    targetAttributeIds: meta.targetAttributeIds || [],
    defaultForAttributeIds: meta.defaultForAttributeIds || [],
    widgets,
    actorId,
    isPublished: meta.published !== false,
    isActive: false,
    version: doc.version || 1,
    pageModule: meta.pageModule || null,
  });
  const rows = await dbQuery(
    `UPDATE ${DASHBOARD_CONFIG_TABLE}
        SET dashboard_json = $1,
            updated_at = CURRENT_TIMESTAMP
      WHERE id = $2
      RETURNING *`,
    [updatedPayload, existing.id],
  );
  return rows[0] || null;
}
