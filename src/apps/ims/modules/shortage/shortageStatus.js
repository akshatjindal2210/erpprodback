/**
 * Shortage status + remarks helpers (single source of truth).
 *
 * DB keeps two columns for the state of a line:
 *   statuscode (SMALLINT) → used in logic / SQL
 *   status     (VARCHAR)  → same state as text, easy to read in the table
 *
 *   0 pending · 1 approved · 2 accepted · 3 reject · 4 cancel · 5 complete
 *
 * Flow: IMS creates (pending) → IMS approves (approved) → Production accepts (accepted)
 *       → job card complete (complete). Production can reject; IMS can cancel.
 * Who approved / when: approved_by / approved_at (no approved true/false column).
 * remarks: [{ remark, status, by, at }, ...] — append only; UI shows latest (entry status = statuscode).
 */
import { isOldMonth } from "../../../../platform/utils/date/shortageMonth.js";

export const SHORTAGE_STATUS = {
  PENDING: 0,
  APPROVED: 1,
  ACCEPTED: 2,
  REJECTED: 3,
  CANCELLED: 4,
  COMPLETE: 5,
};

/** statuscode → text saved in the `status` column. Example: 2 → "accepted". */
export const SHORTAGE_STATUS_TEXT = {
  [SHORTAGE_STATUS.PENDING]: "pending",
  [SHORTAGE_STATUS.APPROVED]: "approved",
  [SHORTAGE_STATUS.ACCEPTED]: "accepted",
  [SHORTAGE_STATUS.REJECTED]: "reject",
  [SHORTAGE_STATUS.CANCELLED]: "cancel",
  [SHORTAGE_STATUS.COMPLETE]: "complete",
};

/** statuscode → label for UI / messages. Example: 3 → "Rejected". */
export const SHORTAGE_STATUS_LABEL = {
  [SHORTAGE_STATUS.PENDING]: "Pending",
  [SHORTAGE_STATUS.APPROVED]: "Approved",
  [SHORTAGE_STATUS.ACCEPTED]: "Accepted",
  [SHORTAGE_STATUS.REJECTED]: "Rejected",
  [SHORTAGE_STATUS.CANCELLED]: "Cancelled",
  [SHORTAGE_STATUS.COMPLETE]: "Complete",
};

/** 3 → "Rejected". Unknown code → "Pending". */
export function shortageStatusLabel(statuscode) {
  const label = SHORTAGE_STATUS_LABEL[Number(statuscode)];
  if (label) return label;
  return "Pending";
}

/** 2 → "accepted". Unknown code → "pending". */
export function shortageStatusText(statuscode) {
  const text = SHORTAGE_STATUS_TEXT[Number(statuscode)];
  if (text) return text;
  return "pending";
}

/**
 * Put both status columns on a row object.
 * setShortageStatus(data, 1) → data.statuscode = 1, data.status = "approved"
 */
export function setShortageStatus(data, statuscode) {
  data.statuscode = Number(statuscode);
  data.status = shortageStatusText(statuscode);
  return data;
}

/** Production has taken the line: Accepted (2) or Complete (5). */
export function isShortageAccepted(statuscode) {
  const code = Number(statuscode);
  return code === SHORTAGE_STATUS.ACCEPTED || code === SHORTAGE_STATUS.COMPLETE;
}

/**
 * Accepted / Complete line belongs to Production (job card) or Purchase (schedule) → locked: no edit, no delete.
 * Returns the message to show, or "" when the line is free.
 * Example: shortageLockedMessage({ statuscode: 2 }, "delete")
 *   → "Cannot delete: this entry is already Accepted. Reject it or remove it from its job card / schedule first."
 */
export function shortageLockedMessage(row, action = "edit") {
  if (!isShortageAccepted(row?.statuscode)) return "";
  const label = shortageStatusLabel(row.statuscode);
  return `Cannot ${action}: this entry is already ${label}. Reject it or remove it from its job card / schedule first.`;
}

/** IMS approval is done: Approved (1), Accepted (2) or Complete (5). */
export function isShortageApproved(statuscode) {
  const code = Number(statuscode);
  return code === SHORTAGE_STATUS.APPROVED || isShortageAccepted(code);
}

/**
 * The shared approval helper (platform/utils/auth/approval.js) writes
 * approved / approved_by / approved_at on `data`. Shortage has no `approved` column,
 * so turn `approved` into statuscode + status and remove it (approved_by / approved_at stay).
 *
 *   approved = true    → approved (also from Rejected / Cancelled → back in the normal flow)
 *   approved = false   → pending (Rejected stays Rejected, Cancelled stays Cancelled)
 *   approved missing   → nothing changes
 *   Accepted / Complete rows never change here — Production has them (approved_by / approved_at kept too).
 */
export function applyApprovedToStatus(data, existing = null) {
  const approved = data.approved;
  delete data.approved;

  if (approved === undefined) return data;

  let existingCode = SHORTAGE_STATUS.PENDING;
  if (existing) existingCode = Number(existing.statuscode);

  if (isShortageAccepted(existingCode)) {
    delete data.approved_by;
    delete data.approved_at;
    return data;
  }

  if (approved === true) {
    setShortageStatus(data, SHORTAGE_STATUS.APPROVED);
    return data;
  }

  // Plain edit: Rejected / Cancelled keep their status until someone approves them
  if (existingCode === SHORTAGE_STATUS.REJECTED || existingCode === SHORTAGE_STATUS.CANCELLED) {
    setShortageStatus(data, existingCode);
  } else {
    setShortageStatus(data, SHORTAGE_STATUS.PENDING);
  }
  return data;
}

