import dbQuery from "../../../../config/db/db.js";
import { getBoxNoUidPrefixFromFinancialYear } from "../../lib/utils/date/indianFinancialYear.js";
import { getCachedAppConfig, setCachedAppConfig, invalidateAppConfigCache } from "../../lib/utils/config/appConfigCache.js";
import { CORE_APP_CONFIG_KEYS, DEFAULT_DAY_START, normalizeDayStartHm } from "../app.config.js";
import { IMS_APP_CONFIG_KEYS, IMS_LIST_VIEW_SPAN } from "../../../ims/lib/config/app.config.js";
import { RMSTORE_APP_CONFIG_KEYS } from "../../../rmstore/lib/config/app.config.js";
import { HRMS_APP_CONFIG_KEYS, HRMS_OVERTIME_BUFFER } from "../../../hrms/lib/config/app.config.js";
import { PRODUCTION_APP_CONFIG_KEYS } from "../../../production/lib/config/app.config.js";

/*
  Post-deploy settings (`ims_app_config` table). Read at runtime from DB.
  Server infrastructure stays in `config/config.js` + `.env` only.
  First-time defaults: per-app `app.config.js` seeds (merged in IMS seed).
*/

/** Stable keys for `ims_app_config.config_key` (values as text). */
export const APP_CONFIG_KEYS = {
  ...CORE_APP_CONFIG_KEYS,
  ...IMS_APP_CONFIG_KEYS,
  ...RMSTORE_APP_CONFIG_KEYS,
  ...HRMS_APP_CONFIG_KEYS,
  ...PRODUCTION_APP_CONFIG_KEYS,
};

const COMPANY_INFO_DEFAULTS = Object.freeze({
  name: "H.P. FASTENERS PVT. LTD.",
  address: "PLOT NO. 314, SECTOR-24, FARIDABAD (HR)-121005",
  phone: "",
  email: "info@jflindia.com",
  gstin: "",
  state: "Haryana",
  pincode: "121005",
});

/** Sticker header company block — reads `ims_app_config` with hardcoded fallbacks. */
export async function getStickerCompanyInfo() {
  try {
    const cfg = await getAppConfigValues([
      APP_CONFIG_KEYS.COMPANY_NAME,
      APP_CONFIG_KEYS.COMPANY_ADDRESS,
      APP_CONFIG_KEYS.COMPANY_PHONE,
      APP_CONFIG_KEYS.COMPANY_EMAIL,
      APP_CONFIG_KEYS.COMPANY_GSTIN,
      // APP_CONFIG_KEYS.COMPANY_STATE,
      APP_CONFIG_KEYS.COMPANY_PINCODE,
    ]);
    const name = cfg[APP_CONFIG_KEYS.COMPANY_NAME];
    const address = cfg[APP_CONFIG_KEYS.COMPANY_ADDRESS];
    const phone = cfg[APP_CONFIG_KEYS.COMPANY_PHONE];
    const email = cfg[APP_CONFIG_KEYS.COMPANY_EMAIL];
    const gstin = cfg[APP_CONFIG_KEYS.COMPANY_GSTIN];
    const pincode = cfg[APP_CONFIG_KEYS.COMPANY_PINCODE];
    const addrBase = String(address ?? "").trim() || COMPANY_INFO_DEFAULTS.address;
    const pin = String(pincode ?? "").trim();
    return {
      name: String(name ?? "").trim() || COMPANY_INFO_DEFAULTS.name,
      address: addrBase,
      // address: addressLine,
      phone: String(phone ?? "").trim(),
      email: String(email ?? "").trim() || COMPANY_INFO_DEFAULTS.email,
      gstin: String(gstin ?? "").trim(),
      pincode: pin,
    };
  } catch {
    return { ...COMPANY_INFO_DEFAULTS };
  }
}

const LIST_VIEW_SPAN_MIN = IMS_LIST_VIEW_SPAN.MIN;
const LIST_VIEW_SPAN_MAX = IMS_LIST_VIEW_SPAN.MAX;
const LIST_VIEW_SPAN_FALLBACK = IMS_LIST_VIEW_SPAN.FALLBACK;

export async function getAppConfigValue(config_key) {
  const key = String(config_key);
  const hit = getCachedAppConfig(key);
  if (hit !== undefined) return hit;

  const [row] = await dbQuery(
    `SELECT config_value FROM ims_app_config WHERE config_key = $1 LIMIT 1`,
    [key]
  );
  const value = row?.config_value ?? null;
  setCachedAppConfig(key, value);
  return value;
}

