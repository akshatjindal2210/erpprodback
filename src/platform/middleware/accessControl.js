import dbQuery from "../../config/db/db.js";
import { MST_TABLES as M } from "../../config/db/dbTables.js";
import { getCachedPermissions, setCachedPermissions } from "../../config/auth/permissionCache.js";
import { findUserAppAccess } from "../../apps/core/identity/permissions/models/permission.model.js";
import { getEffectivePermissions } from "../../apps/core/identity/attributes/models/attribute.model.js";
import { orPermissionRows } from "../../apps/core/identity/permissions/utils/effectivePermissions.js";

import { MODULE_DISABLED_MESSAGE, NO_ACCESS_MESSAGE } from "../constants/messages.js";
import { APP_META } from "../../config/portal/portalModules.js";

async function loadEffectivePermissions(userId) {
  let permissions = getCachedPermissions(userId);
  if (!permissions) {
    permissions = await getEffectivePermissions(userId);
    setCachedPermissions(userId, permissions || []);
  }
  return permissions || [];
}

/** Permission gate. Module notifications fire from activity log (`scheduleNotifyFromActivity`), not here. */
export const accessControl = (moduleName, actions) => {
  const check = checkModuleAccess(moduleName, actions);
  return (req, res, next) => check(req, res, next);
};

function checkModuleAccess(moduleName, actions) {
  return async (req, res, next) => {
    try {
      const user = req.user;

      if (!user) {
        return res.status(401).json({ success: false, message: "Unauthorized user not found" });
      }

      // Super admin bypass
      const userType = String(user.type || user.role || "").toLowerCase().trim();
      if (userType === "super_admin") {
        // console.log("[AccessControl] Super Admin bypass triggered for user:", user.id);
        req.permission = {
          can_view: true,
          can_view_days: 0,
          can_add: true,
          can_edit: true,
          can_edit_days: 0,
          can_delete: true,
          can_authorize: true
        };
        return next();
      }

      if (!userType) {
         console.error("[AccessControl] User has no type/role:", user);
      }

      // Ensure actions is an array
      const actionList = Array.isArray(actions) ? actions : [actions];

      // Special case: app_configuration view is allowed for anyone with any app access (for shortcuts)
      if (moduleName === "app_configuration" && actionList.length === 1 && actionList[0] === "view") {
        const appAccess = await findUserAppAccess(user.id);
        const hasAnyAppAccess = Object.values(appAccess).some(val => !!val);
        if (hasAnyAppAccess) {
          req.permission = { can_view: true, can_view_days: 0 };
          return next();
        }
      }

      // Hard gate: module must be active right now.
      const [moduleRow] = await dbQuery(
        `SELECT is_active, app_type
         FROM ${M.MODULES}
         WHERE name = $1
         LIMIT 1`,
        [moduleName]
      );

      if (!moduleRow || moduleRow.is_active !== true) {
        return res.status(403).json({
          success: false,
          message: MODULE_DISABLED_MESSAGE
        });
      }

      const appAccess = await findUserAppAccess(user.id);
      const moduleAppType = moduleRow.app_type;

      // Explicit Allow-access OFF → block app APIs (module rows may still exist on purpose)
      if (
        moduleAppType &&
        moduleAppType !== "core" &&
        Object.prototype.hasOwnProperty.call(appAccess, moduleAppType) &&
        appAccess[moduleAppType] !== true
      ) {
        return res.status(403).json({ success: false, message: NO_ACCESS_MESSAGE });
      }

      // Direct user permissions + attribute permissions (runtime merge)
      const permissions = await loadEffectivePermissions(user.id);

      // Find permissions for the requested module
      const modulePerm = permissions.find(p => p.module_name === moduleName);

      if (modulePerm) {
        if (modulePerm.module_is_active === false) {
          return res.status(403).json({
            success: false,
            message: MODULE_DISABLED_MESSAGE
          });
        }

        // Check allowed actions
        const isAllowed = actionList.some(action => modulePerm[`can_${action}`]);
        if (isAllowed) {
          // Attach permissions to request
          req.permission = modulePerm;
          return next();
        }
      }

      // --- Fallback: App Level Access ---
      // If granular permission check fails, check if user has access to the APP that this module belongs to.
      // For "view" actions on "core" modules (like users), we also allow if they have access to ANY other app (like task).

      // 1. Direct app access check — only when app has no granular module permissions
      if (appAccess[moduleAppType] && APP_META[moduleAppType]?.permissions === false) {
        if (actionList.length === 1 && actionList[0] === "view") {
          req.permission = { can_view: true, can_view_days: 0 };
          return next();
        }
      }

      // 2. Cross-app dependency check: 
      // If a user has access to Task or IMS, they likely need "view" access to core modules like "users", "departments", etc.
      if (moduleAppType === "core" && (actionList.length === 1 && actionList[0] === "view")) {
        const hasAnyAppAccess = Object.values(appAccess).some(val => !!val);
        if (hasAnyAppAccess) {
          req.permission = { can_view: true, can_view_days: 0 };
          return next();
        }
      }

      return res.status(403).json({ success: false, message: NO_ACCESS_MESSAGE });
    } catch (err) {
      console.error("accessControl error:", err);
      res.status(500).json({ success: false, message: "Internal server error" });
    }
  };
}

