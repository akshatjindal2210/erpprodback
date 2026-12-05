import { findMachines, findMachine, findMachineDuplicate, insertMachine, updateMachines, deleteMachines, MACHINE_DEFAULT_FIELDS } from "../models/machineMaster.model.js";
import { findProcess } from "../../process-master/models/processMaster.model.js";
import { logActivity } from "../../../../core/lib/utils/activity/logActivity.js";
import { getCrudModuleConfig } from "../../../../core/lib/config/crud/crudModules.js";
import { extractListParams, sanitizeFilters } from "../../../../core/lib/utils/query/queryHelper.js";
import { sanitizeSearch } from "../../../../core/lib/utils/helper/helper.js";
import { applyApprovalWorkflow, auditUserName, normalizeApprovedInput, applyApprovalUpdateFields, prepareUpdateByRules } from "../../../../core/lib/utils/auth/approval.js";
import { assertSplitEditAuthorize } from "../../../../core/lib/utils/auth/permissionDays.js";
import { parsePositiveIntId } from "../../../../core/lib/utils/query/parseId.js";
import { toEngMachinePublicUploadPath } from "../../../../ims/lib/middleware/upload.js";
import { mapMulterFilesWithRemarks, syncAttachmentList } from "../../../../../lib/documents/index.js";
import { stampRmstoreUploadedFiles } from "../../../../rmstore/lib/utils/stampRmstoreUploadedFiles.js";
import { resolveMachineQrPayload } from "../../../../core/lib/utils/qr/publicQrUrl.js";
import logger from "../../../../core/lib/utils/logging/logger.js";
import { assertErpSync, nextErpMasterCode } from "../../../../core/lib/services/erpSync.js";
import { parseAttributeInput, syncMachineAttributes } from "../../../../core/identity/attributes/models/attribute.model.js";

const MODULE = "eng_machine_master";
const CFG = getCrudModuleConfig(MODULE);
const ENTITY = MODULE;

const log = (req, action, entity_id, details, record = null, existing = null) => logActivity(req, { action, entity: ENTITY, entity_id, details, record, existing }).catch(() => {});

/** Time fields stored in seconds. FE sends `<field>_value` + `<field>_unit` (sec / min / hour); API may send `<field>` in seconds. */
const TIME_FIELDS = { maccycletime: 60, setup_time: 0 }; // field → default seconds
const UNIT_SECONDS = { sec: 1, min: 60, hour: 3600 };
const UNIT_ALIAS = { mins: "min", minute: "min", minutes: "min", hours: "hour", hr: "hour", hrs: "hour" };

const hasTimeInput = (body, field) =>
  body?.[`${field}_value`] !== undefined || body?.[`${field}_unit`] !== undefined || body?.[field] !== undefined;

function parseSeconds(body, field) {
  const hasUnitInput = body?.[`${field}_value`] !== undefined || body?.[`${field}_unit`] !== undefined;
  const raw = hasUnitInput ? body?.[`${field}_value`] : body?.[field];
  const value = raw === undefined || raw === null || raw === "" ? TIME_FIELDS[field] : Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw Object.assign(new Error(`${field} must be a non-negative number`), { statusCode: 400 });
  }
  const unit = String(hasUnitInput ? body?.[`${field}_unit`] || "sec" : "sec").trim().toLowerCase();
  return Math.round(value * (UNIT_SECONDS[UNIT_ALIAS[unit] ?? unit] ?? 1));
}

function normalizeAttachments(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function parseRemoveAttachmentIds(body) {
  const raw = body?.remove_attachment_ids ?? body?.delete_attachment_ids ?? [];
  let arr = raw;
  if (typeof raw === "string") {
    try {
      arr = JSON.parse(raw);
    } catch {
      arr = String(raw).split(",").map((s) => s.trim()).filter(Boolean);
    }
  }
  if (!Array.isArray(arr)) arr = [arr];
  return arr.map((v) => String(v)).filter(Boolean);
}

function mapUploadedFiles(req) {
  return mapMulterFilesWithRemarks(req, (f) => toEngMachinePublicUploadPath(f)).map((u) => ({
    file_name: u.file.originalname || u.file.filename,
    path: u.docPath,
    size: u.file.size ?? null,
  }));
}

/** Store cavity exactly as typed (no 10 → 10.0000). */
function normalizeCavity(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  const s = String(raw).trim();
  return s || null;
}

/** Plan / production % — blank → 80; else 0–100. */
function parsePct(raw) {
  if (raw === undefined || raw === null || raw === "") return 80;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 100) {
    throw Object.assign(new Error("Percentage must be 0–100"), { statusCode: 400 });
  }
  return Math.round(n);
}

