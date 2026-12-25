/**
 * Central registry for PostgreSQL table names.
 *
 * Naming:
 *   mst_*     — master / shared tables (core, settings, admin, global inbox); used by every app for FK refs
 *   ims_*     — IMS app tables only
 *   task_*    — Task app tables only
 *   rmstore_* — RM Store app tables only
 *   hrms_*    — HRMS app tables only
 *   pur_*     — Purchase app tables only
 *   prod_*      — Production app tables only
 *   eng_*       — Engineering app tables only
 *
 * Imports:
 *   Core / settings  → MST_TABLES
 *   IMS              → MST_TABLES + IMS_TABLES
 *   Task             → MST_TABLES + TASK_TABLES
 *   RM Store         → MST_TABLES + RMSTORE_TABLES
 */

/** Prefix per layer (add new apps here, e.g. hr: "hr_"). */
export const TABLE_PREFIX = {
  master: "mst_",
  ims: "ims_",
  task: "task_",
  rmstore: "rmstore_",
  hrms: "hrms_",
  purchase: "pur_",
  production: "prod_",
  engineering: "eng_",
};

export const DB_TABLES = {
  /** Shared master tables — users, modules, permissions, org structure. */
  master: [
    "mst_users",
    "mst_modules",
    "mst_user_permissions",
    "mst_user_app_access",
    "mst_training_videos",
    "mst_module_sops",
    "mst_departments",
    "mst_designations",
    "mst_attributes",
    "mst_activity_logs",
    "mst_inbox",
    "mst_push_subscriptions",
    "mst_push_delivery_log",
    "mst_notification_templates",
    "mst_notification_logs",
    "mst_dashboard_configs",
    "mst_shifts",
    // "mst_user_app_preferences",
  ],

  /** IMS application tables. */
  ims: [
    "ims_category",
    "ims_sticker_type",
    "ims_app_config",
    "ims_location_master",
    "ims_tray_batch",
    "ims_tray_master",
    "ims_tray_manage",
    "ims_packing_standard",
    "ims_inventory_inwards",
    "ims_forwarding_note_master",
    "ims_forwarding_note_item_wise",
    "ims_out_entry",
    "ims_out_entry_scanned_box",
    "ims_gate_entry",
    "ims_stock_adjustment",
    "ims_box_table",
    "ims_box_download_log",
    "ims_box_override_request",
    "ims_dailyprod",
    "ims_schedule_plan",
    "ims_schedule_plan_transaction",
    "ims_transaction_box",
    "ims_audit_master",
    "ims_audit_locations",
    "ims_audit_scans",
    "ims_qc_hold_material",
    "ims_shortage",
  ],

  /** Task application tables. */
  task: [
    "task_categories",
    "task_holiday",
    "task_tasks",
    "task_recurring_tasks",
    "task_recurring_task_assignments",
    "task_recurring_task_chat",
    "task_assignments",
    "task_chat",
    "task_self_notes",
    "task_app_config",
    "task_cl_tasks_master",
    "task_cl_tasks",
    "task_red_tickets",
    "task_mis_score_ledger",
    "task_report_reviews",
  ],

  /** RM Store application tables. */
  rmstore: [
    "rmstore_master_production",
    "rmstore_spec_master",
    "rmstore_spec_detail",
    "rmstore_mrn",
    "rmstore_coil_table",
    "rmstore_inventory_inwards",
    "rmstore_qc_check",
    "rmstore_rejection",
    "rmstore_issue_request",
    "rmstore_issue_request_job_card",
    "rmstore_in_process_request",
    "rmstore_in_process_shop_floor",
    "rmstore_out_entry",
    "rmstore_out_entry_scanned_coil",
    "rmstore_stock_adjustment",
    "rmstore_coil_transaction",
  ],

  /** HRMS application tables. */
  hrms: [
    "hrms_attendance_log",
    "hrms_attendance",
    "hrms_gate_pass",
    "hrms_leave",
    "hrms_loan",
    "hrms_deduction",
    "hrms_job",
    "hrms_job_application",
    "hrms_job_interview",
    "hrms_job_comment",
  ],

  /** Purchase application tables. */
  purchase: [
    "pur_bop_shortage",
  ],
  /** Production application tables. */
  production: [
    "prod_jc",
    "mjcnew",
    "prod_plan",
    "prod_plan_mp",
    "prod_plan_log",
    "prod_plan_mp_log",
    "prod_entry",
    "prod_bin_transaction",
    "prod_bin_transaction_log",
  ],

  /** Engineering application tables. */
  engineering: [
    "eng_process_master",
    "eng_machine_master",
    "eng_item_process",
  ],
};

/** Map table stem to full name, e.g. USERS → "mst_users". */
function toKeyMap(names, stripPrefix = "") {
  const out = {};
  for (const full of names) {
    let stem = full;
    if (stripPrefix && stem.startsWith(stripPrefix)) stem = stem.slice(stripPrefix.length);
    out[stem.toUpperCase()] = full;
  }
  return out;
}

export const MST_TABLES = toKeyMap(DB_TABLES.master, TABLE_PREFIX.master);
export const IMS_TABLES = toKeyMap(DB_TABLES.ims, TABLE_PREFIX.ims);
export const TASK_TABLES = toKeyMap(DB_TABLES.task, TABLE_PREFIX.task);
export const RMSTORE_TABLES = toKeyMap(DB_TABLES.rmstore, TABLE_PREFIX.rmstore);
export const HRMS_TABLES = toKeyMap(DB_TABLES.hrms, TABLE_PREFIX.hrms);
export const PURCHASE_TABLES = toKeyMap(DB_TABLES.purchase, TABLE_PREFIX.purchase);
export const PRODUCTION_TABLES = toKeyMap(DB_TABLES.production, TABLE_PREFIX.production);
export const ENGINEERING_TABLES = toKeyMap(DB_TABLES.engineering, TABLE_PREFIX.engineering);

export default DB_TABLES;
