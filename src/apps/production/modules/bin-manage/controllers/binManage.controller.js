import { auditUserName } from "../../../../core/lib/utils/auth/approval.js";
import { logActivity } from "../../../../core/lib/utils/activity/logActivity.js";
import { extractListParams } from "../../../../core/lib/utils/query/queryHelper.js";
import { assignBin, assignBinLocation, batchBinManage, binManageReportBins, binManageReportSummary, getBinManage, hardDeleteBinManage, listBinManage, listBinManagePending, listBinTxLog, relieveBin, scanBin, transferBin, updateBinManage } from "../models/binManage.model.js";

const ENTITY = "production_bin_manage";

const send = (res, err) => res.status(err.statusCode || 500).json({ success: false, message: err.message || "Error" });

const log = (req, action, entity_id, details, record = null) => logActivity(req, { action, entity: ENTITY, entity_id: String(entity_id), details, record }).catch(() => {});

export async function pending(req, res) {
  try {
    const params = extractListParams(req.body || {});
    const data = await listBinManagePending({
      page: params.page,
      limit: params.limit,
      search: params.search || req.body?.search || null,
    });
    return res.json({ success: true, ...data });
  } catch (err) {
    return send(res, err);
  }
}

export async function reportSummary(req, res) {
  try {
    const data = await binManageReportSummary();
    return res.json({ success: true, data });
  } catch (err) {
    return send(res, err);
  }
}

export async function reportBins(req, res) {
  try {
    const params = extractListParams(req.body || {});
    const pool = req.body?.filters?.pool ?? req.body?.pool ?? "all";
    const data = await binManageReportBins({
      page: params.page,
      limit: params.limit,
      pool,
      pjobcardno: req.body?.filters?.pjobcardno ?? req.body?.pjobcardno ?? null,
      search: params.search || req.body?.search || null,
    });
    return res.json({ success: true, ...data });
  } catch (err) {
    return send(res, err);
  }
}

export async function list(req, res) {
  try {
    const params = extractListParams(req.body || {});
    const filters = req.body?.filters || {};
    const data = await listBinManage({
      page: params.page,
      limit: params.limit,
      type: filters.type || req.body?.type || null,
      search: params.search || req.body?.search || null,
      from_date: filters.from_date || req.body?.from_date || null,
      to_date: filters.to_date || req.body?.to_date || null,
    });
    return res.json({ success: true, ...data });
  } catch (err) {
    return send(res, err);
  }
}

/** Append-only bin history (PE + Bin Manage) — separate from editable register. */
export async function listTxLog(req, res) {
  try {
    const params = extractListParams(req.body || {});
    const filters = req.body?.filters || {};
    const data = await listBinTxLog({
      page: params.page,
      limit: params.limit,
      type: filters.type || req.body?.type || null,
      source: filters.source || req.body?.source || null,
      search: params.search || req.body?.search || null,
      journey: filters.journey || req.body?.journey || null,
      from_date: filters.from_date || req.body?.from_date || null,
      to_date: filters.to_date || req.body?.to_date || null,
      bin: filters.bin || req.body?.bin || null, // one bin's entries (bin code)
    });
    return res.json({ success: true, ...data });
  } catch (err) {
    return send(res, err);
  }
}

export async function scan(req, res) {
  try {
    const code = req.body?.code ?? req.body?.end_bin ?? req.body?.raw;
    const data = await scanBin(code);
    return res.json({ success: true, data });
  } catch (err) {
    return send(res, err);
  }
}

export async function assign(req, res) {
  try {
    const actor = auditUserName(req);
    const out = await assignBin({ ...req.body, actor });
    log(req, "create", out.id, { type: "assign", end_bin: out.end_bin, pjobcardno: out.pjobcardno, qty: out.qty }, out);
    const setup = out?.data?.setup === true || req.body?.setup === true;
    return res.json({ success: true, data: out, toast_type: "success", message: setup ? "Bin set saved (qty later)." : "Bin assigned." });
  } catch (err) {
    return send(res, err);
  }
}

export async function transfer(req, res) {
  try {
    const actor = auditUserName(req);
    const out = await transferBin({ ...req.body, actor });
    log(req, "create", out.id, { type: "transfer", start_bin: out.start_bin, end_bin: out.end_bin, qty: out.qty }, out);
    return res.json({ success: true, data: out, toast_type: "success", message: "Bin transferred." });
  } catch (err) {
    return send(res, err);
  }
}

export async function relieve(req, res) {
  try {
    const actor = auditUserName(req);
    const out = await relieveBin({ ...req.body, actor });
    log(req, "create", out.id, { type: "relieve", end_bin: out.end_bin, qty: out.qty }, out);
    return res.json({ success: true, data: out, toast_type: "success", message: "Bin relieved." });
  } catch (err) {
    return send(res, err);
  }
}

export async function location(req, res) {
  try {
    const actor = auditUserName(req);
    const out = await assignBinLocation({ ...req.body, actor });
    log(req, "create", out.id, { type: "location", end_bin: out.end_bin, lid: out.lid }, out);
    return res.json({ success: true, data: out, toast_type: "success", message: "Location assigned." });
  } catch (err) {
    return send(res, err);
  }
}

/** Many bins/locations in one form → one register row (Manage Tray style). */
export async function batch(req, res) {
  try {
    const actor = auditUserName(req);
    const out = await batchBinManage({ ...req.body, actor });
    const n = Number(out?.line_count) || 0;
    log(req, "create", out.id, { type: out.type, batch: true, line_count: n }, out);
    return res.json({
      success: true,
      data: out,
      toast_type: "success",
      message: n > 1 ? `Saved ${n} lines · Register #${out.id}.` : "Saved.",
    });
  } catch (err) {
    return send(res, err);
  }
}

export async function get(req, res) {
  try {
    const data = await getBinManage(req.body?.id);
    return res.json({ success: true, data });
  } catch (err) {
    return send(res, err);
  }
}

export async function update(req, res) {
  try {
    const actor = auditUserName(req);
    const out = await updateBinManage({ ...req.body, actor });
    log(req, "update", out.id, { type: out.type, end_bin: out.end_bin, pjobcardno: out.pjobcardno }, out);
    return res.json({ success: true, data: out, toast_type: "success", message: "Updated." });
  } catch (err) {
    return send(res, err);
  }
}

export async function remove(req, res) {
  try {
    const actor = auditUserName(req);
    const out = await hardDeleteBinManage({ id: req.body?.id, actor });
    log(req, "delete", out.id, { id: out.id });
    return res.json({ success: true, data: out, toast_type: "success", message: "Register entry deleted." });
  } catch (err) {
    return send(res, err);
  }
}