/** Avg day minutes — blank → null (calc treats as 600 = 10h); else 1–1440. */
function parseDayMin(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0 || n > 1440) {
    throw Object.assign(new Error("Day Min must be between 1 and 1440 (or blank)"), { statusCode: 400 });
  }
  return Math.round(n * 100) / 100;
}

function mergeAttachments(existing = [], uploaded = [], removeIds = []) {
  const removeSet = new Set(removeIds.map(String));
  const kept = normalizeAttachments(existing).filter((a) => a && !removeSet.has(String(a.id)));
  return [...kept, ...uploaded];
}

/** True when the posted attribute ids match the machine. Names mean a real change. */
function sameAttributeIds(existingAttrs, input) {
  if (input === undefined) return true;
  if (!input || (input.names || []).length) return false;
  const next = [...(input.ids || [])].map(Number).filter((n) => n > 0).sort((a, b) => a - b);
  const prev = (Array.isArray(existingAttrs) ? existingAttrs : [])
    .map((a) => Number(a?.id))
    .filter((n) => n > 0)
    .sort((a, b) => a - b);
  return next.length === prev.length && next.every((id, i) => id === prev[i]);
}

/** FormData may send attributes as JSON string. `undefined` = omit; `null` = invalid. */
function parseAttributesBody(raw) {
  if (raw === undefined) return undefined;
  let value = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  return parseAttributeInput(value);
}

/** Store macname / macno as CAPS (simple). */
const caps = (v) => String(v ?? "").trim().toUpperCase();

/** 409 message when another active machine already has this macname or macno, else null. */
async function duplicateMessage(fields, excludeId = null) {
  for (const field of ["macname", "macno"]) {
    if (fields[field] !== undefined && (await findMachineDuplicate(field, fields[field], excludeId))) {
      const label = field === "macname" ? "name" : field;
      return `Machine ${label} "${fields[field]}" already exists`;
    }
  }
  return null;
}

async function assertApprovedProcess(macproccode) {
  const process = await findProcess(macproccode);
  if (!process) {
    const err = new Error("Process not found");
    err.statusCode = 400;
    throw err;
  }
  if (!process.approved) {
    const err = new Error("Process must be approved before linking to a machine");
    err.statusCode = 400;
    throw err;
  }
  if (process.is_active === false) {
    const err = new Error("Process must be active before linking to a machine");
    err.statusCode = 400;
    throw err;
  }
  return process;
}

function normalizeApprovedBody(value) {
  if (value === "true") return true;
  if (value === "false") return false;
  return value;
}

const toBool = (v) => v === true || v === "true" || v === 1 || v === "1";

/** Comma-separated labels, e.g. "one, two". */
function normalizeIndustry40(raw) {
  if (raw === undefined || raw === null) return "";
  return String(raw)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .join(", ");
}

export const listMachines = async (req, res) => {
  try {
    const { page, limit, sortBy, order, search, filters } = extractListParams(req.body || {});
    const safeFilters = sanitizeFilters(filters, CFG?.filterFields || []);
    const result = await findMachines({
      filters: safeFilters,
      search: sanitizeSearch(search),
      sort: { by: sortBy, order },
      page,
      limit,
      fields: CFG?.listFields?.length ? CFG.listFields : MACHINE_DEFAULT_FIELDS,
    });
    return res.json({ success: true, data: result });
  } catch (err) {
    logger.error(`[eng_machine_master] list error user=${req?.user?.id}: ${err?.message || err}`);
    return res.status(500).json({ success: false, message: err.message });
  }
};

