/**
 * Live tray core — ims_tray_master qty/stamp + scan + PE join SQL.
 * Used by Bin Manage register and Production Entry bin sync.
 */
import dbQuery, { withTransaction } from "../../../../../config/db/db.js";
import { ENGINEERING_TABLES as E, IMS_TABLES, PRODUCTION_TABLES as T } from "../../../../../config/db/dbTables.js";
import { BIN_TYPE_SQL } from "../../../../ims/modules/tray/config/trayTypes.js";
import { normalizeTrayScanCode } from "../../../../ims/modules/tray/utils/trayScanParse.js";
import { canonicalCode, getImsMapsSafe } from "../../../../ims/lib/utils/erp-api/lookup/imsLookup.js";

export const TM = IMS_TABLES.TRAY_MASTER;
export const TYPES = new Set(["assign", "transfer", "relieve", "location"]);
export const LOG_TYPES = new Set(["assign", "transfer", "relieve", "location", "delete"]);
export const LOG_SOURCES = new Set(["bin_manage", "production_entry"]);
export const MODES = new Set(["partial", "full"]);

export function httpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

export const binCode = (v) => String(v ?? "").trim().toUpperCase();
export const binId = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
};
export const jcKey = (v) => {
  const s = String(v ?? "").trim();
  return s || null;
};
export const numQty = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

export const resolveInBin = (input) => binId(input?.inbin ?? input?.start_bin);
export const resolveOutBin = (input) => binId(input?.outbin ?? input?.end_bin);
export const resolveDocno = (v) => {
  const n = Number(v?.docno ?? v?.id ?? v);
  return Number.isFinite(n) && n > 0 ? n : null;
};
export const resolveRemark = (input) => {
  if (input?.note !== undefined) return String(input.note || "").trim() || null;
  if (input?.remark !== undefined) return String(input.remark || "").trim() || null;
  return null;
};
export const resolveLocid = (input, bin) => {
  if (input?.locid != null) return Number(input.locid);
  if (input?.lid != null) return Number(input.lid);
  if (bin?.locid != null) return Number(bin.locid);
  return null;
};

/** Link keys → register columns (maccode · bindocno). */
export function linkMeta(input = {}) {
  const out = {};
  const source = String(input.source || "").trim();
  const docno = Number(input.docno);
  if (source === "prod_entry" && Number.isFinite(docno) && docno > 0) {
    out.bindocno = docno;
    out.source = source;
    out.docno = docno;
  } else if (Number.isFinite(docno) && docno > 0) {
    out.docno = docno;
    if (source) out.source = source;
  }
  const machine = Number(input.machine);
  if (Number.isFinite(machine) && machine > 0) out.maccode = machine;
  const stage = Number(input.stage);
  if (Number.isFinite(stage) && stage > 0) out.stage = stage;
  return out;
}

/**
 * Live tray stamp — who last put qty/JC on the bin.
 * entrytype: production | assign | transfer | relieve | location
 * ref: Production Entry docno, or Bin Manage register docno
 */
export function resolveLiveStamp(input = {}, type = null, registerDocno = null) {
  const link = linkMeta(input);
  if (link.source === "prod_entry" && Number(link.docno) > 0) {
    return { entrytype: "production", ref: String(link.docno) };
  }
  const t = String(type || "").trim().toLowerCase();
  const entrytype = TYPES.has(t) ? t : null;
  const rd = Number(registerDocno);
  return {
    entrytype,
    ref: Number.isFinite(rd) && rd > 0 ? String(rd) : null,
  };
}

/**
 * Tray stamp for picker run/next.
 * - assign / production / relieve → ref = current PE docno
 * - transfer → entrytype stays "transfer"; ref = parent PE on from-bin
 *   (main production entry that first put qty on the tray). Physical type (OK) untouched.
 *   Fallback: other.ref → current PE if from-bin has no parent yet.
 */
