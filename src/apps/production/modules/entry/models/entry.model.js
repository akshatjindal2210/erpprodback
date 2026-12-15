/**
 * prod_entry — short cols · audit datec/userc …
 * Business flow → services/entry.service.js
 *
 * rproc/nproc · opid/opname · qcid/qcname · tqty/pqty/lqty/rqty/oqty · i4qty
 */
import dbQuery from "../../../../../config/db/db.js";
import { ENGINEERING_TABLES as E, PRODUCTION_TABLES as T } from "../../../../../config/db/dbTables.js";
import { qtyFromSlotHours } from "../../jc/jobCardProductionTime.js";
import { listActiveShiftCodes, ratesByMac } from "../../plan/models/planManpower.model.js";
import { canonicalCode, getImsMapsSafe } from "../../../../ims/lib/utils/erp-api/lookup/imsLookup.js";

const ENT = T.ENTRY;

const SEL = `
  e.docno, e.docdt, e.dept, e.pjobcardno, e.itemdcode,
  e.shift, e.starttime, e.endtime,
  e.rproc, e.nproc, e.rstage, e.opid, e.opname, e.qcid, e.qcname,
  e.machine, e.cavity, e.cycle,
  e.tqty, e.pqty, e.lqty, e.rqty, e.oqty, e.i4qty,
  e.outbin, e.inbin, e.coildocnos, e.remark,
  e.userc, e.datec, e.usere, e.datee, e.usera, e.datea,
  m.macname AS machine_name, m.macno AS machine_no
`;

/** dbQuery or transaction client → rows array */
function rowsOf(client) {
  if (!client?.query) return (sql, params) => dbQuery(sql, params);
  return async (sql, params) => {
    const out = await client.query(sql, params);
    return out.rows || [];
  };
}

/** dept: 0 = Production, 1 = Job Work */
function deptCode(v) {
  const s = String(v ?? "").trim().toLowerCase();
  if (s === "1" || s === "job work" || s === "jobwork") return 1;
  return 0;
}

function n(v) {
  const x = Number(v);
  return Number.isFinite(x) ? x : null;
}

function str(v) {
  if (v == null) return null;
  const s = String(v).trim();
  return s || null;
}