/**
 * Allow if the user satisfies ANY of the given { moduleName, actions } pairs.
 * Default: attach `req.permission` from the first match (order matters).
 * `merge: true` ORs every matching module — use when one API is shared by
 * several modules and the user may hold a different single flag on each.
 * @param {Array<{ moduleName: string, actions: string | string[] }>} alternatives
 * @param {{ merge?: boolean }} [options]
 */
export const accessControlAny = (alternatives, options = {}) => {
  const mergeMatches = options.merge === true;
  return async (req, res, next) => {
    try {
      const user = req.user;

      if (!user) {
        return res.status(401).json({ success: false, message: "Unauthorized user not found" });
      }

      const userType = String(user.type || user.role || "").toLowerCase().trim();
      if (userType === "super_admin") {
        // console.log("[AccessControlAny] Super Admin bypass triggered for user:", user.id);
        req.permission = {
          can_view: true,
          can_view_days: 0,
          can_add: true,
          can_edit: true,
          can_edit_days: 0,
          can_delete: true,
          can_authorize: true
        };
        return next();
      }

      const permissions = await loadEffectivePermissions(user.id);
      if (!permissions.length) {
        return res.status(403).json({ success: false, message: NO_ACCESS_MESSAGE });
      }

      const matched = [];
      for (const alt of alternatives) {
        const { moduleName, actions } = alt;
        if (!moduleName) continue;

        const [moduleRow] = await dbQuery(
          `SELECT is_active, app_type FROM ${M.MODULES} WHERE name = $1 LIMIT 1`,
          [moduleName]
        );
        if (!moduleRow || moduleRow.is_active !== true) continue;

        const modulePerm = permissions.find((p) => p.module_name === moduleName);
        const actionList = Array.isArray(actions) ? actions : [actions];
        const appAccess = await findUserAppAccess(user.id);
        const moduleAppType = moduleRow.app_type;

        if (
          moduleAppType &&
          moduleAppType !== "core" &&
          Object.prototype.hasOwnProperty.call(appAccess, moduleAppType) &&
          appAccess[moduleAppType] !== true
        ) {
          continue;
        }

        if (modulePerm && modulePerm.module_is_active !== false) {
          const isAllowed = actionList.some((action) => modulePerm[`can_${action}`]);
          if (isAllowed) {
            if (!mergeMatches) {
              req.permission = modulePerm;
              return next();
            }
            matched.push(modulePerm);
            continue;
          }
        }

        // Fallback: App Level Access for alternatives


        if (appAccess[moduleAppType] && APP_META[moduleAppType]?.permissions === false) {
          if (actionList.length === 1 && actionList[0] === "view") {
            req.permission = { can_view: true, can_view_days: 0 };
            return next();
          }
        }

        if (moduleAppType === "core" && (actionList.length === 1 && actionList[0] === "view")) {
          const hasAnyAppAccess = Object.values(appAccess).some(val => !!val);
          if (hasAnyAppAccess) {
            req.permission = { can_view: true, can_view_days: 0 };
            return next();
          }
        }
      }

      if (mergeMatches && matched.length) {
        req.permission = orPermissionRows(matched);
        return next();
      }

      return res.status(403).json({
        success: false,
        message: NO_ACCESS_MESSAGE,
      });
    } catch (err) {
      console.error("accessControlAny error:", err);
      res.status(500).json({ success: false, message: "Internal server error" });
    }
  };
};

/** Read permission_module and permission_action from the request body and enforce page permission. */
export const dynamicAccessControl = () => {
  return (req, res, next) => {
    const moduleName = req.body?.permission_module;
    const action = req.body?.permission_action;

    if (!moduleName || !action) {
      return res.status(400).json({
        success: false,
        message: "permission_module and permission_action required in request body",
      });
    }

    const user = req.user;
    if (user && String(user.type || user.role || "").toLowerCase().trim() === "super_admin") {
      return next();
    }

    accessControl(moduleName, action)(req, res, next);
  };
};

export const superAdminOnly = (req, res, next) => {
  const user = req.user;
  if (!user) {
    return res.status(401).json({ success: false, message: "Unauthorized user not found" });
  }
  const userType = String(user.type || user.role || "").toLowerCase().trim();
  if (userType !== "super_admin" && userType !== "super admin") {
    return res.status(403).json({ success: false, message: "Only super admin can perform this action" });
  }
  next();
};
