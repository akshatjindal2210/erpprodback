import { accessControl } from "../../../../core/lib/middleware/accessControl.js";

const VIEW = "view";
const FORM_ACTIONS = ["add", "edit", "authorize"];
const isForm = (act) => FORM_ACTIONS.includes(act);

const locPicker = [
  "lm.location_id",
  "lm.location_id AS id",
  "lm.rack_no",
  "lm.shelf_no AS row_no",
  "COALESCE(lm.location_no, CONCAT(lm.rack_no, UPPER(COALESCE(lm.shelf_no, '')))) AS location_no",
  "lm.type",
  "lm.total_capacity",
  "(COALESCE((SELECT COUNT(*)::int FROM ims_box_table b WHERE b.location_id = lm.location_id AND b.is_deleted = false AND (b.out_uid IS NULL OR NULLIF(TRIM(b.out_uid::text), '') IS NULL) AND (b.sa_entry_type IS DISTINCT FROM 'stock_out')), 0) + COALESCE((SELECT COUNT(*)::int FROM rmstore_coil_table rc WHERE rc.location_id = lm.location_id AND COALESCE(rc.status, 'active') IN ('active', 'rejected')), 0)) AS occupied_capacity",
  "GREATEST(COALESCE(lm.total_capacity, 0) - (COALESCE((SELECT COUNT(*)::int FROM ims_box_table b WHERE b.location_id = lm.location_id AND b.is_deleted = false AND (b.out_uid IS NULL OR NULLIF(TRIM(b.out_uid::text), '') IS NULL) AND (b.sa_entry_type IS DISTINCT FROM 'stock_out')), 0) + COALESCE((SELECT COUNT(*)::int FROM rmstore_coil_table rc WHERE rc.location_id = lm.location_id AND COALESCE(rc.status, 'active') IN ('active', 'rejected')), 0)), 0) AS available_capacity",
  "(SELECT COUNT(*)::int FROM rmstore_coil_table rc WHERE rc.location_id = lm.location_id AND COALESCE(rc.status, 'active') IN ('active', 'rejected')) AS location_coil_count",
];
const locModal = [
  ...locPicker,
  "lm.location_description",
  "COALESCE(lm.item_dcodes, '{}') AS item_dcodes",
  "(COALESCE(lm.item_dcodes, '{}'))[1] AS item_dcode",
  "NULL::text AS item_code",
  "NULL::text AS item_desc",
];

function fieldsForLocations(mod, act) {
  if (mod == null || act == null) return null;
  if (mod === "rm_store_location_master" && act === VIEW) return [...locPicker];
  if (mod === "rm_store_location_master" && isForm(act)) return [...locModal];
  // Store-In + Coil Finder need location nos
  if ((mod === "rm_inventory_inwards" || mod === "rm_coils" || mod === "rm_inventory_audit") && (act === VIEW || isForm(act))) {
    return [...locPicker];
  }
  return null;
}

/** ERP dropdown helpers — [] means allowed (no SQL field list). */
function allowErpHelper(mod, act) {
  if (mod == null || act == null) return null;
  if (
    (mod === "rm_production_master" ||
      mod === "eng_prime_item_master" ||
      mod === "eng_finish_process_master" ||
      mod === "rm_spec_master" ||
      mod === "rm_store_location_master" ||
      mod === "production_location_master" ||
      mod === "rm_issue_request" ||
      mod === "rm_in_process_request" ||
      mod === "rm_stock_adjustment" ||
      mod === "production_job_card") &&
    (act === VIEW || isForm(act))
  ) {
    return [];
  }
  return null;
}

/** RM product dropdown — own page or any RM page that already uses ERP item helpers. */
function allowRmProductHelper(mod, act) {
  if (mod === "rm_product_master" && act === VIEW) return [];
  return allowErpHelper(mod, act);
}