/** Master-list / report WHERE fragments keyed by filters.state. */
export const SHORTAGE_STATE_SQL = {
  report: `s.statuscode IN (${SHORTAGE_STATUS.APPROVED}, ${SHORTAGE_STATUS.ACCEPTED}, ${SHORTAGE_STATUS.COMPLETE})`,
  pending: `s.statuscode = ${SHORTAGE_STATUS.PENDING}`,
  rejected: `s.statuscode = ${SHORTAGE_STATUS.REJECTED}`,
  cancelled: `s.statuscode = ${SHORTAGE_STATUS.CANCELLED}`,
  accepted: `s.statuscode = ${SHORTAGE_STATUS.ACCEPTED}`,
  complete: `s.statuscode = ${SHORTAGE_STATUS.COMPLETE}`,
  action_pending: `s.statuscode IN (${SHORTAGE_STATUS.PENDING}, ${SHORTAGE_STATUS.REJECTED})`,
};

/** Packing / deviation / report qty = Approved, Accepted or Complete. Example: "s.statuscode IN (1, 2, 5)". */
export function shortageApprovedQtySql(alias = "") {
  const a = alias ? `${alias}.` : "";
  return `${a}statuscode IN (${SHORTAGE_STATUS.APPROVED}, ${SHORTAGE_STATUS.ACCEPTED}, ${SHORTAGE_STATUS.COMPLETE})`;
}

/** Production has the line = Accepted or Complete. Example: "s.statuscode IN (2, 5)". */
export function shortageAcceptedSql(alias = "") {
  const a = alias ? `${alias}.` : "";
  return `${a}statuscode IN (${SHORTAGE_STATUS.ACCEPTED}, ${SHORTAGE_STATUS.COMPLETE})`;
}

/**
 * List filter `approved` (Production / Purchase "Authorized" tab; there is no approved column).
 *   true  → authorized:       "s.statuscode IN (1, 2, 5)"  (approved / accepted / complete)
 *   false → waiting for IMS:  "s.statuscode IN (0, 3)"     (pending / reject)
 */
export function approvedFilterSql(value, alias = "s") {
  const isTrue = value === true || value === "true" || value === 1 || value === "1";
  if (isTrue) return shortageApprovedQtySql(alias);
  const a = alias ? `${alias}.` : "";
  return `${a}statuscode IN (${SHORTAGE_STATUS.PENDING}, ${SHORTAGE_STATUS.REJECTED})`;
}

/**
 * Default list view ("open only"): every entry that is not Complete yet.
 * openOnlySql(true, "s") → "s.statuscode <> 5" · openOnlySql(false) → "" (no filter)
 */
export function openOnlySql(value, alias = "s") {
  const on = value === true || value === "true" || value === 1 || value === "1";
  if (!on) return "";
  const a = alias ? `${alias}.` : "";
  return `${a}statuscode <> ${SHORTAGE_STATUS.COMPLETE}`;
}

/**
 * Old Month (violet row on the pages): an open line (Pending / Approved / Accepted) from a month before this one.
 * Rejected, Cancelled and Complete are never "old month".
 */
const OPEN_CODES = [SHORTAGE_STATUS.PENDING, SHORTAGE_STATUS.APPROVED, SHORTAGE_STATUS.ACCEPTED];

/** Row → old_month flag. Example (Dec 2026): { statuscode: 1, month: "2026-11-01" } → true */
export function isOpenOldLine(row) {
  return OPEN_CODES.includes(Number(row?.statuscode)) && isOldMonth(row?.month);
}

/** SQL for grouped rows: bool_or(openOldMonthSql("s")) AS old_month */
export function openOldMonthSql(alias = "s") {
  const a = alias ? `${alias}.` : "";
  return `(${a}statuscode IN (${OPEN_CODES.join(", ")}) AND ${a}month < date_trunc('month', CURRENT_DATE)::date)`;
}

/** Exclude Rejected + Cancelled from non-Shortage-page totals. Example: "statuscode NOT IN (3, 4)". */
export function shortageNotCancelledSql(alias = "") {
  const a = alias ? `${alias}.` : "";
  return `${a}statuscode NOT IN (${SHORTAGE_STATUS.REJECTED}, ${SHORTAGE_STATUS.CANCELLED})`;
}

export function parseRemarks(raw) {
  if (raw == null || raw === "") return [];
  if (Array.isArray(raw)) return raw.filter((x) => x && typeof x === "object");
  if (typeof raw === "object" && raw.remark != null) return [raw];
  if (typeof raw === "string") {
    const t = raw.trim();
    if (!t) return [];
    if (t.startsWith("[")) {
      try {
        const parsed = JSON.parse(t);
        return Array.isArray(parsed) ? parsed.filter((x) => x && typeof x === "object") : [];
      } catch {
        return [{ remark: t }];
      }
    }
    return [{ remark: t }];
  }
  return [];
}

export function latestRemarkText(raw) {
  const arr = parseRemarks(raw);
  if (!arr.length) return "";
  const last = arr[arr.length - 1];
  return String(last?.remark ?? last?.text ?? "").trim();
}

export function buildRemarkEntry({ remark, status, by, at = new Date() } = {}) {
  const text = remark == null ? "" : String(remark).trim();
  return {
    remark: text,
    status: Number.isFinite(Number(status)) ? Number(status) : SHORTAGE_STATUS.PENDING,
    by: by == null || String(by).trim() === "" ? "system" : String(by).trim(),
    at: at instanceof Date ? at.toISOString() : String(at || new Date().toISOString()),
  };
}

/** Append one remark entry (never overwrite history). */
export function appendRemark(existing, entry) {
  const arr = parseRemarks(existing);
  arr.push(buildRemarkEntry(entry));
  return arr;
}

export function remarksForDb(raw) {
  return parseRemarks(raw);
}
