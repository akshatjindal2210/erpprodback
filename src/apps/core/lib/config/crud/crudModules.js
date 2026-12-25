export const CRUD_MODULES = {
  users: {
    idField: "id",
    listFields: ["id", "name", "username", "usercode", "email", "phone", "type", "status", "auth_source", "department_id", "designation_id", "created_at"],
    filterFields: ["id", "name", "username", "usercode", "email", "phone", "type", "status", "auth_source", "department_id", "designation_id", "from_date", "to_date"],
    searchFields: ["name", "username", "email", "usercode"]
  },
  user_permissions: {
    idField: "id",
    listFields: ["up.id", "up.user_id", "up.module_id", "up.can_view", "up.can_view_days", "up.can_add", "up.can_edit", "up.can_edit_days", "up.can_delete", "up.can_authorize", "m.name AS module_name", "m.label AS module_label"],
    filterFields: ["id", "user_id", "module_id", "can_view", "can_add", "can_edit", "can_delete", "can_authorize", "from_date", "to_date"]
  },
  modules: {
    idField: "id",
    listFields: ["id", "name", "label", "app_type", "sort_order", "is_active", "created_at", "updated_at", "updated_by", "updated_by_name"],
    filterFields: ["id", "name", "label", "app_type", "is_active", "from_date", "to_date"],
    searchFields: ["name", "label"]
  },
  training_videos: {
    idField: "id",
    listFields: ["id", "module_id", "title", "description", "video_url", "permission_type", "is_active", "created_at"],
    filterFields: ["id", "module_id", "permission_type", "is_active", "approved", "from_date", "to_date"]
  },
  location_master: {
    idField: "location_id",
    // list SQL lives in locationMaster.model DEFAULT_FIELDS
    listFields: [],
    filterFields: ["location_id", "rack_no", "shelf_no", "location_no", "type", "approved", "from_date", "to_date"],
    searchFields: ["rack_no", "shelf_no", "location_no", "type", "acc_name", "item_code"],
  },
  tray_master: {
    idField: "id",
    // list SQL lives in trayMaster.model DEFAULT_FIELDS
    listFields: [],
    filterFields: ["id", "code", "type", "batch_id", "status", "approved", "from_date", "to_date"],
    searchFields: ["code", "type", "batch_id", "serial_number"],
  },
  production_bin_master: {
    idField: "id",
    listFields: [],
    filterFields: ["id", "code", "type", "category", "b_type", "class", "kind", "variant", "subtype", "material", "material_type", "batch_id", "status", "approved", "from_date", "to_date"],
    searchFields: ["code", "type", "batch_id", "serial_number"],
  },
  rm_store_location_master: {
    idField: "location_id",
    // list SQL lives in storeLocationMaster.model DEFAULT_FIELDS
    listFields: [],
    filterFields: ["location_id", "rack_no", "row_no", "location_no", "type", "approved", "from_date", "to_date"],
    searchFields: ["rack_no", "row_no", "location_no", "type", "location_description", "item_code", "item_desc"],
  },
  production_location_master: {
    idField: "location_id",
    listFields: [],
    filterFields: ["location_id", "rack_no", "row_no", "location_no", "type", "approved", "from_date", "to_date"],
    searchFields: ["rack_no", "row_no", "location_no", "type", "location_description", "item_code", "item_desc", "process_tag", "process_name"],
  },
  rm_production_master: {
    idField: "production_id",
    listFields: [
      "pm.production_id", "pm.item_dcode", "pm.item_code", "pm.item_desc",
      "pm.rm_items",
      "pm.approved", "pm.approved_by", "pm.approved_at",
      "pm.created_at", "pm.updated_at", "pm.deleted_at",
      "pm.created_by AS created_by_name", "pm.updated_by AS updated_by_name",
      "pm.deleted_by AS deleted_by_name", "pm.approved_by AS approved_by_name",
    ],
    filterFields: ["production_id", "item_dcode", "approved", "from_date", "to_date"],
    searchFields: ["item_code", "item_desc"]
  },
  rm_spec_master: {
    idField: "item_dcode",
    listFields: [
      "sm.item_dcode", "sm.item_code", "sm.item_desc",
      "sm.approved", "sm.approved_by", "sm.approved_at",
      "sm.created_at", "sm.updated_at", "sm.deleted_at",
      "sm.created_by AS created_by_name", "sm.updated_by AS updated_by_name",
      "sm.deleted_by AS deleted_by_name", "sm.approved_by AS approved_by_name",
    ],
    filterFields: ["item_dcode", "spec_type", "approved", "approval_status", "from_date", "to_date"],
    searchFields: ["item_code", "item_desc", "spec_name", "type", "remarks"]
  },
  packing_standard: {
    idField: "standard_id",
    listFields: [ 
      "ps.standard_id", "ps.item_dcode", "ps.qty", "ps.unit", "ps.type", "ps.sticker_type", "ps.acc_code",
      "ps.approved", "ps.approved_by", "ps.approved_at",
      "ps.created_by", "ps.created_at",
      "ps.updated_by", "ps.updated_at",
      "ps.deleted_by", "ps.deleted_at",
      "ps.created_by AS created_by_name", "ps.updated_by AS updated_by_name", "ps.deleted_by AS deleted_by_name", "ps.approved_by AS approved_by_name",
      "ps.item_dcode::text AS item_code", "NULL::text AS item_desc", "ps.acc_code::text AS acc_name", "cat.name AS category_name", "st.name AS sticker_type_name"
    ],
    filterFields: ["standard_id", "item_dcode", "type", "sticker_type", "acc_code", "approved", "from_date", "to_date"],
    searchFields: ["item_code", "item_desc", "acc_name", "category_name", "sticker_type_name"]
  },
  inventory_inwards: {
    idField: "in_uid",
    listFields: [
      "i.in_uid", "i.packing_number", "i.item_codes", "i.qtys", "i.total_qty", "i.remarks", 
      "i.approved", "i.approved_by", "i.approved_at",
      "i.created_by", "i.created_at",
      "i.updated_by", "i.updated_at",
      "i.deleted_by", "i.deleted_at",
      "i.created_by AS created_by_name", "i.updated_by AS updated_by_name", "i.deleted_by AS deleted_by_name", "i.approved_by AS approved_by_name",
    ],
    filterFields: ["in_uid", "packing_number", "approved", "from_date", "to_date"],
    searchFields: ["i.packing_number", "i.remarks", "i.created_by"] 
  },
  forwarding_note_master: {
    idField: "fuid",
    listFields: [
      "f.fuid", "f.acc_code", "f.po_number", "f.schno", "f.remarks", "f.transporter_name", "f.vehicle_number", "f.cartage", "f.total_items", "f.timestamp",
      "f.approved", "f.approved_by", "f.approved_at",
      "f.out_entry_locked", "f.out_entry_locked_by", "f.out_entry_locked_at",
      "f.created_by", "f.created_at",
      "f.updated_by", "f.updated_at",
      "f.deleted_by", "f.deleted_at",
      "f.created_by AS created_by_name", "f.updated_by AS updated_by_name", "f.deleted_by AS deleted_by_name", "f.approved_by AS approved_by_name", "f.out_entry_locked_by AS out_entry_locked_by_name",
      "f.acc_code::text AS acc_name",
      "oe.out_uid AS out_entry_uid",
      "COALESCE(oe.scan_complete, false) AS out_entry_scan_complete",
      "COALESCE(oe.approved, false) AS out_entry_approved",
      "oe.boxes_scanned AS out_entry_boxes_scanned",
      "oe.boxes_required AS out_entry_boxes_required",
      "(oe.out_uid IS NOT NULL AND COALESCE(oe.scan_complete, false) = true) AS out_entry_complete",
    ],
    filterFields: ["fuid", "acc_code", "po_number", "approved", "out_entry_locked", "out_entry_available", "out_entry_complete", "out_entry_approved", "from_date", "to_date"],
    searchFields: ["f.po_number", "f.transporter_name", "f.vehicle_number", "f.acc_code", "f.created_by"]
  },
  forwarding_note_item_wise: {
    idField: "id",
    listFields: [
      "fi.id", "fi.fuid", "fi.item_dcode", "fi.qty", "fi.schno",
      "fi.bill_no AS line_bill_no", "fi.bill_dt AS line_bill_dt",
      "fi.item_dcode::text AS item_code", "fi.item_dcode AS itemdcode", "NULL::text AS item_desc",
      "fnm.out_entry_locked", "fnm.out_entry_locked_by", "fnm.out_entry_locked_at", "fnm.out_entry_locked_by AS out_entry_locked_by_name",
      "oe.out_uid AS out_entry_uid",
      "COALESCE(oe.scan_complete, false) AS out_entry_scan_complete",
      "(oe.out_uid IS NOT NULL AND COALESCE(oe.scan_complete, false) = true) AS out_entry_complete",
      "fnm.approved", "fnm.approved_by", "fnm.approved_at",
      "fnm.created_by", "fnm.created_at",
      "fnm.updated_by", "fnm.updated_at",
      "fnm.deleted_by", "fnm.deleted_at",
      "fnm.created_by AS created_by_name", "fnm.updated_by AS updated_by_name", "fnm.deleted_by AS deleted_by_name", "fnm.approved_by AS approved_by_name",
    ],
    filterFields: ["id", "fuid", "item_dcode", "approved", "out_entry_locked", "out_entry_complete", "out_entry_approved", "from_date", "to_date"],
    searchFields: ["fi.item_dcode", "fi.qty", "fi.bill_no"]
  },
  out_entry: {
    idField: "out_uid",
    listFields: [
      "o.out_uid", "o.fuid", "o.reason",
      "o.entry_type",
      "o.packing_numbers", "o.item_codes", "o.qtys", "o.total_qty",
      "o.remarks", 
      "o.approved", "o.approved_by", "o.approved_at",
      "o.scan_complete", "o.boxes_required", "o.boxes_scanned",
      "o.created_by", "o.created_at",
      "o.updated_by", "o.updated_at",
      "o.created_by AS created_by_name", 
      "o.updated_by AS updated_by_name", 
      "o.approved_by AS approved_by_name"
    ],
    filterFields: ["out_uid", "fuid", "entry_type", "approved", "scan_complete", "from_date", "to_date", "fromDate", "toDate"],
    searchFields: ["o.remarks", "o.created_by"]
  },
  rm_stock_adjustment: {
    idField: "adjustment_id",
    listFields: [
      "s.adjustment_id", "s.entry_type", "s.item_dcode", "s.item_code", "s.item_desc",
      "s.heat_no", "s.qty", "s.unit", "s.per_coil_qty", "s.coil_count_impact",
      "s.remarks", "s.doc_dt",
      "s.approved", "s.approved_by", "s.approved_at",
      "s.created_by", "s.created_at",
      "s.updated_by", "s.updated_at",
      "s.created_by AS created_by_name",
      "s.updated_by AS updated_by_name",
      "s.approved_by AS approved_by_name"
    ],
    filterFields: ["adjustment_id", "entry_type", "approved", "from_date", "to_date", "fromDate", "toDate"],
    searchFields: ["s.item_code", "s.item_desc", "s.heat_no", "s.remarks", "s.created_by"]
  },
  stock_adjustment: {
    idField: "adjustment_id",
    listFields: [
      "s.adjustment_id", "s.item_dcode", "s.item_dcode::text AS item_code", "s.qty", "s.unit", "s.remarks",
      "s.entry_type", "s.packing_number", "s.financial_year", "s.per_box_qty", "s.box_count_impact", "s.removed_box_ids",
      "s.doc_dt", "s.job_card_no",
      "s.approved", "s.approved_by", "s.approved_at",
      "s.created_by", "s.created_at",
      "s.updated_by", "s.updated_at",
      "s.created_by AS created_by_name",
      "s.updated_by AS updated_by_name",
      "s.approved_by AS approved_by_name"
    ],
    filterFields: ["adjustment_id", "item_dcode", "approved", "is_deleted", "from_date", "to_date", "fromDate", "toDate", "entry_type", "packing_number"],
    searchFields: ["s.remarks", "s.item_dcode", "s.packing_number", "s.financial_year", "s.created_by"]
  },
  box_transaction_logs: {
    idField: "id",
    listFields: ["tb.id", "tb.transaction_type", "tb.source_module", "tb.source_id", "tb.packing_number", "tb.user_id", "tb.user_name", "tb.details", "tb.created_at"],
    filterFields: ["id","transaction_type","source_module","source_id","packing_number","from_date","to_date","fromDate","toDate","journey"],
    searchFields: ["tb.transaction_type", "tb.source_module", "tb.packing_number", "tb.details"],
  },
  departments: {
    idField: "id",
    listFields: ["id", "name", "created_at", "updated_at"],
    filterFields: ["id", "name", "from_date", "to_date"],
    searchFields: ["name"]
  },
  designations: {
    idField: "id",
    listFields: ["id", "name", "created_at", "updated_at"],
    filterFields: ["id", "name", "from_date", "to_date"],
    searchFields: ["name"]
  },
  audit: {
    idField: "audit_id",
    listFields: [
      "am.audit_id", "am.start_date", "am.end_date", "am.remarks", "am.status",
      "am.approved", "am.approved_by", "am.approved_at", "am.created_by", "am.created_at", "am.updated_by", "am.updated_at",
      "am.created_by AS created_by_name", "am.updated_by AS updated_by_name", "am.approved_by AS approved_by_name", "am.deleted_by AS deleted_by_name"
    ],
    filterFields: ["audit_id", "status", "approved", "from_date", "to_date"],
    searchFields: ["am.remarks"]
  },
  rm_inventory_audit: {
    idField: "audit_id",
    listFields: [
      "am.audit_id", "am.start_date", "am.end_date", "am.remarks", "am.status",
      "am.approved", "am.approved_by", "am.approved_at", "am.created_by", "am.created_at", "am.updated_by", "am.updated_at",
      "am.created_by AS created_by_name", "am.updated_by AS updated_by_name", "am.approved_by AS approved_by_name", "am.deleted_by AS deleted_by_name"
    ],
    filterFields: ["audit_id", "status", "approved", "from_date", "to_date"],
    searchFields: ["am.remarks"]
  },
  qc_hold_material: {
    idField: "hold_id",
    listFields: [
      "q.hold_id", "q.packing_number", "q.item_dcode", "q.item_dcode::text AS item_code",
      "q.hold_data", "q.remarks", "q.reason", "q.status",
      "q.approved", "q.approved_by", "q.approved_at", "q.created_by", "q.created_at", "q.updated_by", "q.updated_at",
      "q.created_by AS created_by_name", "q.updated_by AS updated_by_name", "q.approved_by AS approved_by_name"
    ],
    filterFields: ["hold_id", "packing_number", "item_dcode", "status", "approved", "from_date", "to_date", "open_only", "date_on"],
    searchFields: ["q.packing_number", "q.remarks", "q.reason", "q.status", "q.created_by"]
  },
  shortage: {
    idField: "id",
    // list SQL lives in shortage.model DEFAULT_FIELDS
    listFields: [],
    filterFields: ["id", "itemdcode", "type", "approved", "statuscode", "status", "month", "grpname", "from_date", "to_date", "open_only", "created_from", "created_to"],
    searchFields: ["itemcode", "grpname", "type", "itemdcode"],
  },
  eng_process_master: {
    idField: "proccode",
    listFields: [],
    filterFields: ["proccode", "parent_id", "stage", "stages", "depth", "approved", "is_active", "from_date", "to_date"],
    searchFields: ["procname", "deptname", "stage"],
  },
  eng_machine_master: {
    idField: "maccode",
    listFields: [],
    filterFields: ["maccode", "macproccode", "macno", "approved", "is_active", "from_date", "to_date"],
    searchFields: ["macname", "macno", "make", "model"],
  },
};

export const getCrudModuleConfig = (moduleKey) => CRUD_MODULES[moduleKey] ?? null;