/** Modules that may read coil rows / journey via helper (Coil Finder, scan flows). */
const COIL_HELPER_CALLER_MODULES = [
  "rm_coils",
  "rm_inventory_inwards",
  "rm_issue_request",
  "rm_in_process_request",
  "rm_stock_adjustment",
  "rm_qc_check",
  "rm_out_entry",
  "rm_mrn_portal",
  "rm_store_location_master",
  "rm_rejection",
  "rm_coil_transaction_logs",
  "rm_coil_download_logs",
  "rm_inventory_report",
  "rm_inventory_audit",
  "boxes", // IMS Box Finder → JC heat / vendor + Print QC
];

function coilHelperCallerAllowed(mod, act) {
  return COIL_HELPER_CALLER_MODULES.includes(mod) && (act === VIEW || isForm(act));
}

/** Coil table helper — verify coils from pages that lack rm_coils module access. */
function fieldsForCoils(mod, act) {
  if (mod == null || act == null) return null;
  if (coilHelperCallerAllowed(mod, act)) return [];
  return null;
}

function fieldsForQcCheck(mod, act) {
  if (mod == null || act == null) return null;
  if ((mod === "rm_rejection" || mod === "rm_coils") && (act === VIEW || isForm(act))) {
    return [];
  }
  return null;
}

function fieldsForIssueRequest(mod, act) {
  if (mod == null || act == null) return null;
  if ((mod === "rm_rejection" || mod === "rm_in_process_request") && (act === VIEW || isForm(act))) {
    return [];
  }
  return null;
}

function fieldsForMrn(mod, act) {
  if (mod == null || act == null) return null;
  const allowed = ["rm_in_process_request", "rm_stock_adjustment"];
  if (allowed.includes(mod) && (act === VIEW || isForm(act))) return [];
  return null;
}

function fieldsForRmRejection(mod, act) {
  if (mod == null || act == null) return null;
  const allowed = ["rm_out_entry"];
  if (allowed.includes(mod) && (act === VIEW || isForm(act))) return [];
  return null;
}

function fieldsForinProcessRequest(mod, act) {
  if (mod == null || act == null) return null;
  const allowed = ["rm_rejection", "rm_coils", "rm_qc_check", "rm_in_process_request", "rm_inventory_inwards"];
  if (allowed.includes(mod) && (act === VIEW || isForm(act) || act === "add")) {
    return [];
  }
  return null;
}

/** Spec lookup / header suggest — IMS-style GET: caller page view only. */
function fieldsForSpec(mod, act) {
  if (mod == null || act == null) return null;
  const allowed = ["rm_spec_master", "rm_mrn_portal", "rm_stock_adjustment", "eng_prime_item_master"];
  if (allowed.includes(mod) && (act === VIEW || isForm(act))) return [];
  return null;
}

const BY_HELPER = {
  locations: fieldsForLocations,
  productionItems: allowErpHelper,
  rmItems: allowErpHelper,
  rmProducts: allowRmProductHelper,
  prdRunJc: allowErpHelper,
  coils: fieldsForCoils,
  qcCheck: fieldsForQcCheck,
  issueRequest: fieldsForIssueRequest,
  inProcessRequest: fieldsForinProcessRequest,
  spec: fieldsForSpec,
  mrn: fieldsForMrn,
  rmRejection: fieldsForRmRejection,
};

function resolveHelperFields(helper, { permission_module, permission_action } = {}) {
  const fn = BY_HELPER[helper];
  if (!fn) return null;
  return fn(permission_module, permission_action);
}

/** Route middleware — helperAccess("locations" | "productionItems" | "rmItems" | "coils") */
export function helperAccess(helper) {
  return (req, res, next) => {
    const page = req.body?.permission_module;
    const action = req.body?.permission_action;

    if (!page || !action) {
      return res.status(400).json({
        success: false,
        message: "permission_module and permission_action required in request body",
      });
    }

    if (resolveHelperFields(helper, { permission_module: page, permission_action: action }) == null) {
      return res.status(403).json({
        success: false,
        message: "This helper is not allowed from this page",
      });
    }

    const userType = String(req.user?.type || req.user?.role || "").toLowerCase().trim();
    if (userType === "super_admin") return next();

    return accessControl(page, action)(req, res, next);
  };
}

export function resolveViewsFields(helper, { permission_module, permission_action } = {}) {
  return resolveHelperFields(helper, { permission_module, permission_action });
}
