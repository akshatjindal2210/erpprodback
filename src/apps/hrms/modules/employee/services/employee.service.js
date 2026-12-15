import { createHash } from "node:crypto";
import { toEmployeePickerRow } from "../../../lib/config/views/employeeHelperViews.js";
import { fetchEmpMaster, fetchEmpMasterRaw, filterEmployeesLocal, hikvisionAddUser, hikvisionBlockUser, hikvisionFetchImageBinary, hikvisionListUsers, mapEmployeeRecord, sortEmployeesLocal } from "../../../lib/erpApi.js";

function fail(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

// ── Machine snapshot ────────────────────────────────────────────────────────
// The one place that knows "who is on the machine and whose face is enrolled" (code → faceURL, "" = no face).
// Pulled at server start, every 2 min, on Sync and after Update Machine. A failed pull keeps the last good one.
// No photos are stored here.

const MACHINE_REFRESH_MS = 2 * 60 * 1000;
let machine = { at: 0, users: new Map() };
let pulling = null;

async function pullMachineUsers() {
  const users = new Map();
  const readPage = async (pos) => {
    const { ok, json } = await hikvisionListUsers({ searchID: "1", maxResults: 500, searchResultPosition: pos });
    if (!ok || !json?.success) throw new Error(json?.message || "Machine user list failed.");
    const search = json.data?.UserInfoSearch ?? json.UserInfoSearch ?? {};
    for (const u of [].concat(search.UserInfo ?? [])) {
      const code = String(u?.employeeNo ?? "").trim().toUpperCase();
      const faceUrl = String(u?.faceURL ?? "").trim();
      if (code) users.set(code, Number(u?.numOfFace) > 0 && /^https?:\/\//i.test(faceUrl) ? faceUrl : "");
    }
    return search;
  };

  const first = await readPage(0);
  const step = Number(first.numOfMatches) || 30;
  const rest = [];
  for (let pos = step; pos < Number(first.totalMatches || 0); pos += step) rest.push(readPage(pos));
  await Promise.all(rest);
  return users;
}

/** Pull the machine now. Calls at the same time share one pull. */
export function refreshMachine() {
  pulling ??= pullMachineUsers()
    .then((users) => (machine = { at: Date.now(), users }))
    .finally(() => (pulling = null));
  return pulling;
}

/** Server start: pull now, then every MACHINE_REFRESH_MS. */
export function startMachineRefresh() {
  const tick = () => refreshMachine().catch((err) => console.error("[HRMS] machine refresh:", err?.message || err));
  tick();
  setInterval(tick, MACHINE_REFRESH_MS).unref();
}

// ── Employees ───────────────────────────────────────────────────────────────

/**
 * Employee master + Machine column.
 * machine_sync_display: "Synced" (on machine) · "" (not on machine)
 * photo_v: set only when the face is on the machine (hash of the device faceURL — changes when the face changes;
 *          the URL itself stays here). Synced + photo_v = green, Synced without photo_v = orange.
 * sync = pull the machine first (Sync button).
 */
export async function listEmployees({ filters, search, sortBy, order }, { sync = false } = {}) {
  const machinePull = sync ? refreshMachine().catch(() => Promise.reject(fail(502, "Machine not reachable. Please try Sync again."))) : null;
  const [employees] = await Promise.all([fetchEmpMaster(filters), machinePull]);
  const rows = sortEmployeesLocal(filterEmployeesLocal(employees, { search, filters }), sortBy, order);

  return rows.map((row) => {
    const code = String(row.emp_code ?? "").trim().toUpperCase();
    const faceUrl = machine.users.get(code);
    if (faceUrl === undefined) return { ...row, machine_sync_display: "", photo_v: "" };
    return {
      ...row,
      machine_sync_display: "Synced",
      photo_v: faceUrl ? createHash("sha1").update(faceUrl).digest("hex").slice(0, 10) : "",
    };
  });
}

/** One employee from ERP, by emp_code or emp_dcode. null = not found. */
export async function getEmployee({ emp_code, emp_dcode } = {}) {
  const code = String(emp_code ?? "").trim();
  const json = await fetchEmpMasterRaw({ emp_code: code, emp_dcode });
  // Match the asked employee — ERP may send other records too, so never just take the first one.
  const record = (Array.isArray(json.records) ? json.records : []).find((r) =>
    code ? String(r.EmpCode ?? "").trim().toUpperCase() === code.toUpperCase() : String(r.EmpDcode) === String(emp_dcode).trim()
  );
  return record ? mapEmployeeRecord(record) : null;
}

/** Employee picker (other modules' dropdowns): one employee by emp_code / emp_dcode. null = not found. */
export async function pickerEmployee(ids) {
  const employee = await getEmployee(ids);
  return employee ? toEmployeePickerRow(employee) : null;
}

/** Employee picker list. */
export async function pickerEmployees({ filters, search, sortBy, order }) {
  const rows = sortEmployeesLocal(filterEmployeesLocal(await fetchEmpMaster(filters), { search, filters }), sortBy, order);
  return rows.map(toEmployeePickerRow);
}

// ── Machine user ────────────────────────────────────────────────────────────

function machineUser(row = {}) {
  const employeeNo = String(row.emp_code ?? "").trim();
  const name = String(row.emp_name ?? "").trim();
  if (!employeeNo || !name) throw fail(400, "Employee code and name are required.");
  return { employeeNo, name };
}

function machineError(response, fallback) {
  const json = response?.json;
  return fail(502, json?.message || json?.data?.errorMsg || json?.data?.statusString || fallback);
}

/** Add / update the employee on the machine (active, valid till 2037). */
export async function addToMachine(row) {
  const user = machineUser(row);
  const response = await hikvisionAddUser({
    UserInfo: {
      ...user,
      userType: "normal",
      onlyVerify: true,
      Valid: { enable: true, beginTime: "2020-01-01T00:00:00", endTime: "2037-12-31T23:59:59" },
    },
  });
  if (!response?.ok || response?.json?.success === false) throw machineError(response, "Machine update failed.");
  await refreshMachine().catch(() => null); // so the list reload right after shows the new status
  return { user, message: response.json?.message || "Machine updated." };
}

/** Block the employee on the machine. */
export async function blockOnMachine(row) {
  const user = machineUser(row);
  const response = await hikvisionBlockUser({ ...user, userType: "blackList" });
  if (!response?.ok || response?.json?.success === false) throw machineError(response, "Machine deactivation failed.");
  return { user, message: response.json?.message || "Machine user deactivated." };
}

// ── Photo ───────────────────────────────────────────────────────────────────
// Face URL comes from the snapshot, then one machine call for the image. Max PHOTO_SLOTS machine calls at once.

const PHOTO_SLOTS = 4;
let photoActive = 0;
const photoQueue = [];

async function withPhotoSlot(fn) {
  if (photoActive < PHOTO_SLOTS) photoActive += 1;
  else await new Promise((resolve) => photoQueue.push(resolve)); // a finishing call hands its slot over
  try {
    return await fn();
  } finally {
    const next = photoQueue.shift();
    if (next) next();
    else photoActive -= 1;
  }
}

/** JPEG Buffer · null = no face on the machine. Throws 400 bad code / 502 machine not ready or not answering. */
export async function getPhoto(code) {
  const key = String(code ?? "").trim().toUpperCase();
  if (!/^[A-Z0-9_-]{1,30}$/.test(key)) throw fail(400, "Invalid code.");
  if (!machine.at) throw fail(502, "Machine data not loaded yet.");
  const faceUrl = machine.users.get(key);
  if (!faceUrl) return null;

  const r = await withPhotoSlot(() => hikvisionFetchImageBinary(faceUrl));
  const isJpeg = r?.buffer?.[0] === 0xff && r.buffer[1] === 0xd8;
  if (!r?.ok || !isJpeg) throw fail(502, "Machine photo fetch failed.");
  return r.buffer;
}