export function peStamp(entrytype, bin, pe, other = null) {
  const kind = String(entrytype || "").trim().toLowerCase();
  if (kind === "transfer") {
    const parent = String(bin?.ref || "").trim() || String(other?.ref || "").trim() || (Number(pe) > 0 ? String(Number(pe)) : null);
    return { entrytype: "transfer", ref: parent };
  }
  if (Number(pe) > 0) {
    return { entrytype, ref: String(Number(pe)) };
  }
  const ref =
    String(bin?.ref || "").trim() ||
    String(other?.ref || "").trim() ||
    null;
  return { entrytype, ref };
}


export const ACTIVE_BIN = `COALESCE(LOWER(TRIM(t.status)), 'active') = 'active'
  AND UPPER(TRIM(COALESCE(t.type, ''))) IN ${BIN_TYPE_SQL}`;

export async function loadBinById(id, { forUpdate = false, client = null } = {}) {
  const key = binId(id);
  if (!key) return null;
  const lock = forUpdate ? " FOR UPDATE" : "";
  const sql = `SELECT t.id, t.code, t.type, t.status, t.pjobcardno, t.entrytype, t.ref, t.aqty, t.mqty, t.locid, t.box_uid
     FROM ${TM} t
     WHERE t.id = $1 AND ${ACTIVE_BIN}${lock}`;
  if (client?.query) {
    const { rows } = await client.query(sql, [key]);
    return rows[0] || null;
  }
  const [row] = await dbQuery(sql, [key]);
  return row || null;
}

export async function loadBinByCode(code, { forUpdate = false, client = null } = {}) {
  const key = binCode(code);
  if (!key) return null;
  const lock = forUpdate ? " FOR UPDATE" : "";
  const sql = `SELECT t.id, t.code, t.type, t.status, t.pjobcardno, t.entrytype, t.ref, t.aqty, t.mqty, t.locid, t.box_uid
     FROM ${TM} t
     WHERE UPPER(TRIM(t.code)) = $1 AND ${ACTIVE_BIN}${lock}`;
  if (client?.query) {
    const { rows } = await client.query(sql, [key]);
    return rows[0] || null;
  }
  const [row] = await dbQuery(sql, [key]);
  return row || null;
}

/* ─── Bin entries ───────────────────────────────────────────────────────────
 * setBinLive notes how much came in (aqty) / went out (mqty) of each bin in the current transaction.
 * insertBinTxLog then stores one log row per changed bin, with the event's type / ref / JC.
 * Only the entries are stored (no balance).
 * NOW() is fixed inside a PostgreSQL transaction, so entries left by another (failed) transaction
 * on the same pooled connection are never mixed in.
 */
const pendingEntries = new WeakMap(); // client → [{ txAt, bindocno, bincode, aqty, mqty }]

const toNum = (v) => Number(v) || 0;

/** Remember one bin change; several changes to the same bin in one transaction add up. */
function rememberBinEntry(client, entry) {
  const entries = (pendingEntries.get(client) || []).filter((e) => e.txAt === entry.txAt);
  const same = entries.find((e) => e.bindocno === entry.bindocno);
  if (same) {
    same.aqty += entry.aqty;
    same.mqty += entry.mqty;
  } else {
    entries.push(entry);
  }
  pendingEntries.set(client, entries);
}

/** Take (and clear) the bin entries of the current transaction. */
async function takeBinEntries(client) {
  const entries = pendingEntries.get(client);
  if (!entries?.length) return [];
  pendingEntries.delete(client);
  const { rows } = await client.query("SELECT NOW()::text AS tx_at");
  return entries.filter((e) => e.txAt === rows[0].tx_at);
}

/**
 * Append-only log — never edited/deleted.
 * Bins changed in this transaction → one row per bin with its aqty (in) / mqty (out).
 * No bin change (e.g. delete of a register row) → one event row, as before.
 */
