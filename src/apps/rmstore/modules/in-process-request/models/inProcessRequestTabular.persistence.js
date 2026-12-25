/**
 * v5.2.16 tabular `rmstore_in_process_request` — one row per request (PK `docno`); legacy API still sends coils[] / ipr_uid.
 *
 * Row columns: type · typecode · coilno · mrn_uid · qty_receive · qty_consume · jc · machine ·
 *   coils (coil list, old format) · docfile (reject_lot) · rjc / rqty (reassign) · remark · reason (reject_coil / reject_lot).
 * `coils` is always stored (slimCoilForStorage). One coil → it also sits on the row (`coils` is a snapshot). More coils
 * (e.g. reject lot) → coilno = '' (reject: the scanned coil), qty = totals, lines read from `coils`.
 * DB type `balance` = consume with leftover (qty_receive > qty_consume); folded back to `consume` for the app.
 */
import dbQuery from "../../../../../config/db/db.js";
import { columnExists } from "../../../../../config/db/ensureDbColumns.js";
import { RMSTORE_TABLES as T } from "../../../../../config/db/dbTables.js";
import {
  IPR_TYPE,
  IPR_STAGE,
  IPR_REQUEST_TYPE,
  IPR_DB_TYPE_BALANCE,
  IPR_TYPE_CODE,
  normalizeCoils,
  normalizeType,
  slimCoilForStorage,
  parseReassignJc,
  normalizeRequestType,
} from "./inProcessRequest.model.js";

const TABLE = T.IN_PROCESS_REQUEST;

const AUTO_STORE_IN_FROM_CONSUME_PREFIX = "AUTO_FROM_CONSUME:";
const CONSUME_DB_TYPES_SQL = `'${IPR_TYPE.CONSUME}', '${IPR_DB_TYPE_BALANCE}'`;
const REJECTION_STORE_IN_PENDING_SQL = `(r.type IN ('${IPR_TYPE.COIL}', '${IPR_TYPE.LOT}') AND r.stage = '${IPR_STAGE.PENDING_STORE_IN}')`;

/** `typecode` for a SQL text expression holding the DB type. */
export function typecodeSql(typeExpr) {
  const whens = Object.entries(IPR_TYPE_CODE)
    .map(([t, code]) => `WHEN '${t}' THEN ${code}`)
    .join(" ");
  return `(CASE ${typeExpr} ${whens} ELSE 0 END)`;
}

function sqlRequestTypeFilter(filterValue) {
  const rt = normalizeRequestType(filterValue);
  if (rt === IPR_REQUEST_TYPE.STORE_IN) return `r.type = '${IPR_TYPE.RETURN}'`;
  if (rt === IPR_REQUEST_TYPE.CONSUME) {
    return `r.type IN (${CONSUME_DB_TYPES_SQL}, '${IPR_TYPE.REASSIGN}')`;
  }
  return `r.type IN ('${IPR_TYPE.COIL}', '${IPR_TYPE.LOT}')`;
}

let tabularSchemaCache = false;