/** Machine dropdown (helper) — approved machines, optional `filters.macproccode`; `maccode` resolves one row. */
export const listMachineViews = async (req, res) => {
  try {
    const body = req.body || {};
    const toView = (r) => ({
      maccode: r.maccode,
      macname: r.macname,
      macno: r.macno,
      macproccode: r.macproccode,
      process_name: r.process_name || null,
      cavity: r.cavity ?? null,
      maccycletime: r.maccycletime ?? null,
      industry_4_0: r.industry_4_0 != null ? String(r.industry_4_0).trim() : "",
      attribute_ids: Array.isArray(r.attribute_ids) ? r.attribute_ids.map(Number).filter((n) => n > 0) : [],
      label: `${r.macno} — ${r.macname}`,
    });

    const byId = parsePositiveIntId(body.maccode ?? body.id);
    if (byId) {
      const row = await findMachine({ maccode: byId });
      return res.json({ success: true, data: row ? [toView(row)] : [], total: row ? 1 : 0 });
    }

    const { page, limit, search, filters } = extractListParams(body);
    const safeFilters = sanitizeFilters(filters || {}, ["macproccode"]);
    const result = await findMachines({
      filters: { ...safeFilters, approved: true, is_active: true },
      search: sanitizeSearch(search),
      sort: { by: "maccode", order: "ASC" },
      page: page || 1,
      limit: limit || 50,
    });
    return res.json({ success: true, data: (result.data || []).map(toView), total: result.total });
  } catch (err) {
    logger.error(`[eng_machine_master] helper error user=${req?.user?.id}: ${err?.message || err}`);
    return res.status(500).json({ success: false, message: err.message });
  }
};

export const getMachine = async (req, res) => {
  try {
    const maccode = parsePositiveIntId(req.body?.maccode ?? req.body?.id);
    if (!maccode) return res.status(400).json({ success: false, message: "Valid ID required" });
    const data = await findMachine({ maccode });
    if (!data) return res.status(404).json({ success: false, message: "Not found" });
    return res.json({ success: true, data: { ...data, attachments: normalizeAttachments(data.attachments) } });
  } catch (err) {
    logger.error(`[eng_machine_master] get error user=${req?.user?.id}: ${err?.message || err}`);
    return res.status(500).json({ success: false, message: err.message });
  }
};