export async function insertBinTxLog(client, row = {}) {
  const q = client?.query ? client.query.bind(client) : dbQuery;
  const type = String(row.type || "assign").toLowerCase();
  const source = LOG_SOURCES.has(String(row.source || "").toLowerCase())
    ? String(row.source).toLowerCase()
    : "bin_manage";
  const sourceref = row.sourceref ?? row.source_ref;
  const event = [
    LOG_TYPES.has(type) ? type : "assign",
    source,
    sourceref != null && Number(sourceref) > 0 ? Number(sourceref) : null,
    row.pjobcardno || null,
    row.startcode || row.start_code || row._startCode || null,
    row.endcode || row.end_code || row._endCode || null,
    row.note || null,
    row.actor || row.userc || null,
  ];
  const entries = client?.query ? await takeBinEntries(client) : [];
  const rowsToInsert = entries.length ? entries : [null]; // null = event row without a bin entry
  const values = [];
  const tuples = rowsToInsert.map((e) => {
    const params = [...event, e?.bindocno ?? null, e?.bincode ?? null, e?.aqty ?? null, e?.mqty ?? null];
    const placeholders = params.map((_, k) => "$" + (values.length + k + 1));
    values.push(...params);
    return `(${placeholders.join(", ")}, NOW())`;
  });
  const { rows } = await q(
    `INSERT INTO ${T.BIN_TRANSACTION_LOG} (
       type, source, sourceref, pjobcardno, startcode, endcode, note, userc,
       bindocno, bincode, aqty, mqty, datec
     ) VALUES ${tuples.join(", ")}
     RETURNING docno, type, source, sourceref, pjobcardno, startcode, endcode, note, userc, datec,
               bindocno, bincode, aqty, mqty`,
    values
  );
  return rows[0] || null;
}


export function liveBal(bin) {
  const a = Number(bin?.aqty) || 0;
  const m = Number(bin?.mqty) || 0;
  return Math.max(0, a - m);
}

/**
 * Live ledger write (one round-trip).
 * - clear: wipe JC + aqty/mqty + entrytype/ref
 * - link: set JC/stamp only (setup, no qty)
 * - add: aqty += n   (stock in)
 * - minus: mqty += n (stock out — transfer / relieve)
 * - subAqty / subMqty: undo add / undo minus
 *
 * Keep aqty + mqty as a proper track (live = aqty − mqty).
 * Transfer never clears the from-bin. Clear only when clearOnZero (relieve)
 * and live hits 0 — then wipe aqty/mqty/ref/entrytype/JC.
 */
