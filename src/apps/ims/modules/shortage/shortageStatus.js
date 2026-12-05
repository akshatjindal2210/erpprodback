/**
 * Shortage status + remarks helpers (single source of truth).
 *
 * status: 0 Pending · 1 Approved · 2 Rejected · 3 Cancelled · 4 Accepted
 * remarks: [{ remark, status, by, at }, ...] — append only; UI shows latest
 */

export const SHORTAGE_STATUS = {
  PENDING: 0,
  APPROVED: 1,
  REJECTED: 2,
  CANCELLED: 3,
  ACCEPTED: 4,
};

export const SHORTAGE_STATUS_LABEL = {
  [SHORTAGE_STATUS.PENDING]: "Pending",
  [SHORTAGE_STATUS.APPROVED]: "Approved",
  [SHORTAGE_STATUS.REJECTED]: "Rejected",
  [SHORTAGE_STATUS.CANCELLED]: "Cancelled",
  [SHORTAGE_STATUS.ACCEPTED]: "Accepted",
};

export function shortageStatusLabel(status) {
  const n = Number(status);
  return SHORTAGE_STATUS_LABEL[n] || "Pending";
}

/** Fallback when `status` column is missing (approved flag only). */
export function statusFromFlags(approved) {
  return approved === true ? SHORTAGE_STATUS.APPROVED : SHORTAGE_STATUS.PENDING;
}

/**
 * Sync `status` from IMS authorize `approved`.
 * Keeps Accepted (4) / Cancelled (3) / Rejected (2) on plain edit.
 * Rejected + approve → Approved (1).
 */
export function syncStatusFromApproved(data, existing = null) {
  if (data?.status != null && Number.isFinite(Number(data.status))) {
    data.status = Number(data.status);
    return data;
  }
  const approved = data?.approved !== undefined ? data.approved : existing?.approved;
  const existingStatus = Number(existing?.status);

  if (existingStatus === SHORTAGE_STATUS.ACCEPTED || existingStatus === SHORTAGE_STATUS.CANCELLED) {
    data.status = existingStatus;
    return data;
  }
  if (existingStatus === SHORTAGE_STATUS.REJECTED) {
    data.status = approved === true ? SHORTAGE_STATUS.APPROVED : SHORTAGE_STATUS.REJECTED;
    return data;
  }

  data.status = approved === true ? SHORTAGE_STATUS.APPROVED : SHORTAGE_STATUS.PENDING;
  return data;
}

/** Master-list / report WHERE fragments keyed by filters.state. */
export const SHORTAGE_STATE_SQL = {
  report: `s.status IN (${SHORTAGE_STATUS.APPROVED}, ${SHORTAGE_STATUS.ACCEPTED})`,
  pending: `s.status = ${SHORTAGE_STATUS.PENDING}`,
  rejected: `s.status = ${SHORTAGE_STATUS.REJECTED}`,
  cancelled: `s.status = ${SHORTAGE_STATUS.CANCELLED}`,
  accepted: `s.status = ${SHORTAGE_STATUS.ACCEPTED}`,
  action_pending: `s.status IN (${SHORTAGE_STATUS.PENDING}, ${SHORTAGE_STATUS.REJECTED})`,
};

/** Packing / deviation / report qty (= Approved or Accepted). */
export function shortageApprovedQtySql(alias = "") {
  const a = alias ? `${alias}.` : "";
  return `${a}status IN (${SHORTAGE_STATUS.APPROVED}, ${SHORTAGE_STATUS.ACCEPTED})`;
}

/** Exclude Rejected + Cancelled from non-Shortage-page totals. */
export function shortageNotCancelledSql(alias = "") {
  const a = alias ? `${alias}.` : "";
  return `${a}status NOT IN (${SHORTAGE_STATUS.REJECTED}, ${SHORTAGE_STATUS.CANCELLED})`;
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