function ymd(v) {
  if (v == null || v === "") return null;
  if (v instanceof Date && !Number.isNaN(v.getTime())) {
    const y = v.getFullYear();
    const m = String(v.getMonth() + 1).padStart(2, "0");
    const day = String(v.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }
  const s = String(v).trim();
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null;
}

function stamp(v, day) {
  if (v == null || v === "") return null;
  if (v instanceof Date && !Number.isNaN(v.getTime())) {
    const dayPart = ymd(v);
    const hh = String(v.getHours()).padStart(2, "0");
    const mm = String(v.getMinutes()).padStart(2, "0");
    const ss = String(v.getSeconds()).padStart(2, "0");
    return `${dayPart} ${hh}:${mm}:${ss}`;
  }
  const raw = String(v).trim();
  // ISO with offset/Z → local wall clock (avoids saving UTC hours as local).
  if (/^\d{4}-\d{2}-\d{2}T/.test(raw) && /(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw)) {
    const d = new Date(raw);
    if (!Number.isNaN(d.getTime())) return stamp(d, day);
  }
  const s = raw.replace("T", " ");
  const wall = s.match(/^(\d{4}-\d{2}-\d{2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (wall) {
    return `${wall[1]} ${wall[2].padStart(2, "0")}:${wall[3]}:${wall[4] || "00"}`;
  }
  const dayPart = ymd(day);
  const m = s.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (!dayPart || !m) return null;
  return `${dayPart} ${m[1].padStart(2, "0")}:${m[2]}:${m[3] || "00"}`;
}

export function docdtDaysSql(days, alias = "e") {
  const d = Math.floor(Number(days));
  if (!(d > 0)) return null;
  const back = Math.max(1, d) - 1;
  return `${alias}.docdt >= CURRENT_DATE - INTERVAL '${back} days'`;
}

export function isDocdtWithinDays(docdt, days) {
  const limit = Math.floor(Number(days));
  if (!(limit > 0)) return true;
  const day = ymd(docdt);
  if (!day) return false;
  const d = new Date(`${day}T00:00:00`);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const age = Math.floor((today.getTime() - d.getTime()) / 86400000);
  return age >= 0 && age <= limit - 1;
}

async function fillMachineRates(row) {
  const mac = n(row.machine);
  if (!(mac > 0)) return row;
  const rates = await ratesByMac([mac]);
  const m = rates.get(mac) || {};
  if (row.cavity == null && m.cavity != null) row.cavity = String(m.cavity);
  if (!(n(row.cycle) > 0) && n(m.maccycletime) > 0) row.cycle = n(m.maccycletime);
  if (!(n(row.pqty) > 0) && n(row.hours) > 0) {
    row.pqty = qtyFromSlotHours({ cavity: row.cavity, maccycletime: row.cycle }, row.hours) || 0;
  }
  return row;
}

/** One PE coil line: uid + qty + lot + consume (heat never stored). */
function normalizeCoilLine(c = {}) {
  const coil_no_uid = String(
    typeof c === "string" || typeof c === "number" ? c : c?.coil_no_uid ?? c?.coil ?? ""
  ).trim();
  if (!coil_no_uid) return null;
  const qty = Number(c?.qty);
  const lot = Number(c?.lot);
  return {
    coil_no_uid,
    qty: Number.isFinite(qty) && qty > 0 ? qty : null,
    lot: Number.isFinite(lot) && lot > 0 ? Math.floor(lot) : null,
    consume: c?.consume === true,
  };
}

/** Read coil lines from body / DB (JSON in coildocnos, or legacy CSV). */
export function parseCoilLines(raw = {}) {
  const lines = [];
  const push = (v) => {
    const line = normalizeCoilLine(v);
    if (!line) return;
    if (lines.some((x) => x.coil_no_uid.toLowerCase() === line.coil_no_uid.toLowerCase())) return;
    lines.push(line);
  };

  if (Array.isArray(raw?.coils)) for (const c of raw.coils) push(c);

  const stored = raw?.coildocnos;
  if (typeof stored === "string" && stored.trim()) {
    const t = stored.trim();
    if (t.startsWith("[")) {
      try {
        const p = JSON.parse(t);
        if (Array.isArray(p)) for (const u of p) push(u);
      } catch {
        /* ignore bad JSON */
      }
    } else {
      for (const part of t.split(",")) push(part);
    }
  }

  return lines;
}

export function parseCoilUidList(raw = {}) {
  return parseCoilLines(raw).map((l) => l.coil_no_uid);
}

/** Persist as JSON TEXT. */
export function serializeCoilLines(listOrRaw) {
  const lines = Array.isArray(listOrRaw)
    ? listOrRaw.map(normalizeCoilLine).filter(Boolean)
    : parseCoilLines(listOrRaw);
  if (!lines.length) return null;
  return JSON.stringify(
    lines.map((l) => ({
      coil_no_uid: l.coil_no_uid,
      ...(l.qty != null ? { qty: l.qty } : {}),
      ...(l.lot != null ? { lot: l.lot } : {}),
      ...(l.consume ? { consume: true } : {}),
    }))
  );
}

function coilFieldsFromRaw(raw = {}) {
  return { coildocnos: serializeCoilLines(raw) };
}

/**
 * Short DB names · accept legacy long aliases on write.
 * Prefer request aliases (prd_qty, …) over short cols so update merge
 * `{ ...existing, ...body }` does not keep stale pqty/rqty/oqty/lqty.
 */
function normalizeRow(raw = {}) {
  const target = n(raw.target_qty ?? raw.tqty) ?? 0;
  let prd = n(raw.prd_qty ?? raw.pqty) ?? 0;
  let rej = n(raw.rej_qty ?? raw.rqty) ?? 0;
  if (target > 0 && prd > target) prd = target;
  if (rej > prd) rej = prd;

  const docdt = ymd(raw.docdt);
  const startDay = ymd(raw.start_dt) || docdt;
  const endDay = ymd(raw.end_dt) || startDay;
  // Always derive OK from produce − reject (ignore stale oqty on merge).
  const ok = Math.max(0, prd - rej);
  const loseIn = n(raw.lose_qty ?? raw.loose_qty ?? raw.lqty);
  const lose = loseIn != null ? Math.max(0, loseIn) : Math.max(0, target - prd);
  let i4 = n(raw.i4qty ?? raw["4oqty"] ?? raw.ind4 ?? raw.industry40 ?? raw.industry_4_0);
  if (i4 == null || i4 < 0) i4 = 0;

  const outbin = str(raw.outbin) || str(raw.bin) || null;
  const inbin = str(raw.inbin) || null;
  const coils = coilFieldsFromRaw(raw);

  return {
    dept: deptCode(raw.dept ?? raw.department),
    pjobcardno: str(raw.pjobcardno ?? raw.jc),
    docdt,
    shift: n(raw.shift),
    starttime: stamp(raw.starttime ?? raw.shift_start ?? raw.start_time, startDay),
    endtime: stamp(raw.endtime ?? raw.shift_end ?? raw.end_time, endDay),
    rproc: n(raw.rproc ?? raw.run_proc),
    nproc: n(raw.nproc ?? raw.next_proc),
    rstage: n(raw.rstage ?? raw.run_stage),
    opid: str(raw.opid ?? raw.operator_id ?? raw.emp_code),
    opname: str(raw.opname ?? raw.operator ?? raw.manpower),
    qcid: str(raw.qcid ?? raw.qc_person_id),
    qcname: str(raw.qcname ?? raw.qc_person),
    machine: n(raw.machine),
    itemdcode: n(raw.itemdcode),
    cavity: raw.cavity != null && raw.cavity !== "" ? String(raw.cavity) : null,
    cycle: n(raw.cycle),
    hours: n(raw.hours),
    tqty: target,
    pqty: prd,
    lqty: lose,
    rqty: rej,
    oqty: ok,
    i4qty: i4,
    outbin,
    inbin,
    coildocnos: coils.coildocnos,
    remark: raw.remark != null ? str(raw.remark) : null,
  };
}

function assertEntry(row) {
  if (!row.docdt || !(row.shift >= 1) || !(row.machine > 0) || !row.pjobcardno) {
    const err = new Error("docdt, shift, machine and pjobcardno are required.");
    err.status = 400;
    throw err;
  }
  if (row.pqty != null && !(Number(row.pqty) >= 0)) {
    const err = new Error("Produce qty must be 0 or greater.");
    err.status = 400;
    throw err;
  }
  if (row.rqty != null && !(Number(row.rqty) >= 0)) {
    const err = new Error("Reject qty must be 0 or greater.");
    err.status = 400;
    throw err;
  }
  if (row.starttime && !/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/.test(String(row.starttime))) {
    const err = new Error("Start date/time is invalid.");
    err.status = 400;
    throw err;
  }
  if (row.endtime && !/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/.test(String(row.endtime))) {
    const err = new Error("End date/time is invalid.");
    err.status = 400;
    throw err;
  }
}

function writeParams(row, user) {
  return [
    row.docdt,
    row.dept,
    row.pjobcardno,
    row.itemdcode,
    row.shift,
    row.starttime,
    row.endtime,
    row.rproc,
    row.nproc,
    row.opid,
    row.opname,
    row.qcid,
    row.qcname,
    row.machine,
    row.cavity,
    row.cycle,
    row.tqty || 0,
    row.pqty || 0,
    row.lqty || 0,
    row.rqty || 0,
    row.oqty || 0,
    row.i4qty || 0,
    row.outbin,
    row.inbin,
    row.coildocnos,
    row.remark,
    user || "system",
    row.rstage,
  ];
}

/** API: short cols + FE long aliases. */
function withAliases(row) {
  if (!row) return row;
  return {
    ...row,
    jc: row.pjobcardno,
    shift_start: row.starttime,
    shift_end: row.endtime,
    bin: row.outbin || row.inbin || null,
    run_proc: row.rproc,
    next_proc: row.nproc,
    run_stage: row.rstage,
    operator_id: row.opid,
    operator: row.opname,
    qc_person_id: row.qcid,
    qc_person: row.qcname,
    target_qty: row.tqty,
    prd_qty: row.pqty,
    lose_qty: row.lqty,
    rej_qty: row.rqty,
    ok_qty: row.oqty,
    i4qty: row.i4qty,
    industry40: row.i4qty,
    coildocnos:
      typeof row.coildocnos === "string"
        ? row.coildocnos
        : typeof row.coil_uids === "string"
          ? row.coil_uids
          : serializeCoilLines(row),
    coil_no_uids: parseCoilUidList(row),
    coil_no_uid: parseCoilUidList(row)[0] || null,
    coil: parseCoilUidList(row)[0] || null,
    coils: parseCoilLines(row),
    created_by: row.userc,
    created_at: row.datec,
    updated_by: row.usere,
    updated_at: row.datee,
    approved_by: row.usera,
    approved_at: row.datea,
  };
}

async function withShiftName(rows) {
  const list = await listActiveShiftCodes();
  const byId = new Map((list || []).map((s) => [Number(s.id), String(s.code || "").trim()]));
  return (rows || []).map((r) =>
    withAliases({
      ...r,
      shift_name: byId.get(Number(r.shift)) || (Number(r.shift) >= 1 ? String(r.shift) : null),
    })
  );
}

/** Item master gweight (per-pc kg) — display-only for qty → kg hints. */
async function withItemGweight(rows) {
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) return list;
  try {
    const { itemMap } = await getImsMapsSafe();
    return list.map((r) => {
      const w = Number(itemMap.get(canonicalCode(r.itemdcode))?.gweight);
      const gweight = Number.isFinite(w) && w > 0 ? w : null;
      return { ...r, gweight };
    });
  } catch {
    return list.map((r) => ({ ...r, gweight: r.gweight ?? null }));
  }
}

export async function listEntries({ from_date, to_date, permission = null } = {}) {
  const params = [];
  const where = ["1=1"];
  const viewSql = docdtDaysSql(permission?.can_view_days, "e");
  if (viewSql) where.push(viewSql);
  if (from_date) {
    params.push(ymd(from_date));
    where.push(`e.docdt >= $${params.length}::date`);
  }
  if (to_date) {
    params.push(ymd(to_date));
    where.push(`e.docdt <= $${params.length}::date`);
  }
  const rows = await dbQuery(
    `SELECT ${SEL}
     FROM ${ENT} e
     LEFT JOIN ${E.MACHINE_MASTER} m ON m.maccode = e.machine AND COALESCE(m.is_deleted, false) = false
     WHERE ${where.join(" AND ")}
     ORDER BY e.docdt DESC, e.shift ASC, e.docno DESC`,
    params
  );
  return withItemGweight(await withShiftName(rows));
}

export async function getEntry(docno, { client = null, forUpdate = false } = {}) {
  const id = n(docno);
  if (!(id > 0)) return null;
  const run = rowsOf(client);
  if (forUpdate && client) {
    const [locked] = await run(`SELECT docno FROM ${ENT} WHERE docno = $1 FOR UPDATE`, [id]);
    if (!locked) return null;
  }
  const [row] = await run(
    `SELECT ${SEL}
     FROM ${ENT} e
     LEFT JOIN ${E.MACHINE_MASTER} m ON m.maccode = e.machine AND COALESCE(m.is_deleted, false) = false
     WHERE e.docno = $1`,
    [id]
  );
  if (!row) return null;
  const [enriched] = await withItemGweight([withAliases(row)]);
  return enriched;
}

/**
 * I4 qty matches Total Production → auto-approve (usera/datea).
 * Mismatch / no I4 → leave unapproved (needs authorize later).
 */
function i4MatchesProduce(row) {
  const i4 = Number(row?.i4qty);
  const prd = Number(row?.pqty);
  if (!(i4 > 0) || !Number.isFinite(i4) || !Number.isFinite(prd)) return false;
  return Math.abs(i4 - prd) < 0.0001;
}

export async function createEntry(raw = {}, user = "system", { client = null } = {}) {
  const row = await fillMachineRates(normalizeRow(raw));
  assertEntry(row);
  const autoApprove = i4MatchesProduce(row);
  const run = rowsOf(client);
  const [created] = await run(
    `INSERT INTO ${ENT} (
       docdt, dept, pjobcardno, itemdcode, shift, starttime, endtime,
       rproc, nproc, opid, opname, qcid, qcname,
       machine, cavity, cycle,
       tqty, pqty, lqty, rqty, oqty, i4qty, outbin, inbin, coildocnos, remark,
       userc, rstage, datec, usera, datea
     ) VALUES (
       $1::date,$2::smallint,$3,$4::int,$5::smallint,$6::timestamp,$7::timestamp,
       $8::int,$9::int,$10,$11,$12,$13,
       $14::int,$15,$16::int,
       $17,$18,$19,$20,$21,$22,$23,$24,$25,$26,
       $27,$28::int,NOW(),$29,${autoApprove ? "NOW()" : "NULL"}
     ) RETURNING docno`,
    [...writeParams(row, user), autoApprove ? user || "system" : null]
  );
  return getEntry(created.docno, { client });
}

/** Mark entry approved (usera/datea). */
export async function approveEntry(docno, user = null) {
  const id = n(docno);
  if (!(id > 0)) return null;
  const [row] = await dbQuery(
    `UPDATE ${ENT}
     SET usera = $2, datea = NOW(), usere = $2, datee = NOW()
     WHERE docno = $1
     RETURNING docno`,
    [id, user || "system"]
  );
  return row ? getEntry(row.docno) : null;
}

export async function updateEntry(docno, raw = {}, user = null, { client = null } = {}) {
  const id = n(docno);
  if (!(id > 0)) return null;
  const existing = await getEntry(id, { client, forUpdate: Boolean(client) });
  if (!existing) return null;

  const fromFlow = raw.bin_flow && typeof raw.bin_flow === "object";
  // Coil alias fields are derived from coildocnos — drop them so removed coils don't come back on merge.
  const { coil_no_uids: _a, coil_no_uid: _b, coil: _c, coils: _d, ...base } = existing;
  const merged = {
    ...base,
    ...raw,
    inbin: fromFlow
      ? raw.inbin ?? null
      : raw.inbin != null && raw.inbin !== ""
        ? raw.inbin
        : existing.inbin,
    outbin: fromFlow
      ? raw.outbin ?? null
      : raw.outbin != null && raw.outbin !== ""
        ? raw.outbin
        : existing.outbin,
    // Prefer explicit start/end days from the form; do not collapse onto docdt when provided.
    start_dt: raw.start_dt || ymd(existing.starttime) || raw.docdt || existing.docdt,
    end_dt: raw.end_dt || ymd(existing.endtime) || raw.start_dt || raw.docdt || existing.docdt,
  };

  const row = await fillMachineRates(normalizeRow(merged));
  assertEntry(row);

  const run = rowsOf(client);
  const params = [id, ...writeParams(row, user)];
  const [updated] = await run(
    `UPDATE ${ENT} SET
       docdt=$2::date, dept=$3::smallint, pjobcardno=$4, itemdcode=$5::int,
       shift=$6::smallint, starttime=$7::timestamp, endtime=$8::timestamp,
       rproc=$9::int, nproc=$10::int,
       opid=$11, opname=$12, qcid=$13, qcname=$14,
       machine=$15::int, cavity=$16, cycle=$17::int,
       tqty=$18, pqty=$19, lqty=$20, rqty=$21, oqty=$22, i4qty=$23,
       outbin=$24, inbin=$25, coildocnos=$26, remark=$27, usere=$28,
       rstage=$29::int, datee=NOW()
     WHERE docno=$1
     RETURNING docno`,
    params
  );
  if (!updated) return null;
  return getEntry(updated.docno, { client });
}

/** Hard-delete prod_entry row. */
export async function deleteEntry(docno, _user = null, { client = null } = {}) {
  const id = n(docno);
  if (!(id > 0)) return null;
  const run = rowsOf(client);
  const [row] = await run(`DELETE FROM ${ENT} WHERE docno = $1 RETURNING docno`, [id]);
  return row || null;
}
