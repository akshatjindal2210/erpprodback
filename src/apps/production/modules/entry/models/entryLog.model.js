/**
 * prod_entry_log — slim table + compact JSON detail.
 * pjobcardno = table column only (filter/index). Not repeated inside detail.
 * detail = { summary, machine, shift, prd, ok, rej, lose, inbin?, outbin?, remark?, changes? }
 */
import dbQuery from "../../../../../config/db/db.js";
import { ENGINEERING_TABLES as E, IMS_TABLES, PRODUCTION_TABLES as T } from "../../../../../config/db/dbTables.js";

const TBL = T.ENTRY_LOG;
const TM = IMS_TABLES.TRAY_MASTER;

export const ENTRY_LOG_TYPES = {
  CREATE: "create",
  UPDATE: "update",
  DELETE: "delete",
  BIN: "bin",
};

const ALLOWED_TYPES = new Set(Object.values(ENTRY_LOG_TYPES));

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

/**
 * Internal full snap (for diffs). Public JSON uses compactSnap — no nulls, no repeats.
 */
export function entryToLogSnap(row = {}) {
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

/** One compact JSON — no jc/pjobcardno (that lives on the row column). */
function compactSnap(row = {}) {
  const s = entryToLogSnap(row);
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

function shortEntrySummary(type, entrydoc = null) {
  const t = String(type || "").toLowerCase();
  const verb = t === "create" ? "Created" : t === "delete" ? "Deleted" : t === "update" ? "Updated" : "Entry";
  const id = entrydoc != null && entrydoc !== "" ? String(entrydoc) : null;
  return id ? `${verb} entry, id ${id}` : `${verb} entry`;
}

/** Compact changes map: { "OK": "1 → 2", "Remark": "— → hi" } */
function diffChangesMap(prev, next) {
  const map = {};
  for (const [label, key] of CHANGE_FIELDS) {
    if (sameVal(prev?.[key], next?.[key])) continue;
    map[label] = `${cell(prev?.[key])} → ${cell(next?.[key])}`;
  }
  return map;
}

/**
 * One compact JSON for DB:
 * { summary, machine, shift, prd, ok, rej, lose, inbin?, outbin?, remark?, changes? }
 * JC is only on column pjobcardno — not inside detail.
 */
export function buildEntryLogDetail(type, next = {}, prev = null, extra = null, entrydoc = null) {
  const t = String(type || "").toLowerCase();
  const full = entryToLogSnap(next);
  const data = compactSnap(next);
  let summary = shortEntrySummary(t, entrydoc ?? next?.entrydoc ?? null);

  if (t === "update" && prev) {
    const changes = diffChangesMap(entryToLogSnap(prev), full);
    if (Object.keys(changes).length) data.changes = changes;
  }

  if (extra) summary = `${summary} · ${extra}`;
  data.summary = summary;
  return data;
}

/** @deprecated use buildEntryLogDetail(...).summary */
export function buildEntryLogSummary(type, next = {}, prev = null, extra = null) {
  return buildEntryLogDetail(type, next, prev, extra).summary;
}

/** Normalize any detail shape (new flat / legacy snap) → UI fields. */
function readDetailFields(detail = {}) {
  const d = detail && typeof detail === "object" ? detail : {};
  const snap = d.snap && typeof d.snap === "object" ? d.snap : {};
  // jc may exist on legacy detail rows; prefer row.pjobcardno at flatten time
  const jc = d.jc || d.pjobcardno || snap.pjobcardno || snap.jc || null;
  const machine = d.machine ?? snap.machine ?? null;
  const shift = d.shift ?? snap.shift ?? null;
  const prdqty = d.prd ?? d.prdqty ?? snap.prdqty ?? snap.prd ?? null;
  const okqty = d.ok ?? d.okqty ?? snap.okqty ?? snap.ok ?? null;
  const rejqty = d.rej ?? d.rejqty ?? snap.rejqty ?? snap.rej ?? null;
  const loseqty = d.lose ?? d.loseqty ?? snap.loseqty ?? snap.lose ?? null;
  const inbin = d.inbin ?? snap.inbin ?? null;
  const outbin = d.outbin ?? snap.outbin ?? null;
  const remark = d.remark ?? snap.remark ?? null;
  let changes = d.changes;
  if (Array.isArray(changes)) {
    // legacy array → map
    const map = {};
    for (const c of changes) {
      const label = c.label || c.field;
      if (!label) continue;
      map[label] = `${c.from ?? "—"} → ${c.to ?? "—"}`;
    }
    changes = Object.keys(map).length ? map : null;
  } else if (!changes || typeof changes !== "object") {
    changes = null;
  }
  return {
    summary: d.summary || null,
    jc,
    pjobcardno: jc,
    machine,
    shift,
    prdqty,
    okqty,
    rejqty,
    loseqty,
    inbin,
    outbin,
    remark,
    changes,
  };
}

function parseBinPairs(raw) {
  const text = String(raw || "").trim();
  if (!text) return [];
  const out = [];
  for (const part of text.split(/→|,/)) {
    const s = String(part || "").trim();
    if (!s) continue;
    const m = s.match(/^(\d+)\s*:\s*(\d+(?:\.\d+)?)$/);
    if (m) out.push({ id: Number(m[1]), qty: Number(m[2]) || 0 });
  }
  return out;
}

function formatBinLabel(raw, codeById) {
  const pairs = parseBinPairs(raw);
  if (!pairs.length) return strOrNull(raw);
  return pairs
    .map((p) => {
      const code = codeById.get(p.id) || `#${p.id}`;
      return p.qty > 0 ? `${code}:${p.qty}` : code;
    })
    .join(", ");
}

function parseDetail(raw) {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw);
    } catch {
      return {};
    }
  }
  return {};
}