export const createMachine = async (req, res) => {
  try {
    const macname = caps(req.body?.macname ?? req.body?.name);
    const macno = caps(req.body?.macno ?? req.body?.number);
    const macproccode = parsePositiveIntId(req.body?.macproccode ?? req.body?.process_id);
    const cavity = normalizeCavity(req.body?.cavity ?? req.body?.speed);
    const maccycletime = parseSeconds(req.body, "maccycletime");
    const setup_time = parseSeconds(req.body, "setup_time");
    const plan_pct = parsePct(req.body?.plan_pct);
    const prod_pct = parsePct(req.body?.prod_pct);
    const day_min = parseDayMin(req.body?.day_min ?? req.body?.day_hrs);
    const make = req.body?.make != null ? String(req.body.make).trim() : null;
    const model = req.body?.model != null ? String(req.body.model).trim() : null;
    const remark = req.body?.remark != null ? String(req.body.remark).trim() : null;
    const industry_4_0 = normalizeIndustry40(req.body?.industry_4_0);
    const normalizedApproved = normalizeApprovedInput(normalizeApprovedBody(req.body?.approved));
    const attributeInput = parseAttributesBody(req.body?.attributes);
    if (attributeInput === null) return res.status(400).json({ success: false, message: "Invalid attributes" });
    await stampRmstoreUploadedFiles(req);
    const attachments = mapUploadedFiles(req);

    if (!macname) return res.status(400).json({ success: false, message: "name required" });
    if (!macno) return res.status(400).json({ success: false, message: "number required" });
    if (!macproccode) return res.status(400).json({ success: false, message: "process required" });

    await assertApprovedProcess(macproccode);
    if (normalizedApproved === true) {
      const denied = assertSplitEditAuthorize(req, { approving: true });
      if (denied) return res.status(denied.status).json({ success: false, message: denied.message });
    }
    const dup = await duplicateMessage({ macname, macno });
    if (dup) return res.status(409).json({ success: false, message: dup });

    const maccode = await nextErpMasterCode("mstmac");
    if (!maccode) {
      return res.status(502).json({ success: false, message: "Could not assign machine code for ERP." });
    }
    await assertErpSync("add", { 
      maccode, 
      macname, 
      macno,
      cavity: Number.isFinite(Number(cavity)) ? Number(cavity) : cavity,
      maccycletime: Number(maccycletime),
      macproccode: Number(macproccode),
    }, "mstmac");
    const row = await insertMachine({
      maccode,
      macname,
      macno,
      macproccode,
      cavity,
      maccycletime,
      setup_time,
      day_min,
      plan_pct,
      prod_pct,
      make: make || null,
      model: model || null,
      remark: remark || null,
      industry_4_0,
      is_active: req.body?.is_active === undefined ? true : toBool(req.body.is_active),
      created_by: auditUserName(req),
    });

    if (attributeInput !== undefined) {
      await syncMachineAttributes(row.maccode, attributeInput);
    }

    if (attachments.length) {
      await syncAttachmentList(MODULE, row.maccode, attachments, req);
    }

    if (normalizedApproved === true) {
      const approvalFields = {
        updated_by: auditUserName(req),
        updated_at: new Date(),
      };
      applyApprovalWorkflow({
        req,
        fields: approvalFields,
        incomingApproved: true,
        hasBusinessChanges: false,
        auditAsName: true,
        approvalTimestamp: row?.created_at || new Date(),
      });
      await updateMachines(approvalFields, { maccode: row.maccode });
    }

    const data = await findMachine({ maccode: row.maccode });
    logger.info(`[eng_machine_master] create user=${req?.user?.id} maccode=${row.maccode} macno=${macno}`);
    await log(req, "create", row.maccode, { macname, macno, macproccode, attachments: attachments.length }, data);

    return res.status(201).json({
      success: true,
      data: { ...data, attachments: normalizeAttachments(data?.attachments) },
      message: "Machine created successfully",
      erpSynced: true,
    });
  } catch (err) {
    logger.error(`[eng_machine_master] create error user=${req?.user?.id}: ${err?.message || err}`);
    if (err?.code === "23505") {
      return res.status(409).json({ success: false, message: `Machine ${/macname|name/.test(err.constraint || "") ? "name" : "number"} already exists` });
    }
    return res.status(err.statusCode || 500).json({ success: false, message: err.message });
  }
};