export async function setBinLive(
  client,
  {
    id,
    pjobcardno,
    locid,
    actor,
    clear = false,
    link = false,
    add,
    minus,
    subAqty,
    subMqty,
    entrytype,
    ref,
    clearOnZero = false,
  }
) {
  const q = client.query.bind(client);
  // Values before this change → this bin's entry = after − before (in / out).
  const { rows: beforeRows } = await q(`SELECT code, COALESCE(aqty, 0) AS aqty, COALESCE(mqty, 0) AS mqty, NOW()::text AS tx_at FROM ${TM} WHERE id = $1`, [id]);
  const before = beforeRows[0] || { aqty: 0, mqty: 0 };
  const noteEntry = (aqty, mqty) =>
    rememberBinEntry(client, { txAt: before.tx_at, bindocno: Number(id), bincode: before.code || null, aqty, mqty });

  if (clear) {
    await q(
      `UPDATE ${TM}
       SET pjobcardno = NULL, aqty = NULL, mqty = NULL, entrytype = NULL, ref = NULL,
           updated_by = $2, updated_at = NOW()
       WHERE id = $1`,
      [id, actor]
    );
    // Wipe: any stock still on the bin goes out.
    noteEntry(0, Math.max(0, toNum(before.aqty) - toNum(before.mqty)));
    return { bal: 0, cleared: true };
  }

  const sets = ["updated_by = $2", "updated_at = NOW()"];
  const params = [id, actor];
  let i = 3;

  if (pjobcardno !== undefined) {
    sets.push(`pjobcardno = COALESCE($${i++}, pjobcardno)`);
    params.push(pjobcardno || null);
  }
  if (locid !== undefined) {
    sets.push(`locid = COALESCE($${i++}, locid)`);
    params.push(locid ?? null);
  }
  if (entrytype !== undefined) {
    sets.push(`entrytype = $${i++}`);
    params.push(entrytype);
  }
  if (ref !== undefined) {
    sets.push(`ref = $${i++}`);
    params.push(ref);
  }

  const addN = add != null ? Math.max(0, Number(add) || 0) : null;
  const minusN = minus != null ? Math.max(0, Number(minus) || 0) : null;
  const subAN = subAqty != null ? Math.max(0, Number(subAqty) || 0) : null;
  const subMN = subMqty != null ? Math.max(0, Number(subMqty) || 0) : null;
  const qtyTouched = (addN != null && addN > 0) || (minusN != null && minusN > 0) || (subAN != null && subAN > 0) || (subMN != null && subMN > 0);

  if (addN != null && addN > 0) {
    sets.push(`aqty = COALESCE(aqty, 0) + $${i++}`);
    params.push(addN);
  }
  if (minusN != null && minusN > 0) {
    sets.push(`mqty = COALESCE(mqty, 0) + $${i++}`);
    params.push(minusN);
  }
  if (subAN != null && subAN > 0) {
    sets.push(`aqty = GREATEST(0, COALESCE(aqty, 0) - $${i++})`);
    params.push(subAN);
  }
  if (subMN != null && subMN > 0) {
    sets.push(`mqty = GREATEST(0, COALESCE(mqty, 0) - $${i++})`);
    params.push(subMN);
  }

  if (!link && !qtyTouched && pjobcardno === undefined && entrytype === undefined && ref === undefined && locid === undefined) {
    return { bal: null, cleared: false };
  }

  const { rows } = await q(
    `UPDATE ${TM} SET ${sets.join(", ")}
     WHERE id = $1
     RETURNING COALESCE(aqty, 0) AS aqty, COALESCE(mqty, 0) AS mqty, pjobcardno`,
    params
  );
  const row = rows[0] || {};
  const bal = Math.max(0, (Number(row.aqty) || 0) - (Number(row.mqty) || 0));
  noteEntry(toNum(row.aqty) - toNum(before.aqty), toNum(row.mqty) - toNum(before.mqty));

  // Relieve only: when live hits 0, wipe stamp so bin is free again.
  if (clearOnZero && qtyTouched && bal <= 0) {
    await q(
      `UPDATE ${TM}
       SET pjobcardno = NULL, aqty = NULL, mqty = NULL, entrytype = NULL, ref = NULL,
           updated_by = $2, updated_at = NOW()
       WHERE id = $1`,
      [id, actor]
    );
    return { bal: 0, cleared: true };
  }

  return { bal, cleared: false };
}

/** True when tray was wiped (no JC / no aqty ledger). */
export function trayIsCleared(bin) {
  return !jcKey(bin?.pjobcardno) && !(Number(bin?.aqty) > 0);
}

/** Scan / lookup a PRD bin — accepts plain code, id, or tray/bin QR payload. */
export async function scanBin(raw) {
  const key = normalizeTrayScanCode(raw) || binCode(raw);
  if (!key) throw httpError(400, "Invalid bin scan.");
  const bin = /^\d+$/.test(key) ? await loadBinById(key) : await loadBinByCode(key);
  if (!bin) throw httpError(404, "Bin not found. Use an active Production bin.");
  const aqty = Number(bin.aqty) || 0;
  const mqty = Number(bin.mqty) || 0;
  const qty = liveBal(bin);
  const locid = bin.locid != null ? Number(bin.locid) : null;
  return {
    id: Number(bin.id),
    code: bin.code,
    type: bin.type,
    pjobcardno: bin.pjobcardno || null,
    entrytype: bin.entrytype ? String(bin.entrytype).trim() : null,
    ref: bin.ref != null && String(bin.ref).trim() ? String(bin.ref).trim() : null,
    aqty,
    mqty,
    qty,
    locid,
    lid: locid,
    occupied: Boolean(bin.pjobcardno) || qty > 0,
  };
}