/** Flatten detail JSON for list/UI (keeps Activity-Log style fields). */
function flattenLogRow(r, codeById) {
  const detail = parseDetail(r.detail);
  const f = readDetailFields(detail);
  const machine = f.machine;
  return {
    docno: r.docno,
    entrydoc: r.entrydoc,
    type: r.type,
    pjobcardno: r.pjobcardno || f.pjobcardno || null,
    datec: r.datec,
    userc: r.userc,
    detail,
    summary: f.summary,
    remark: f.remark,
    changes: f.changes || {},
    machine,
    shift: f.shift,
    prdqty: f.prdqty,
    okqty: f.okqty,
    rejqty: f.rejqty,
    loseqty: f.loseqty,
    inbin: f.inbin,
    outbin: f.outbin,
    machine_no: r.machine_no || null,
    machine_name: r.machine_name || null,
    machine_label: r.machine_no
      ? `${r.machine_no}${r.machine_name ? ` — ${r.machine_name}` : ""}`
      : machine != null
        ? String(machine)
        : null,
    run_proc: r.run_proc ?? null,
    run_proc_name: r.run_proc_name || null,
    inbin_label: formatBinLabel(f.inbin, codeById),
    outbin_label: formatBinLabel(f.outbin, codeById),
  };
}

export async function insertEntryLog(row = {}, client = null) {
  const type = String(row.type || "").trim().toLowerCase();
  if (!type || !ALLOWED_TYPES.has(type)) return;

  const run = client?.query ? (sql, params) => client.query(sql, params) : (sql, params) => dbQuery(sql, params);

  const detail =
    row.detail && typeof row.detail === "object"
      ? row.detail
      : buildEntryLogDetail(type, row, row.prev || null, row.extra || null);

  await run(
    `INSERT INTO ${TBL} (entrydoc, type, pjobcardno, detail, datec, userc)
     VALUES ($1::int, $2, $3, $4::jsonb, NOW(), $5)`,
    [
      numOrNull(row.entrydoc),
      type,
      strOrNull(row.pjobcardno),
      JSON.stringify(detail),
      strOrNull(row.userc),
    ]
  );
}

export function insertEntryLogSafe(row) {
  insertEntryLog(row).catch((err) => {
    console.error("[prod_entry_log] insert failed:", err?.message || err);
  });
}