export const updateMachine = async (req, res) => {
  try {
    const maccode = parsePositiveIntId(req.body?.maccode ?? req.body?.id);
    const normalizedApproved = normalizeApprovedInput(normalizeApprovedBody(req.body?.approved));
    if (!maccode) return res.status(400).json({ success: false, message: "Valid ID required" });

    const existing = await findMachine({ maccode });
    if (!existing) return res.status(404).json({ success: false, message: "Not found" });

    if (req.user.type !== "super_admin" && req.permission?.can_edit && req.permission.can_edit_days > 0) {
      const createdAt = new Date(existing.created_at);
      const diffDays = Math.ceil(Math.abs(Date.now() - createdAt) / (1000 * 60 * 60 * 24));
      if (diffDays > req.permission.can_edit_days) {
        return res.status(403).json({
          success: false,
          message: `Edit time limit exceeded. You can only edit records from the last ${req.permission.can_edit_days} days.`,
        });
      }
    }

    const input = {
      macname: req.body?.macname !== undefined || req.body?.name !== undefined
        ? (req.body?.macname ?? req.body?.name)
        : undefined,
      macno: req.body?.macno ?? req.body?.number,
      macproccode: req.body?.macproccode !== undefined || req.body?.process_id !== undefined
        ? parsePositiveIntId(req.body?.macproccode ?? req.body?.process_id)
        : undefined,
      cavity: req.body?.cavity !== undefined || req.body?.speed !== undefined
        ? normalizeCavity(req.body?.cavity ?? req.body?.speed)
        : undefined,
      maccycletime: hasTimeInput(req.body, "maccycletime") ? parseSeconds(req.body, "maccycletime") : undefined,
      setup_time: hasTimeInput(req.body, "setup_time") ? parseSeconds(req.body, "setup_time") : undefined,
      plan_pct: req.body?.plan_pct !== undefined ? parsePct(req.body.plan_pct) : undefined,
      prod_pct: req.body?.prod_pct !== undefined ? parsePct(req.body.prod_pct) : undefined,
      day_min:
        req.body?.day_min !== undefined || req.body?.day_hrs !== undefined
          ? parseDayMin(req.body?.day_min ?? req.body?.day_hrs)
          : undefined,
      make: req.body?.make,
      model: req.body?.model,
      remark: req.body?.remark,
      industry_4_0: req.body?.industry_4_0 !== undefined ? normalizeIndustry40(req.body.industry_4_0) : undefined,
    };
    if (req.body?.is_active !== undefined) input.is_active = req.body.is_active;

    const { hasChanges: fieldChanges, fields: preparedFields } = prepareUpdateByRules({
      existing,
      input,
      rules: [
        { field: "macname", normalize: caps },
        { field: "macno", normalize: caps },
        { field: "macproccode", normalize: (v) => Number(v) },
        { field: "cavity", normalize: (v) => normalizeCavity(v) },
        { field: "maccycletime", normalize: (v) => Math.round(Number(v)) },
        { field: "setup_time", normalize: (v) => Math.round(Number(v)) },
        { field: "plan_pct", normalize: (v) => parsePct(v) },
        { field: "prod_pct", normalize: (v) => parsePct(v) },
        { field: "day_min", normalize: (v) => parseDayMin(v) },
        { field: "make", normalize: (v) => (v == null || v === "" ? null : String(v).trim()) },
        { field: "model", normalize: (v) => (v == null || v === "" ? null : String(v).trim()) },
        { field: "remark", normalize: (v) => (v == null || v === "" ? null : String(v).trim()) },
        { field: "industry_4_0", normalize: (v) => normalizeIndustry40(v) },
        { field: "is_active", normalize: toBool },
      ],
    });

    const attributeInput = parseAttributesBody(req.body?.attributes);
    if (attributeInput === null) return res.status(400).json({ success: false, message: "Invalid attributes" });
    const removeIds = parseRemoveAttachmentIds(req.body);
    await stampRmstoreUploadedFiles(req);
    const uploaded = mapUploadedFiles(req);
    const nextAttachments = mergeAttachments(existing.attachments, uploaded, removeIds);
    const hasAttachmentChanges = removeIds.length > 0 || uploaded.length > 0;
    const hasAttrUpdate = attributeInput !== undefined && !sameAttributeIds(existing.attributes, attributeInput);
    const hasBusinessChanges = fieldChanges || hasAttachmentChanges || hasAttrUpdate;

    if (!hasBusinessChanges && normalizedApproved === undefined) {
      return res.status(400).json({ success: false, message: "No fields to update" });
    }

    const fields = { ...preparedFields };

    if (fields.macname !== undefined && !fields.macname) {
      return res.status(400).json({ success: false, message: "name required" });
    }
    if (fields.macno !== undefined && !fields.macno) {
      return res.status(400).json({ success: false, message: "number required" });
    }
    if (fields.macproccode !== undefined) {
      await assertApprovedProcess(fields.macproccode);
    }
    // Only a macname / macno that actually changed is checked (old duplicates must not block other edits)
    const same = (a, b) => caps(a) === caps(b);
    const dup = await duplicateMessage({
      macname: same(fields.macname, existing.macname) ? undefined : fields.macname,
      macno: same(fields.macno, existing.macno) ? undefined : fields.macno,
    }, maccode);
    if (dup) return res.status(409).json({ success: false, message: dup });

    const denied = assertSplitEditAuthorize(req, {
      business: hasBusinessChanges,
      approving: normalizedApproved === true,
    });
    if (denied) return res.status(denied.status).json({ success: false, message: denied.message });

    applyApprovalUpdateFields({
      req,
      fields,
      incomingApproved: normalizedApproved,
      hasBusinessChanges,
      alreadyApproved: existing.approved === true,
      auditAsName: true,
    });

    const erpRow = { ...existing, ...fields };
    await assertErpSync("update", {
      maccode: Number(maccode),
      macname: erpRow.macname,
      macno: erpRow.macno,
      cavity: Number.isFinite(Number(erpRow.cavity)) ? Number(erpRow.cavity) : erpRow.cavity,
      maccycletime: Number(erpRow.maccycletime),
      macproccode: Number(erpRow.macproccode),
    }, "mstmac");

    if (Object.keys(fields).length) {
      await updateMachines(fields, { maccode });
    }

    if (hasAttrUpdate) {
      await syncMachineAttributes(maccode, attributeInput);
    }

    if (hasAttachmentChanges) {
      await syncAttachmentList(MODULE, maccode, nextAttachments, req);
    }

    const data = await findMachine({ maccode });
    logger.info(`[eng_machine_master] update user=${req?.user?.id} maccode=${maccode} approved=${normalizedApproved}`);
    await log(req, "update", maccode, { updated_fields: fields, removeIds, uploaded: uploaded.length }, data, existing);

    return res.json({
      success: true,
      data: { ...data, attachments: normalizeAttachments(data?.attachments) },
      message: "Machine updated successfully",
      erpSynced: true,
    });
  } catch (err) {
    logger.error(`[eng_machine_master] update error user=${req?.user?.id}: ${err?.message || err}`);
    if (err?.code === "23505") {
      return res.status(409).json({ success: false, message: `Machine ${/name/.test(err.constraint || "") ? "name" : "number"} already exists` });
    }
    return res.status(err.statusCode || 500).json({ success: false, message: err.message });
  }
};