/** Live stock = aqty − mqty */
export const BIN_LIVE_QTY = `GREATEST(COALESCE(t.aqty, 0) - COALESCE(t.mqty, 0), 0)`;
export const BIN_OCCUPIED = `(NULLIF(TRIM(COALESCE(t.pjobcardno, '')), '') IS NOT NULL OR ${BIN_LIVE_QTY} > 0)`;
export const BIN_VACANT = `(NULLIF(TRIM(COALESCE(t.pjobcardno, '')), '') IS NULL AND ${BIN_LIVE_QTY} = 0)`;
/** Natural code order: PRD_A_1, PRD_A_2 … PRD_A_10 (not 1, 10, 2). */
export const CODE_NATURAL_ORDER = `regexp_replace(COALESCE(t.code, ''), '[0-9]+$', ''),
  COALESCE(NULLIF(substring(COALESCE(t.code, '') from '[0-9]+$'), '')::bigint, 0),
  t.code ASC NULLS LAST, t.id ASC`;
export const cmpBinCode = (a, b) => String(a || "").localeCompare(String(b || ""), undefined, { numeric: true, sensitivity: "base" });
/** Live JC linked, qty still 0 — waiting for production entry (not register rows). */
export const BIN_PENDING_LIVE = `NULLIF(TRIM(COALESCE(t.pjobcardno, '')), '') IS NOT NULL AND ${BIN_LIVE_QTY} = 0`;

export const POOL_FILTERS = new Set(["all", "vacant", "occupied"]);

/**
 * Live tray ↔ PE run/next:
 * 1) Prefer tray.ref → PE.docno (production / transfer stamp)
 * 2) Else latest PE for same JC (covers missing/bad entrytype|ref on transfer bins)
 */
export const LIVE_PE_JOINS = `
     LEFT JOIN LATERAL (
       SELECT pe.rproc, pe.nproc, pe.rstage
       FROM ${T.ENTRY} pe
       WHERE NULLIF(TRIM(COALESCE(t.pjobcardno, '')), '') IS NOT NULL
         AND (
           (TRIM(COALESCE(t.ref, '')) ~ '^[0-9]+$' AND pe.docno = TRIM(t.ref)::int)
           OR TRIM(COALESCE(pe.pjobcardno, '')) = TRIM(t.pjobcardno)
         )
       ORDER BY
         CASE
           WHEN TRIM(COALESCE(t.ref, '')) ~ '^[0-9]+$' AND pe.docno = TRIM(t.ref)::int THEN 0
           ELSE 1
         END,
         pe.docno DESC
       LIMIT 1
     ) e ON TRUE
     LEFT JOIN ${E.PROCESS_MASTER} rp ON rp.proccode = e.rproc
     LEFT JOIN ${E.PROCESS_MASTER} np ON np.proccode = e.nproc`;

export const LIVE_PE_SELECT = `e.rproc AS run_proc, rp.procname AS run_proc_name,
            e.nproc AS next_proc, np.procname AS next_proc_name, e.rstage AS run_stage`;

export function mapTrayPoolRow(r) {
  const aqty = Number(r.aqty) || 0;
  const mqty = Number(r.mqty) || 0;
  const qty = Math.max(0, aqty - mqty);
  const locid = r.locid != null ? Number(r.locid) : null;
  return {
    id: Number(r.id),
    code: r.code,
    pjobcardno: r.pjobcardno || null,
    entrytype: r.entrytype ? String(r.entrytype).trim() : null,
    ref: r.ref != null && String(r.ref).trim() ? String(r.ref).trim() : null,
    aqty,
    mqty,
    qty,
    locid,
    lid: locid,
    location_no: r.location_no ? String(r.location_no).trim() : null,
    ...peJoinFields(r),
    ...(r.pending != null ? { pending: r.pending } : {}),
    ...(r.occupied != null ? { occupied: r.occupied === true || r.occupied === "t" } : {}),
  };
}


/** Display kg = gweight × qty (no RM issue %). */
export function binQtyKg(gweight, qty) {
  const kg = Number(gweight) * Number(qty);
  if (!(kg > 0) || !Number.isFinite(kg)) return null;
  return Math.round(kg * 1000) / 1000;
}

