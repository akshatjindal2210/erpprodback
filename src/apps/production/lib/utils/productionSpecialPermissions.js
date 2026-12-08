function parseSpecialPermissions(raw) {
  if (!raw) return {};
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw);
    } catch {
      return {};
    }
  }
  return raw;
}

export function isProductionSuperAdminUser(user) {
  return String(user?.type || user?.role || "").toLowerCase().trim() === "super_admin";
}

export function parseProductionSpecialPermissions(user) {
  return parseSpecialPermissions(user?.special_permissions)?.production || {};
}

export function hasJcCreateDuplicatePermission(user) {
  if (isProductionSuperAdminUser(user)) return true;
  const perms = parseProductionSpecialPermissions(user);
  return Boolean(perms?.jc_create_duplicate || perms?.jc_force_new);
}

export function hasJcForceNewPermission(user) {
  if (isProductionSuperAdminUser(user)) return true;
  const perms = parseProductionSpecialPermissions(user);
  return Boolean(perms?.jc_create_duplicate || perms?.jc_force_new);
}

/** Special: calendar manpower today (+ running shift). Super admin always. */
export function hasCalendarMpTodayPermission(user) {
  if (isProductionSuperAdminUser(user)) return true;
  const perms = parseProductionSpecialPermissions(user);
  return Boolean(perms?.calendar_mp_today);
}

/**
 * Special: last completed JC on Production Entry (green).
 *   · super_admin
 *   · pe_completed_jc
 * Normal Add = running JC only. Special = running + last completed.
 */
export function hasPeCompletedJcPermission(user) {
  if (isProductionSuperAdminUser(user)) return true;
  const perms = parseProductionSpecialPermissions(user);
  return Boolean(perms?.pe_completed_jc);
}

/**
 * Calendar MP mutate by date:
 *   · super_admin → past + today + future
 *   · calendar_mp_today → today + future
 *   · others → future only
 */
export function canMutateCalendarMpDate(user, dateYmd, todayYmd) {
  if (isProductionSuperAdminUser(user)) return true;
  const day = String(dateYmd || "").slice(0, 10);
  const today = String(todayYmd || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !/^\d{4}-\d{2}-\d{2}$/.test(today)) return false;
  if (day > today) return true;
  if (day === today) return hasCalendarMpTodayPermission(user);
  return false;
}
