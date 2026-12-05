import { findPermissions, findPermission, findPermissionById, upsertPermission, upsertBulkPermissions, updatePermissionById, deletePermission, deletePermissionById, findUserAppAccess } from "../models/permission.model.js";
import User from "../../users/models/user.model.js";
import { findModule } from "../../modules/models/module.model.js";
import { getCrudModuleConfig } from "../../../lib/config/crud/crudModules.js";
import { extractListParams, sanitizeFilters } from "../../../lib/utils/query/queryHelper.js";
import { auditUserName } from "../../../lib/utils/auth/approval.js";
import { clearCachedPermissions, setCachedPermissions } from "../../../../../config/auth/permissionCache.js";
import { emitToUser } from "../../../lib/utils/realtime/socket.js";
import { getEffectivePermissions, userAttributeMachineScope } from "../../attributes/models/attribute.model.js";
import { mergeAppAccessWithPermissions } from "../utils/effectivePermissions.js";

const PERM_CFG = getCrudModuleConfig("user_permissions");

async function refreshUserPermissionCache(userId) {
  const targetId = Number(userId);
  if (!Number.isFinite(targetId) || targetId <= 0) return;
  clearCachedPermissions(targetId);
  try {
    const [cleaned, user] = await Promise.all([
      getEffectivePermissions(targetId),
      User.getById(targetId),
    ]);
    setCachedPermissions(targetId, cleaned);
    const freshAppAccess = mergeAppAccessWithPermissions(
      await findUserAppAccess(targetId),
      cleaned
    );
    emitToUser(targetId, "permissions_updated", {
      user_id: targetId,
      permissions: cleaned,
      app_access: freshAppAccess,
      special_permissions: user?.special_permissions ?? {},
      attribute_ids: Array.isArray(user?.attribute_ids) ? user.attribute_ids.map(Number).filter((n) => n > 0) : [],
      attribute_machine_scope: await userAttributeMachineScope(targetId),
    });
  } catch (err) {
    console.error("[permissions] cache refresh failed:", err?.message || err);
  }
}

export const getUserPermissions = async (req, res) => {
  try {
    const { page, limit, filters, sortBy, order, search } = extractListParams(req.body, {
      sortBy: "up.id",
      order: "DESC"
    });
    const appliedFilters = sanitizeFilters(filters, PERM_CFG.filterFields);
    const result = await findPermissions({
      filters: appliedFilters,
      search,
      sort: { by: sortBy, order },
      page,
      limit
    });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const getPermissionById = async (req, res) => {
  try {
    const { id } = req.body;
    if (!id) return res.status(400).json({ success: false, message: "Permission ID required" });
    const data = await findPermissionById(id);
    if (!data) return res.status(404).json({ success: false, message: "Permission not found" });
    res.json({ success: true, data });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const setPermission = async (req, res) => {
  try {
    const { user_id, module_id, can_view, can_add, can_edit, can_delete } = req.body;

    const user = await User.getById(user_id);
    if (!user) return res.status(404).json({ success: false, message: "User not found" });

    const module = await findModule({ id: module_id });
    if (!module) return res.status(404).json({ success: false, message: "Module not found" });

    const permission = await upsertPermission(user_id, module_id, { can_view, can_add, can_edit, can_delete });
    await refreshUserPermissionCache(user_id);
    res.json({ success: true, data: permission });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const setBulkPermissions = async (req, res) => {
  try {
    const { user_id, permissions } = req.body;

    if (!Array.isArray(permissions) || permissions.length === 0)
      return res.status(400).json({ success: false, message: "permissions array required" });

    const user = await User.getById(user_id);
    if (!user) return res.status(404).json({ success: false, message: "User not found" });

    const result = await upsertBulkPermissions(user_id, permissions);
    await refreshUserPermissionCache(user_id);
    res.json({ success: true, data: result });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const removePermission = async (req, res) => {
  try {
    const { id, user_id, module_id } = req.body;
    if (id) {
      const deleted = await deletePermissionById(id, { deleted_by: auditUserName(req) });
      if (!deleted) return res.status(404).json({ success: false, message: "Permission not found" });
      if (deleted.user_id != null) await refreshUserPermissionCache(deleted.user_id);
      return res.json({ success: true, message: "Permission removed" });
    }

    const permission = await findPermission(user_id, module_id);
    if (!permission) return res.status(404).json({ success: false, message: "Permission not found" });

    await deletePermission(user_id, module_id, { deleted_by: auditUserName(req) });
    await refreshUserPermissionCache(user_id);
    res.json({ success: true, message: "Permission removed" });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const updatePermission = async (req, res) => {
  try {
    const { id, can_view, can_view_days, can_add, can_edit, can_edit_days, can_delete, can_authorize } = req.body;
    if (!id) return res.status(400).json({ success: false, message: "Permission ID required" });

    const updated = await updatePermissionById(
      id,
      { can_view, can_view_days, can_add, can_edit, can_edit_days, can_delete, can_authorize },
      { updated_by: auditUserName(req) }
    );

    if (!updated) return res.status(404).json({ success: false, message: "Permission not found" });
    if (updated.user_id != null) await refreshUserPermissionCache(updated.user_id);
    res.json({ success: true, data: updated });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};