/** One round-trip for multiple keys (uses per-key cache). */
export async function getAppConfigValues(config_keys = []) {
  const keys = [...new Set((config_keys || []).map((k) => String(k)).filter(Boolean))];
  const out = {};
  const missing = [];

  for (const key of keys) {
    const hit = getCachedAppConfig(key);
    if (hit !== undefined) out[key] = hit;
    else missing.push(key);
  }

  if (missing.length > 0) {
    const rows = await dbQuery(
      `SELECT config_key, config_value FROM ims_app_config WHERE config_key = ANY($1::text[])`,
      [missing]
    );
    const byKey = Object.fromEntries(rows.map((r) => [r.config_key, r.config_value ?? null]));
    for (const key of missing) {
      const value = byKey[key] ?? null;
      setCachedAppConfig(key, value);
      out[key] = value;
    }
  }

  return out;
}

/** Prefix for new sticker `box_no_uid` values — from current Indian FY (e.g. FY 2026-2027 → `26`). */
export async function getBoxNoUidPrefix() {
  return getBoxNoUidPrefixFromFinancialYear();
}

export async function getHrmsOvertimeBufferMinutes() {
  try {
    const raw = await getAppConfigValue(APP_CONFIG_KEYS.OVERTIME_BUFFER_MINUTES);
    if (raw != null && String(raw).trim() !== "") {
      const n = parseInt(String(raw).trim(), 10);
      if (Number.isFinite(n)) {
        return Math.max(HRMS_OVERTIME_BUFFER.MIN, Math.min(HRMS_OVERTIME_BUFFER.MAX, n));
      }
    }
  } catch {
    /* table missing */
  }
  return HRMS_OVERTIME_BUFFER.DEFAULT;
}

export async function getDefaultListViewSpanDays() {
  try {
    const raw = await getAppConfigValue(APP_CONFIG_KEYS.DEFAULT_LIST_VIEW_SPAN_DAYS);
    if (raw != null && String(raw).trim() !== "") {
      const n = parseInt(String(raw).trim(), 10);
      if (Number.isFinite(n)) {
        return Math.max(LIST_VIEW_SPAN_MIN, Math.min(LIST_VIEW_SPAN_MAX, n));
      }
    }
  } catch {
    /* table missing */
  }
  return LIST_VIEW_SPAN_FALLBACK;
}

/** Company day start HH:mm — whatever was saved (7 / 8 / 8:30 / …). Times before = night. */
export async function getCompanyDayStart() {
  try {
    const normalized = normalizeDayStartHm(await getAppConfigValue(APP_CONFIG_KEYS.DAY_START));
    if (normalized) return normalized;
  } catch {
    /* table missing */
  }
  return DEFAULT_DAY_START;
}

/**
 * Allowed over-qty % for packing/sticker create.
 * Base = approved shortage total (Packing Entry). Example: base 2000, 10% → allowed 2200.
 */
export async function getShortageQtyPercentage() {
  try {
    const raw = await getAppConfigValue(APP_CONFIG_KEYS.SHORTAGE_QTY_PERCENTAGE);
    if (raw != null && String(raw).trim() !== "") {
      const n = Number(String(raw).trim());
      if (Number.isFinite(n)) return Math.max(0, Math.min(100, n));
    }
  } catch {
    /* table missing */
  }
  return 0;
}

/** Maintain JC — tooling must be Yes before save. Default false. */
export async function getProductionMaintainJobcardToolingRequired() {
  try {
    const raw = await getAppConfigValue(PRODUCTION_APP_CONFIG_KEYS.MAINTAIN_JOBCARD_TOOLING_REQUIRED);
    return String(raw ?? "").trim().toLowerCase() === "true";
  } catch {
    return false;
  }
}

/** Maintain JC — Finish Process required with Prime. Default true. */
export async function getProductionMaintainJobcardFinishValidation() {
  try {
    const raw = await getAppConfigValue(PRODUCTION_APP_CONFIG_KEYS.MAINTAIN_JOBCARD_FINISH_VALIDATION);
    if (raw == null || String(raw).trim() === "") return true;
    return String(raw).trim().toLowerCase() === "true";
  } catch {
    return true;
  }
}

/** JC Complete ↔ PE qty gate. Default false until Production Entry is ready. */
export async function getProductionCompleteQtyGateEnabled() {
  try {
    const raw = await getAppConfigValue(PRODUCTION_APP_CONFIG_KEYS.COMPLETE_QTY_GATE_ENABLED);
    return String(raw ?? "").trim().toLowerCase() === "true";
  } catch {
    return false;
  }
}

/** PE lock Total Production when I4 fills. Default false. */
export async function getProductionPeLockI4Qty() {
  try {
    return String((await getAppConfigValue(PRODUCTION_APP_CONFIG_KEYS.PE_LOCK_I4_QTY)) ?? "").toLowerCase() === "true";
  } catch {
    return false;
  }
}

export async function getProductionEnableDropdownSelect() {
  try {
    return (
      String((await getAppConfigValue(PRODUCTION_APP_CONFIG_KEYS.ENABLE_DROPDOWN_SELECT)) ?? "").toLowerCase() ===
      "true"
    );
  } catch {
    return false;
  }
}