/** JC itemdcode → { gweight, itemdcode, item_code } from IMS map. */
export function metaFromItemMap(itemMap, rawDcode) {
  if (rawDcode == null) return { gweight: null, itemdcode: null, item_code: null };
  const dcode = Number(rawDcode) > 0 ? Number(rawDcode) : rawDcode;
  const info = itemMap?.get?.(canonicalCode(dcode)) || {};
  const w = Number(info.gweight);
  return {
    gweight: Number.isFinite(w) && w > 0 ? w : null,
    itemdcode: dcode,
    item_code: info.item_code ? String(info.item_code).trim() : String(dcode),
  };
}

/** Item master gweight for a JC (per-pc kg). */
export async function itemGweightForJc(jc) {
  if (!jc) return null;
  try {
    const rows = await dbQuery(
      `SELECT itemdcode FROM ${T.JC}
       WHERE pjobcardno = $1 AND COALESCE(is_deleted, false) = false
       ORDER BY docno DESC LIMIT 1`,
      [jc],
    );
    const { itemMap } = await getImsMapsSafe();
    return metaFromItemMap(itemMap, rows?.[0]?.itemdcode).gweight;
  } catch {
    return null;
  }
}

/** Attach item_code / gweight / kg from JC item (same formula as PE). */
export async function withJcQtyKg(rows = []) {
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) return list;
  const jcs = [...new Set(list.map((r) => String(r?.pjobcardno || "").trim()).filter(Boolean))];
  const metaByJc = new Map();
  if (jcs.length) {
    try {
      const jcRows = await dbQuery(
        `SELECT DISTINCT ON (pjobcardno) pjobcardno, itemdcode FROM ${T.JC}
         WHERE pjobcardno = ANY($1::text[]) AND COALESCE(is_deleted, false) = false
         ORDER BY pjobcardno, docno DESC`,
        [jcs],
      );
      const { itemMap } = await getImsMapsSafe();
      for (const row of jcRows || []) {
        metaByJc.set(String(row.pjobcardno || "").trim(), metaFromItemMap(itemMap, row.itemdcode));
      }
    } catch {
      /* leave empty — rows get null item/kg */
    }
  }
  return list.map((r) => {
    const meta = metaByJc.get(String(r?.pjobcardno || "").trim()) || {};
    const gweight = meta.gweight ?? null;
    const qty = Number(r?.qty) || 0;
    const kg = binQtyKg(gweight, qty);
    const hasLive = r?.aqty != null && r?.mqty != null;
    return {
      ...r,
      gweight,
      kg,
      itemdcode: meta.itemdcode ?? null,
      item_code: meta.item_code ?? null,
      qty_tip: hasLive ? `aqty − mqty → ${Number(r.aqty) || 0} − ${Number(r.mqty) || 0} = ${qty}` : null,
      kg_tip: kg != null ? `gweight × qty → ${gweight} × ${qty} = ${kg} kg` : null,
    };
  });
}

/** PE join fields on register row (run / next process names; run stage when the PE has one). */
export function peJoinFields(r = {}) {
  const run = Number(r.run_proc);
  const next = Number(r.next_proc);
  const runStage = Number(r.run_stage);
  return {
    run_proc: run > 0 ? run : null,
    run_proc_name: r.run_proc_name ? String(r.run_proc_name).trim() : null,
    next_proc: next > 0 ? next : null,
    next_proc_name: r.next_proc_name ? String(r.next_proc_name).trim() : null,
    run_stage: runStage > 0 ? runStage : null,
  };
}

export function jcNorm(v) {
  return String(v ?? "")
    .trim()
    .replace(/^JC[\s\-]*/i, "")
    .toUpperCase();
}

export function trayQtyFromRow(row) {
  if (row?.qty != null) return Math.max(0, Number(row.qty) || 0);
  return Math.max(0, (Number(row?.aqty) || 0) - (Number(row?.mqty) || 0));
}