export const deleteMachine = async (req, res) => {
  try {
    const maccode = parsePositiveIntId(req.body?.maccode ?? req.body?.id);
    if (!maccode) return res.status(400).json({ success: false, message: "Valid ID required" });

    const existing = await findMachine({ maccode });
    if (!existing) return res.status(404).json({ success: false, message: "Not found" });

    const macname = existing.macname;
    await assertErpSync("delete", { maccode: Number(maccode), macname }, "mstmac");
    await deleteMachines({ maccode });
    logger.info(`[eng_machine_master] delete user=${req?.user?.id} maccode=${maccode}`);
    await log(req, "delete", maccode, { macno: existing.macno }, existing);

    return res.json({ success: true, message: "Machine deleted successfully", erpSynced: true });
  } catch (err) {
    logger.error(`[eng_machine_master] delete error user=${req?.user?.id}: ${err?.message || err}`);
    return res.status(500).json({ success: false, message: err.message });
  }
};

/** QR payload for print/download — public URL when base configured, else plain machine number. */
export const getMachineQr = async (req, res) => {
  try {
    const maccode = parsePositiveIntId(req.body?.maccode ?? req.body?.id);
    if (!maccode) return res.status(400).json({ success: false, message: "Valid ID required" });

    const data = await findMachine({ maccode });
    if (!data) return res.status(404).json({ success: false, message: "Not found" });
    if (!data.approved) {
      return res.status(400).json({ success: false, message: "Authorize machine before printing QR" });
    }

    const macno = String(data.macno || "").trim();
    if (!macno) return res.status(400).json({ success: false, message: "Machine number is missing" });

    const qr_value = await resolveMachineQrPayload({ number: macno });
    return res.json({
      success: true,
      data: {
        maccode: data.maccode,
        macno,
        macname: data.macname,
        process_name: data.process_name,
        make: data.make,
        model: data.model,
        qr_value,
      },
    });
  } catch (err) {
    logger.error(`[eng_machine_master] qr error user=${req?.user?.id}: ${err?.message || err}`);
    return res.status(500).json({ success: false, message: err.message });
  }
};