/** JC Complete — ±% of plan qty when prod_entry exists (only if gate enabled). Default 1. */
export async function getProductionCompleteQtyTolerancePct() {
  try {
    const raw = await getAppConfigValue(PRODUCTION_APP_CONFIG_KEYS.COMPLETE_QTY_TOLERANCE_PCT);
    if (raw != null && String(raw).trim() !== "") {
      const n = Number(String(raw).trim());
      if (Number.isFinite(n)) return Math.max(0, Math.min(100, n));
    }
  } catch {
    /* table missing */
  }
  return 1;
}

export async function getForwardingShortageQtyPercentage() {
  try {
    const raw = await getAppConfigValue(APP_CONFIG_KEYS.FORWARDING_SHORTAGE_QTY_PERCENTAGE);
    if (raw != null && String(raw).trim() !== "") {
      const n = Number(String(raw).trim());
      if (Number.isFinite(n)) return Math.max(0, Math.min(100, n));
    }
  } catch {
    /* table missing */
  }
  return 0;
}

/** Upsert; `config_value` stored as text (e.g. "true", "false"). */
export async function getAllAppConfig() {
  const rows = await dbQuery(
    `SELECT config_key, config_value, updated_at, updated_by
     FROM ims_app_config
     ORDER BY config_key ASC`
  );
  return rows || [];
}

export async function setAppConfigValue(config_key, config_value, { updated_by } = {}) {
  const key = String(config_key);
  await dbQuery(
    `INSERT INTO ims_app_config (config_key, config_value, updated_at, updated_by)
     VALUES ($1, $2, NOW(), $3)
     ON CONFLICT (config_key) DO UPDATE SET
       config_value = EXCLUDED.config_value,
       updated_at   = NOW(),
       updated_by   = EXCLUDED.updated_by`,
    [key, String(config_value ?? ""), updated_by ?? null]
  );
  invalidateAppConfigCache(key);
}

/** Whether inward location–box rules are enforced (IMS app config + env fallback). */
export async function isInwardLocationValidationEnabled() {
  try {
    const raw = await getAppConfigValue(APP_CONFIG_KEYS.INWARD_LOCATION_VALIDATION);
    if (raw != null && String(raw).trim() !== "") {
      return String(raw).trim().toLowerCase() === "true";
    }
  } catch {
    /* e.g. `ims_app_config` not created yet */
  }
  const envRaw = process.env.INWARD_LOCATION_VALIDATION;
  if (envRaw != null && String(envRaw).trim() !== "") {
    return String(envRaw).toLowerCase() === "true";
  }
  return false;
}

/**
 * Whether location capacity is enforced (boxes / coils ≤ total_capacity).
 * Shared key for IMS + RM Store. Env: LOCATION_CAPACITY_VALIDATION.
 */
export async function isLocationCapacityValidationEnabled() {
  try {
    const raw = await getAppConfigValue(APP_CONFIG_KEYS.LOCATION_CAPACITY_VALIDATION);
    if (raw != null && String(raw).trim() !== "") {
      return String(raw).trim().toLowerCase() === "true";
    }
  } catch {
    /* table missing */
  }
  const envRaw = process.env.LOCATION_CAPACITY_VALIDATION;
  if (envRaw != null && String(envRaw).trim() !== "") {
    return String(envRaw).toLowerCase() === "true";
  }
  return false;
}

/** When true, MRN sticker modal allows editing total / per-coil qty (default true). */
export async function getMrnCoilQtyEditable() {
  try {
    const raw = await getAppConfigValue(APP_CONFIG_KEYS.MRN_COIL_QTY_EDITABLE);
    if (raw == null || String(raw).trim() === "") return true;
    return String(raw).trim().toLowerCase() === "true";
  } catch {
    return true;
  }
}

/** When true, system auto-splits coil qtys; when false, user enters manually (default true). */
export async function getMrnCoilQtyAutoCalc() {
  try {
    const raw = await getAppConfigValue(APP_CONFIG_KEYS.MRN_COIL_QTY_AUTO_CALC);
    if (raw == null || String(raw).trim() === "") return true;
    return String(raw).trim().toLowerCase() === "true";
  } catch {
    return true;
  }
}

/** MRN sticker mode: `coil` (per coil) or `batch` (one QC sticker for the batch). Default `batch`. */
export async function getMrnStickerMode() {
  try {
    const raw = await getAppConfigValue(APP_CONFIG_KEYS.MRN_STICKER_MODE);
    const mode = String(raw || "").trim().toLowerCase();
    if (mode === "coil") return "coil";
    return "batch";
  } catch {
    return "batch";
  }
}

/** When true, QC Check Pending requires sticker scan before Spec form (default true). */
export async function getQcCheckRequireStickerScan() {
  try {
    const raw = await getAppConfigValue(APP_CONFIG_KEYS.QC_CHECK_REQUIRE_STICKER_SCAN);
    if (raw == null || String(raw).trim() === "") return true;
    return String(raw).trim().toLowerCase() === "true";
  } catch {
    return true;
  }
}