export async function listEntryLogs({
  filters = {},
  search = null,
  page = 1,
  limit = 100,
  permission = {},
} = {}) {
  const values = [];
  let i = 1;
  const conditions = [];

  const viewDays = Number(permission?.can_view_days) || 0;
  if (viewDays > 0) {
    values.push(viewDays);
    conditions.push(`t.datec::date >= CURRENT_DATE - ($${i++}::int - 1)`);
  }

  for (const [key, val] of Object.entries(filters || {})) {
    if (val == null || val === "") continue;
    if (key === "from_date" || key === "fromDate") {
      values.push(val);
      conditions.push(`t.datec::date >= $${i++}::date`);
      continue;
    }
    if (key === "to_date" || key === "toDate") {
      values.push(val);
      conditions.push(`t.datec::date <= $${i++}::date`);
      continue;
    }
    if (key === "entrydoc" || key === "entry") {
      const n = Number(val);
      if (!Number.isFinite(n)) continue;
      values.push(n);
      conditions.push(`t.entrydoc = $${i++}`);
      continue;
    }
    if (key === "type") {
      const t = String(val).trim().toLowerCase();
      if (!ALLOWED_TYPES.has(t)) continue;
      values.push(t);
      conditions.push(`t.type = $${i++}`);
      continue;
    }
    if (key === "pjobcardno") {
      values.push(String(val).trim());
      conditions.push(`t.pjobcardno = $${i++}`);
    }
  }

  const q = search != null ? String(search).trim() : "";
  if (q) {
    values.push(`%${q}%`);
    const idx = i++;
    conditions.push(`(
      t.type ILIKE $${idx} OR t.pjobcardno ILIKE $${idx} OR t.userc ILIKE $${idx}
      OR t.entrydoc::text ILIKE $${idx}
      OR t.detail::text ILIKE $${idx}
      OR m.macno ILIKE $${idx} OR m.macname ILIKE $${idx}
      OR rp.procname ILIKE $${idx}
    )`);
  }

  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.min(1000, Math.max(1, Number(limit) || 100));
  const offset = (safePage - 1) * safeLimit;

  const rows = await dbQuery(
    `SELECT t.docno, t.entrydoc, t.type, t.pjobcardno, t.detail, t.datec, t.userc,
            m.macno AS machine_no, m.macname AS machine_name,
            e.rproc AS run_proc, rp.procname AS run_proc_name,
            COUNT(*) OVER()::int AS _total
     FROM ${TBL} t
     LEFT JOIN ${T.ENTRY} e ON e.docno = t.entrydoc
     LEFT JOIN ${E.MACHINE_MASTER} m
       ON m.maccode = COALESCE(
         NULLIF(t.detail->>'machine', '')::int,
         NULLIF(t.detail->'snap'->>'machine', '')::int,
         e.machine
       )
     LEFT JOIN ${E.PROCESS_MASTER} rp ON rp.proccode = e.rproc
     ${where}
     ORDER BY t.datec DESC, t.docno DESC
     LIMIT $${i++} OFFSET $${i++}`,
    [...values, safeLimit, offset]
  );

  const trayIds = new Set();
  for (const r of rows || []) {
    const f = readDetailFields(parseDetail(r.detail));
    for (const p of [...parseBinPairs(f.inbin), ...parseBinPairs(f.outbin)]) {
      if (p.id > 0) trayIds.add(p.id);
    }
  }
  const codeById = new Map();
  if (trayIds.size) {
    const trays = await dbQuery(`SELECT id, code FROM ${TM} WHERE id = ANY($1::int[])`, [[...trayIds]]);
    for (const tr of trays || []) codeById.set(Number(tr.id), String(tr.code || "").trim());
  }

  const total = Number(rows[0]?._total) || 0;
  return {
    data: (rows || []).map(({ _total, ...r }) => flattenLogRow(r, codeById)),
    total,
    page: safePage,
    limit: safeLimit,
    totalPages: Math.ceil(total / safeLimit) || 0,
  };
}
