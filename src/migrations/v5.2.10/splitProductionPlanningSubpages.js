/**
 * Production Planning = heading only.
 * Sub-page modules: production_sequence · production_manpower · production_table
 * - Copy perms from legacy production_planning
 * - Rename/remove production_table_view → production_table
 * - Remove production_calendar if present
 * - DELETE production_planning module after copying perms (heading only in UI, not a module)
 *
 * Note: mst_modules.sort_order is VARCHAR — always pass strings.
 */
import dbQuery from "../../config/db/db.js";
import { MST_TABLES as M } from "../../config/db/dbTables.js";

const LEGACY = "production_planning";
const MANPOWER = "production_manpower";
const TABLE = "production_table";
const TABLE_OLD = "production_table_view";
const CALENDAR_OLD = "production_calendar";

/** sort_order aligned with Production sidebar nav */
const SUBPAGES = [
  { name: "production_sequence", label: "Production Sequence", sort_order: "59" },
  { name: "production_manpower", label: "Production Manpower", sort_order: "60" },
  { name: "production_table", label: "Production Table", sort_order: "61" },
];

const NAV_SORT = [
  ["production_master", "54"],
  ["production_location_master", "55"],
  ["production_bin_master", "56"],
  ["production_tooling", "57"],
  ["production_job_card", "58"],
  ["production_sequence", "59"],
  ["production_manpower", "60"],
  ["production_table", "61"],
  ["production_entry", "62"],
  ["production_bin_manage", "63"],
  ["production_activity_logs", "64"],
];

async function ensureModule({ name, label, sort_order, is_active = true }) {
  const [existing] = await dbQuery(`SELECT id FROM ${M.MODULES} WHERE name = $1::text LIMIT 1`, [name]);
  if (!existing) {
    await dbQuery(
      `INSERT INTO ${M.MODULES} (name, label, sort_order, app_type, is_active)
       VALUES ($1::text, $2::text, $3::text, 'production', $4::boolean)`,
      [name, label, sort_order, is_active]
    );
    return;
  }
  await dbQuery(
    `UPDATE ${M.MODULES}
     SET label = $2::text,
         sort_order = $3::text,
         app_type = 'production',
         is_active = $4::boolean,
         updated_at = CURRENT_TIMESTAMP
     WHERE name = $1::text`,
    [name, label, sort_order, is_active]
  );
}

async function copyPermsFrom(sourceModuleName, targetModuleName) {
  await dbQuery(
    `INSERT INTO ${M.USER_PERMISSIONS} (
       user_id, module_id,
       can_view, can_view_days, can_add, can_edit, can_edit_days, can_delete, can_authorize
     )
     SELECT
       up.user_id, nm.id,
       up.can_view, up.can_view_days, up.can_add, up.can_edit, up.can_edit_days, up.can_delete, up.can_authorize
     FROM ${M.USER_PERMISSIONS} up
     INNER JOIN ${M.MODULES} lm ON lm.id = up.module_id AND lm.name = $1::text
     INNER JOIN ${M.MODULES} nm ON nm.name = $2::text
     WHERE COALESCE(up.is_deleted, false) = false
       AND NOT EXISTS (
         SELECT 1 FROM ${M.USER_PERMISSIONS} x
         WHERE x.user_id = up.user_id
           AND x.module_id = nm.id
           AND COALESCE(x.is_deleted, false) = false
       )`,
    [sourceModuleName, targetModuleName]
  );
}

async function orMergePerms(sourceModuleName, targetModuleName) {
  await dbQuery(
    `UPDATE ${M.USER_PERMISSIONS} AS tgt
     SET
       can_view = (COALESCE(tgt.can_view, false) OR COALESCE(src.can_view, false)),
       can_add = (COALESCE(tgt.can_add, false) OR COALESCE(src.can_add, false)),
       can_edit = (COALESCE(tgt.can_edit, false) OR COALESCE(src.can_edit, false)),
       can_delete = (COALESCE(tgt.can_delete, false) OR COALESCE(src.can_delete, false)),
       can_authorize = (COALESCE(tgt.can_authorize, false) OR COALESCE(src.can_authorize, false)),
       can_view_days = GREATEST(COALESCE(tgt.can_view_days, 0), COALESCE(src.can_view_days, 0)),
       can_edit_days = GREATEST(COALESCE(tgt.can_edit_days, 0), COALESCE(src.can_edit_days, 0)),
       updated_at = CURRENT_TIMESTAMP
     FROM ${M.USER_PERMISSIONS} AS src
     INNER JOIN ${M.MODULES} AS src_m ON src_m.id = src.module_id AND src_m.name = $1::text
     INNER JOIN ${M.MODULES} AS tgt_m ON tgt_m.name = $2::text
     WHERE tgt.module_id = tgt_m.id
       AND tgt.user_id = src.user_id
       AND COALESCE(src.is_deleted, false) = false
       AND COALESCE(tgt.is_deleted, false) = false`,
    [sourceModuleName, targetModuleName]
  );
}

async function deleteModuleByName(name) {
  const [row] = await dbQuery(`SELECT id FROM ${M.MODULES} WHERE name = $1::text LIMIT 1`, [name]);
  if (!row) return;
  await dbQuery(`DELETE FROM ${M.USER_PERMISSIONS} WHERE module_id = $1`, [row.id]);
  await dbQuery(`DELETE FROM ${M.MODULES} WHERE id = $1`, [row.id]);
}

export default async function splitProductionPlanningSubpages() {
  for (const mod of SUBPAGES) {
    await ensureModule(mod);
  }

  // Legacy planning → each sub-page
  for (const mod of SUBPAGES) {
    await copyPermsFrom(LEGACY, mod.name);
  }

  // table_view → table
  const [oldTable] = await dbQuery(`SELECT id FROM ${M.MODULES} WHERE name = $1::text LIMIT 1`, [TABLE_OLD]);
  if (oldTable) {
    await copyPermsFrom(TABLE_OLD, TABLE);
    await orMergePerms(TABLE_OLD, TABLE);
    await deleteModuleByName(TABLE_OLD);
  }

  // calendar → manpower (if still present)
  const [cal] = await dbQuery(`SELECT id FROM ${M.MODULES} WHERE name = $1::text LIMIT 1`, [CALENDAR_OLD]);
  if (cal) {
    await copyPermsFrom(CALENDAR_OLD, MANPOWER);
    await orMergePerms(CALENDAR_OLD, MANPOWER);
    await deleteModuleByName(CALENDAR_OLD);
  }

  // Keep Settings module list order = navbar
  for (const [name, sort_order] of NAV_SORT) {
    await dbQuery(
      `UPDATE ${M.MODULES}
       SET sort_order = $2::text, updated_at = CURRENT_TIMESTAMP
       WHERE name = $1::text`,
      [name, sort_order]
    );
  }

  // production_planning is not a real module — remove after perms copied to sub-pages
  await deleteModuleByName(LEGACY);
}