/** Cached once true — a check made before the boot migration finished must not stick. */
export async function isTabularIprSchema() {
  if (tabularSchemaCache) return true;
  const hasDocno = await columnExists(dbQuery, TABLE, "docno");
  const hasIprUid = await columnExists(dbQuery, TABLE, "ipr_uid");
  tabularSchemaCache = Boolean(hasDocno && !hasIprUid);
  return tabularSchemaCache;
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

function isRejectType(type) {
  return type === IPR_TYPE.COIL || type === IPR_TYPE.LOT;
}

/**
 * DB row → coil lines: the row itself (0–1 coil), or one line per `coils` entry. A row with a `coilno` (reject's
 * scanned coil) owns its JC / machine — only that line gets them; otherwise every line falls back to the row.
 * Same rules as IPR_LINES_SQL.
 */
function rowLines(r) {
  if (!Array.isArray(r?.coils) || r.coils.length < 2) return [r];
  const rowCoil = String(r.coilno || "").trim();
  return r.coils.map((c) => {
    const coilno = String(c.coil_no_uid || "");
    const inherit = !rowCoil || coilno === rowCoil;
    const rcv = num(c.original_qty ?? c.qty);
    const con = isRejectType(r.type) ? 0 : Math.max(0, c.consumed_qty != null ? num(c.consumed_qty) : rcv - num(c.remaining_qty ?? rcv));
    return {
      ...r,
      coilno,
      mrn_uid: c.mrn_uid || r.mrn_uid,
      qty_receive: rcv,
      qty_consume: con,
      jc: inherit ? c.pjobcardno || r.jc : null,
      machine: inherit ? c.macname || r.machine : null,
    };
  });
}

export function tabularRowToCoilJson(r) {
  if (!r) return null;
  const uid = String(r.coilno || "").trim();
  if (!uid) return null;
  const total = num(r.qty_receive);
  const consume = num(r.qty_consume);
  const balance = Math.max(0, total - consume);
  const out = { coil_no_uid: uid };
  if (consume === 0) {
    if (total !== 0) out.qty = total;
  } else {
    out.original_qty = total;
    out.remaining_qty = balance;
    out.consumed_qty = consume;
  }
  if (r.jc) out.pjobcardno = r.jc;
  if (r.machine) out.macname = r.machine;
  if (r.mrn_uid) out.mrn_uid = r.mrn_uid;
  if (r.type === IPR_TYPE.REASSIGN) out.reassign = true;
  return out;
}

export function foldTabularDbRows(rows = []) {
  if (!rows?.length) return null;
  const head = { ...rows[0] };
  delete head.coils;
  const docno = head.docno;
  const lines = rows.flatMap(rowLines);
  const coils = lines.map(tabularRowToCoilJson).filter(Boolean);
  // Multi-coil row with a `coilno` → the reject's scanned coil.
  const seedUid = rows[0].coils?.length > 1 ? String(head.coilno || "").trim() : "";
  if (seedUid) for (const c of coils) if (c.coil_no_uid === seedUid) c.is_seed_scan = true;
  const reassign_jc = head.rjc ? parseReassignJc({ pjobcardno: head.rjc }) : null;
  const total_qty = lines.reduce((s, r) => s + num(r.qty_receive), 0);
  const consume_qty = lines.reduce((s, r) => s + num(r.qty_consume), 0);

  return {
    ...head,
    type: normalizeType(head.type) || head.type,
    ipr_uid: docno,
    remarks: head.remark ?? null,
    coils,
    reassign_jc,
    total_qty,
    consume_qty,
    balance_qty: Math.max(0, total_qty - consume_qty),
    approved: head.isapp === true,
    approved_by: head.usera ?? null,
    approved_at: head.datea ?? null,
    created_by: head.userc ?? null,
    created_at: head.datec ?? null,
    updated_by: head.usere ?? null,
    updated_at: head.datee ?? null,
    is_deleted: head.isdel === true,
  };
}

async function nextDocno() {
  await dbQuery(`CREATE SEQUENCE IF NOT EXISTS rmstore_in_process_request_docno_seq`);
  const [row] = await dbQuery(`SELECT nextval('rmstore_in_process_request_docno_seq')::int AS docno`);
  return Number(row?.docno);
}

function sharedHeaderValues(prepared, { rjc = null, docfile = null, created_at = null } = {}) {
  const type = normalizeType(prepared.type) || prepared.type;
  return {
    type,
    stage: prepared.stage ?? null,
    reason: isRejectType(type) ? prepared.reason ?? null : null,
    remark: (prepared.remarks !== undefined ? prepared.remarks : prepared.remark) ?? null,
    mrn_uid: prepared.mrn_uid ?? null,
    rjc: type === IPR_TYPE.REASSIGN ? rjc : null,
    docfile,
    approved: prepared.approved === true,
    approved_by: prepared.approved_by ?? null,
    approved_at: prepared.approved_at ?? null,
    created_by: prepared.created_by ?? null,
    created_at,
    updated_by: prepared.updated_by ?? null,
    updated_at: prepared.updated_at ?? null,
  };
}

/** Columns derived from the coil list — rewritten when an existing request's coils change. */
const COIL_COLS = ["type", "typecode", "coilno", "mrn_uid", "qty_receive", "qty_consume", "jc", "machine", "coils", "rqty"];
const REPLACE_COILS_SQL = `ON CONFLICT (docno) DO UPDATE SET ${COIL_COLS.map((c) => `${c} = EXCLUDED.${c}`).join(", ")}`;

/**
 * The one row of a request (`coils` = normalizeCoils(); empty only for a coil-less reject_lot).
 * `replace` → upsert the coil columns of an existing docno (atomic; header columns untouched).
 */
async function insertDocRow(docno, header, coils, { replace = false } = {}) {
  if (!coils.length && header.type !== IPR_TYPE.LOT) {
    throw new Error("In-process request requires at least one coil.");
  }
  const lines = coils.map((c) => ({
    coilno: String(c.coil_no_uid),
    mrn_uid: c.mrn_uid ?? header.mrn_uid ?? null,
    qty_receive: num(c.original_qty),
    qty_consume: num(c.consumed_qty),
    jc: c.pjobcardno ?? null,
    machine: c.macname ?? null,
  }));
  const sum = (key) => lines.reduce((s, l) => s + l[key], 0);
  const shared = (key) => {
    const values = new Set(lines.map((l) => l[key]).filter(Boolean));
    return values.size === 1 ? [...values][0] : null;
  };
  // Every line has the same value (store coils have no JC, so a mixed lot gets none) — lines fall back to the row.
  const same = (key) => (lines.length && lines.every((l) => l[key] && l[key] === lines[0][key]) ? lines[0][key] : null);
  // Reject: the scanned coil (no scan flag → first shop-floor coil) and its JC / machine go on the row (readers give
  // JC / machine only to the row's coil).
  const scanned = coils.find((c) => c.is_seed_scan) ?? coils.find((c) => c.pjobcardno);
  const seedUid = [IPR_TYPE.LOT, IPR_TYPE.COIL].includes(header.type) ? scanned?.coil_no_uid : null;
  const seed = seedUid ? lines.find((l) => l.coilno === String(seedUid)) : null;
  const base =
    lines.length === 1
      ? lines[0]
      : {
          coilno: seed ? seed.coilno : "",
          mrn_uid: header.mrn_uid ?? shared("mrn_uid"),
          jc: seed ? seed.jc : same("jc"),
          machine: seed ? seed.machine : same("machine"),
        };
  const stored = coils.map((c) => ({
    ...slimCoilForStorage(c),
    ...(c.mrn_uid && c.mrn_uid !== base.mrn_uid ? { mrn_uid: c.mrn_uid } : {}),
  }));
  const remaining = coils.reduce((s, c) => s + num(c.remaining_qty), 0);
  const type = header.type === IPR_TYPE.CONSUME && remaining > 0 ? IPR_DB_TYPE_BALANCE : header.type;
  const isReassign = header.type === IPR_TYPE.REASSIGN;

  const [row] = await dbQuery(
    `INSERT INTO ${TABLE} (
      docno, type, typecode, coilno, mrn_uid, qty_receive, qty_consume,
      jc, machine, coils, docfile, rjc, rqty, remark, reason,
      stage, userc, datec, usere, datee, isapp, usera, datea
    ) VALUES (
      $1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12, $13, $14, $15,
      $16, $17, COALESCE($18::timestamp, NOW()), $19, $20, $21, $22, $23
    ) ${replace ? REPLACE_COILS_SQL : ""} RETURNING *`,
    [
      docno,
      type,
      IPR_TYPE_CODE[type] ?? 0,
      base.coilno,
      base.mrn_uid,
      sum("qty_receive"),
      sum("qty_consume"),
      base.jc,
      base.machine,
      stored.length ? JSON.stringify(stored) : null,
      header.docfile == null ? null : JSON.stringify(header.docfile),
      isReassign ? header.rjc : null,
      isReassign ? remaining : null,
      header.remark,
      header.reason,
      header.stage,
      header.created_by,
      header.created_at,
      header.updated_by,
      header.updated_at,
      header.approved,
      header.approved_by,
      header.approved_at,
    ]
  );
  return row;
}

export async function insertTabularInProcessRequest(prepared) {
  const docno = await nextDocno();
  const rjc = parseReassignJc(prepared.reassign_jc)?.pjobcardno ?? null;
  const header = sharedHeaderValues(prepared, { rjc });
  return foldTabularDbRows([await insertDocRow(docno, header, normalizeCoils(prepared.coils))]);
}

export async function loadTabularByDocno(docno) {
  const id = Number(docno);
  if (!Number.isFinite(id)) return null;
  const rows = await dbQuery(`SELECT * FROM ${TABLE} WHERE docno = $1 AND isdel = false`, [id]);
  return foldTabularDbRows(rows || []);
}

export async function updateTabularInProcessRequest(docno, prepared) {
  const id = Number(docno);
  if (!Number.isFinite(id)) return null;

  const existing = await loadTabularByDocno(id);
  if (!existing) return null;

  const rjc =
    prepared.reassign_jc !== undefined
      ? parseReassignJc(prepared.reassign_jc)?.pjobcardno ?? null
      : existing.rjc ?? null;
  const merged = {
    ...existing,
    ...prepared,
    type: prepared.type ?? existing.type,
    stage: prepared.stage ?? existing.stage,
  };
  const header = sharedHeaderValues(merged, {
    rjc,
    docfile: existing.docfile ?? null,
    created_at: existing.created_at ?? null,
  });

  const rowTypeSql = `(CASE WHEN $2::text = '${IPR_TYPE.CONSUME}' AND qty_receive > qty_consume
                            THEN '${IPR_DB_TYPE_BALANCE}' ELSE $2::text END)`;

  await dbQuery(
    `UPDATE ${TABLE} SET
      type = ${rowTypeSql},
      typecode = ${typecodeSql(rowTypeSql)},
      stage = $3, reason = $4, remark = $5, mrn_uid = $6,
      rjc = CASE WHEN $2::text = '${IPR_TYPE.REASSIGN}' THEN $7 ELSE NULL END,
      rqty = CASE WHEN $2::text = '${IPR_TYPE.REASSIGN}' THEN GREATEST(0, qty_receive - qty_consume) ELSE NULL END,
      isapp = $8, usera = $9, datea = $10,
      usere = $11, datee = COALESCE($12, NOW())
     WHERE docno = $1 AND isdel = false`,
    [
      id,
      header.type,
      header.stage,
      header.reason,
      header.remark,
      header.mrn_uid,
      header.rjc,
      header.approved,
      header.approved_by,
      header.approved_at,
      header.updated_by,
      header.updated_at,
    ]
  );

  if (prepared.coils !== undefined) {
    await insertDocRow(id, header, normalizeCoils(prepared.coils), { replace: true });
  }

  return loadTabularByDocno(id);
}

export async function softDeleteTabularInProcessRequest(docno, deleted_by = null) {
  const id = Number(docno);
  if (!Number.isFinite(id)) return;
  await dbQuery(
    `UPDATE ${TABLE}
     SET isdel = true, dated = NOW(), userd = $2
     WHERE docno = $1 AND isdel = false`,
    [id, deleted_by]
  );
}

function tabularReassignFilter() {
  return `(r.type = '${IPR_TYPE.REASSIGN}' OR NULLIF(TRIM(COALESCE(r.rjc, '')), '') IS NOT NULL)`;
}

/** Register / Store In queue — one logical IPR per docno. */
export async function findInProcessRequestsTabular(options = {}, deps = {}) {
  const {
    filters = {},
    search,
    page = 1,
    limit = 100,
    includeAutoStoreInFromConsume = false,
    pendingStoreInQueue = false,
    permission = {},
  } = options;

  const { enrichAndSummarizePage = null } = deps;
  const values = [];
  let i = 1;
  const conditions = ["r.isdel = false"];

  if (permission?.can_view_days > 0) {
    conditions.push(`r.datec >= CURRENT_DATE - INTERVAL '${permission.can_view_days - 1} days'`);
  }

  if (pendingStoreInQueue) {
    conditions.push(
      `r.isapp = true AND r.stage = '${IPR_STAGE.PENDING_STORE_IN}' AND (r.type IN (${CONSUME_DB_TYPES_SQL}, '${IPR_TYPE.RETURN}') OR ${REJECTION_STORE_IN_PENDING_SQL})`
    );
  } else if (!includeAutoStoreInFromConsume) {
    conditions.push(
      `NOT (r.type = '${IPR_TYPE.RETURN}' AND COALESCE(r.remark, '') LIKE '${AUTO_STORE_IN_FROM_CONSUME_PREFIX}%')`
    );
  }

  if (filters.request_type && filters.request_type !== "all") {
    conditions.push(sqlRequestTypeFilter(filters.request_type));
  }
  if (filters.type && filters.type !== "all") {
    const t = String(filters.type).trim().toLowerCase();
    if (t === IPR_TYPE.RETURN || t === IPR_REQUEST_TYPE.STORE_IN) {
      conditions.push(
        `(r.type = '${IPR_TYPE.RETURN}' OR (r.type IN (${CONSUME_DB_TYPES_SQL}) AND r.stage IN ('${IPR_STAGE.PENDING_STORE_IN}', '${IPR_STAGE.STORE_IN_DONE}')))`
      );
    } else if (t === IPR_TYPE.CONSUME) {
      conditions.push(
        `r.type IN (${CONSUME_DB_TYPES_SQL}) AND COALESCE(r.stage, '') NOT IN ('${IPR_STAGE.PENDING_STORE_IN}', '${IPR_STAGE.STORE_IN_DONE}')`
      );
    } else if (t === IPR_TYPE.REASSIGN) {
      conditions.push(tabularReassignFilter());
    } else {
      values.push(t);
      conditions.push(`r.type = $${i++}`);
    }
  }
  if (filters.approved !== undefined && filters.approved !== null && filters.approved !== "") {
    values.push(filters.approved === true || filters.approved === "true");
    conditions.push(`r.isapp = $${i++}`);
  }
  if (filters.downstream || filters.stage) {
    values.push(String(filters.downstream || filters.stage));
    conditions.push(`r.stage = $${i++}`);
  }
  if (filters.from_date) {
    values.push(filters.from_date);
    conditions.push(`r.datec >= $${i++}`);
  }
  if (filters.to_date) {
    values.push(filters.to_date);
    conditions.push(`r.datec <= $${i++}`);
  }

  if (search) {
    values.push(`%${search}%`);
    const idx = i++;
    conditions.push(`(
      COALESCE(r.reason,'') ILIKE $${idx} OR
      COALESCE(r.remark,'') ILIKE $${idx} OR
      COALESCE(r.mrn_uid,'') ILIKE $${idx} OR
      COALESCE(r.jc,'') ILIKE $${idx} OR
      COALESCE(r.machine,'') ILIKE $${idx} OR
      COALESCE(r.rjc,'') ILIKE $${idx} OR
      COALESCE(r.coilno,'') ILIKE $${idx} OR
      COALESCE(r.coils::text,'') ILIKE $${idx} OR
      COALESCE(r.type,'') ILIKE $${idx} OR
      COALESCE(r.stage,'') ILIKE $${idx} OR
      COALESCE(r.userc,'') ILIKE $${idx} OR
      r.docno::text ILIKE $${idx}
    )`);
  }

  const where = `WHERE ${conditions.join(" AND ")}`;
  const countRes = await dbQuery(`SELECT COUNT(*)::int AS count FROM ${TABLE} r ${where}`, values);
  const total = Number(countRes[0]?.count || 0);
  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.min(1000, Math.max(1, Number(limit) || 100));
  const offset = (safePage - 1) * safeLimit;

  const rows = await dbQuery(
    `SELECT r.*,
            r.userc AS created_by_name,
            r.usere AS updated_by_name,
            r.usera AS approved_by_name
     FROM ${TABLE} r
     ${where}
     ORDER BY COALESCE(r.datec, r.datea) DESC NULLS LAST, r.docno DESC
     LIMIT $${i++} OFFSET $${i}`,
    [...values, safeLimit, offset]
  );

  const pageRows = (rows || []).map((r) => foldTabularDbRows([r]));

  const mode = pendingStoreInQueue ? "detail" : "list";
  const data = enrichAndSummarizePage
    ? await enrichAndSummarizePage(pageRows, { mode })
    : [];

  return {
    data,
    total,
    page: safePage,
    limit: safeLimit,
    totalPages: Math.ceil(total / safeLimit),
  };
}
