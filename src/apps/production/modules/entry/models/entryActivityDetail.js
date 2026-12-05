/**
 * Compact PE detail for mst activity_logs (not a DB table).
 * Shape: { summary, machine, shift, prd, ok, rej, lose, inbin?, outbin?, remark?, changes? }
 */
export const ENTRY_ACTIVITY_TYPES = {
  CREATE: "create",
  UPDATE: "update",
  DELETE: "delete",
};

const CHANGE_FIELDS = [
  ["JC", "pjobcardno"],
  ["Machine", "machine"],
  ["Shift", "shift"],
  ["Date", "docdt"],
  ["Start", "starttime"],
  ["End", "endtime"],
  ["Prd", "prdqty"],
  ["OK", "okqty"],
  ["Rej", "rejqty"],
  ["Loss", "loseqty"],
  ["In bin", "inbin"],
  ["Out bin", "outbin"],
  ["Remark", "remark"],
];

function numOrNull(v) {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function strOrNull(v) {
  const s = String(v ?? "").trim();
  return s || null;
}

function cell(v) {
  if (v == null || v === "") return "—";
  return String(v).trim();
}

function sameVal(a, b) {
  const na = a == null || a === "" ? "" : String(a).trim();
  const nb = b == null || b === "" ? "" : String(b).trim();
  if (na === nb) return true;
  const xa = Number(na);
  const xb = Number(nb);
  if (Number.isFinite(xa) && Number.isFinite(xb) && na !== "" && nb !== "") return xa === xb;
  return false;
}

export function entryToActivitySnap(row = {}) {
  return {
    pjobcardno: strOrNull(row.pjobcardno ?? row.jc),
    machine: numOrNull(row.machine),
    shift: numOrNull(row.shift),
    docdt: strOrNull(row.docdt)?.slice(0, 10) || null,
    starttime: strOrNull(row.starttime ?? row.shift_start)?.slice(0, 19) || null,
    endtime: strOrNull(row.endtime ?? row.shift_end)?.slice(0, 19) || null,
    prdqty: numOrNull(row.pqty ?? row.prd_qty ?? row.prdqty ?? row.prd),
    okqty: numOrNull(row.oqty ?? row.ok_qty ?? row.okqty ?? row.ok),
    rejqty: numOrNull(row.rqty ?? row.rej_qty ?? row.rejqty ?? row.rej),
    loseqty: numOrNull(row.lqty ?? row.lose_qty ?? row.loseqty ?? row.lose),
    inbin: strOrNull(row.inbin),
    outbin: strOrNull(row.outbin),
    remark: strOrNull(row.remark),
  };
}

function compactSnap(row = {}) {
  const s = entryToActivitySnap(row);
  const out = {};
  if (s.machine != null) out.machine = s.machine;
  if (s.shift != null) out.shift = s.shift;
  if (s.prdqty != null) out.prd = s.prdqty;
  if (s.okqty != null) out.ok = s.okqty;
  if (s.rejqty != null) out.rej = s.rejqty;
  if (s.loseqty != null) out.lose = s.loseqty;
  if (s.inbin) out.inbin = s.inbin;
  if (s.outbin) out.outbin = s.outbin;
  if (s.remark) out.remark = s.remark;
  return out;
}

function shortSummary(type, entrydoc = null) {
  const t = String(type || "").toLowerCase();
  const verb = t === "create" ? "Created" : t === "delete" ? "Deleted" : t === "update" ? "Updated" : "Entry";
  const id = entrydoc != null && entrydoc !== "" ? String(entrydoc) : null;
  return id ? `${verb} entry, id ${id}` : `${verb} entry`;
}

function diffChangesMap(prev, next) {
  const map = {};
  for (const [label, key] of CHANGE_FIELDS) {
    if (sameVal(prev?.[key], next?.[key])) continue;
    map[label] = `${cell(prev?.[key])} → ${cell(next?.[key])}`;
  }
  return map;
}

/** Compact JSON for activity_logs details. */
export function buildEntryActivityDetail(type, next = {}, prev = null, extra = null, entrydoc = null) {
  const t = String(type || "").toLowerCase();
  const full = entryToActivitySnap(next);
  const data = compactSnap(next);
  let summary = shortSummary(t, entrydoc ?? next?.entrydoc ?? null);

  if (t === "update" && prev) {
    const changes = diffChangesMap(entryToActivitySnap(prev), full);
    if (Object.keys(changes).length) data.changes = changes;
  }

  if (extra) summary = `${summary} · ${extra}`;
  data.summary = summary;
  return data;
}
