import * as Service from "../services/employee.service.js";
import { extractHrmsListParams } from "../../../lib/listParams.js";
import { createHrmsActivityLogger } from "../../../lib/utils/activity/logHrmsActivity.js";

const logEmployee = createHrmsActivityLogger("hrms_employee");

function sendError(res, err, tag) {
  if (!err.status) console.error(`[HRMS] ${tag}:`, err);
  return res.status(err.status || 500).json({ success: false, message: err.message || "Server error." });
}

async function sendList(req, res, sync) {
  const params = extractHrmsListParams(req.body);
  const rows = await Service.listEmployees(params, { sync });
  if (sync) {
    const matched = rows.filter((row) => row.machine_sync_display).length;
    logEmployee(req, "update", "sync", { operation: "machine_sync", total: rows.length, machine_matched: matched });
  }
  const { page, limit, offset } = params;
  return res.json({ success: true, data: rows.slice(offset, offset + limit), total: rows.length, page, limit });
}

export async function listEmployees(req, res) {
  try {
    return await sendList(req, res, false);
  } catch (err) {
    return sendError(res, err, "listEmployees");
  }
}

export async function syncEmployees(req, res) {
  try {
    return await sendList(req, res, true);
  } catch (err) {
    return sendError(res, err, "syncEmployees");
  }
}

export async function getEmployee(req, res) {
  try {
    const { emp_code, emp_dcode } = req.body || {};
    if (!String(emp_code ?? "").trim() && !String(emp_dcode ?? "").trim()) {
      return res.status(400).json({ success: false, message: "emp_code or emp_dcode is required." });
    }
    const data = await Service.getEmployee({ emp_code, emp_dcode });
    if (!data) return res.status(404).json({ success: false, message: "Employee not found." });
    return res.json({ success: true, data });
  } catch (err) {
    return sendError(res, err, "getEmployee");
  }
}

/** Employee picker for other modules: one by id / emp_code, or a paged list. */
export async function getEmployeesHelper(req, res) {
  try {
    const body = req.body || {};
    const id = body.id ?? body.emp_dcode;
    if (String(id ?? "").trim() || String(body.emp_code ?? "").trim()) {
      return res.json({ success: true, data: await Service.pickerEmployee({ emp_code: body.emp_code, emp_dcode: id }) });
    }
    const params = extractHrmsListParams(body);
    const rows = await Service.pickerEmployees(params);
    const { page, limit, offset } = params;
    return res.json({ success: true, data: rows.slice(offset, offset + limit), total: rows.length, page, limit });
  } catch (err) {
    return sendError(res, err, "getEmployeesHelper");
  }
}

export async function updateEmployeeOnMachine(req, res) {
  try {
    const { user, message } = await Service.addToMachine(req.body?.employee || req.body);
    logEmployee(req, "update", user.employeeNo, { operation: "machine_update" }, { emp_code: user.employeeNo, emp_name: user.name });
    return res.json({ success: true, message });
  } catch (err) {
    return sendError(res, err, "updateEmployeeOnMachine");
  }
}

export async function deactivateEmployeeOnMachine(req, res) {
  try {
    const { user, message } = await Service.blockOnMachine(req.body?.employee || req.body);
    logEmployee(req, "update", user.employeeNo, { operation: "machine_deactivate" }, { emp_code: user.employeeNo, emp_name: user.name });
    return res.json({ success: true, message });
  } catch (err) {
    return sendError(res, err, "deactivateEmployeeOnMachine");
  }
}

/** Face photo. Browser keeps it a day (URL has ?v=photo version); errors are not cached. */
export async function getEmployeePhoto(req, res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  try {
    const photo = await Service.getPhoto(req.query?.code);
    res.setHeader("Cache-Control", "private, max-age=86400");
    if (!photo) return res.status(404).send("No photo.");
    return res.type("image/jpeg").send(photo);
  } catch (err) {
    res.setHeader("Cache-Control", "no-store");
    if (err.status === 400) return res.status(400).send(err.message);
    console.error("[HRMS] getEmployeePhoto:", err?.message || err);
    return res.status(502).send("Photo fetch failed.");
  }
}
