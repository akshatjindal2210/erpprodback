import dbQuery, { withTransaction } from "../../../../../config/db/db.js";
import { ENGINEERING_TABLES as E, IMS_TABLES, PRODUCTION_TABLES as T } from "../../../../../config/db/dbTables.js";
import { BIN_TYPE_SQL } from "../../../../ims/modules/tray/config/trayTypes.js";
import { normalizeTrayScanCode } from "../../../../ims/modules/tray/utils/trayScanParse.js";
import { canonicalCode, getImsMapsSafe } from "../../../../ims/lib/utils/erp-api/lookup/imsLookup.js";

const TM = IMS_TABLES.TRAY_MASTER;
const TYPES = new Set(["assign", "transfer", "relieve", "location"]);
const LOG_TYPES = new Set(["assign", "transfer", "relieve", "location", "delete"]);
const LOG_SOURCES = new Set(["bin_manage", "production_entry"]);
const MODES = new Set(["partial", "full"]);

function httpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

const binCode = (v) => String(v ?? "").trim().toUpperCase();
const binId = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
};
const jcKey = (v) => {
  const s = String(v ?? "").trim();
  return s || null;
};
const numQty = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const resolveInBin = (input) => binId(input?.inbin ?? input?.start_bin);
const resolveOutBin = (input) => binId(input?.outbin ?? input?.end_bin);
const resolveDocno = (v) => {
  const n = Number(v?.docno ?? v?.id ?? v);
  return Number.isFinite(n) && n > 0 ? n : null;
};
const resolveRemark = (input) => {
  if (input?.note !== undefined) return String(input.note || "").trim() || null;
  if (input?.remark !== undefined) return String(input.remark || "").trim() || null;
  return null;
};
const resolveLocid = (input, bin) => {
  if (input?.locid != null) return Number(input.locid);
  if (input?.lid != null) return Number(input.lid);
  if (bin?.locid != null) return Number(bin.locid);
  return null;
};

/** Link keys → register columns (maccode · bindocno). */
function linkMeta(input = {}) {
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
function resolveLiveStamp(input = {}, type = null, registerDocno = null) {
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
 * PE → tray: always entrytype=production.
 * Keep first PE docno in `ref` (do not overwrite with later entry id).
 */
function productionStampForBin(bin, pe) {
  const peRef = Number(pe) > 0 ? String(Number(pe)) : null;
  const curType = String(bin?.entrytype || "").toLowerCase();
  const curRef = String(bin?.ref || "").trim() || null;
  if (curType === "production" && curRef) {
    return { entrytype: "production", ref: curRef };
  }
  return { entrytype: "production", ref: peRef };
}

function isSetupRow(row) {
  if (!row || String(row.type || "").toLowerCase() !== "assign") return false;
  if (Number(row.qty) > 0) return false;
  if (row.maccode != null && Number(row.maccode) > 0) return true;
  const note = String(row.note || "");
  return /\[setup\]/i.test(note) || /\bsetup\b/i.test(note);
}

function inferBinRole(row) {
  const ins = row.inbin != null ? Number(row.inbin) : null;
  const outs = row.outbin != null ? Number(row.outbin) : null;
  if (ins > 0 && outs > 0) return "mid";
  if (ins > 0 && !(outs > 0)) return "end";
  if (outs > 0 && !(ins > 0)) return "start";
  return null;
}

function buildSynthesizedData(r, { startCode = null, endCode = null, locationNo = null, locid = null } = {}) {
  const setup = isSetupRow(r);
  const bin_role = inferBinRole(r);
  const note = String(r.note || "");
  const data = {};
  if (startCode) data.start_code = startCode;
  if (endCode) {
    data.end_code = endCode;
    data.code = endCode;
  } else if (startCode) {
    data.code = startCode;
  }
  if (r.maccode != null && Number(r.maccode) > 0) data.machine = Number(r.maccode);
  if (setup) data.setup = true;
  if (bin_role) data.bin_role = bin_role;
  const lidVal = locid != null ? Number(locid) : null;
  if (lidVal > 0) {
    data.lid = lidVal;
    data.locid = lidVal;
  }
  if (locationNo) data.location_no = locationNo;
  if (r.bindocno != null && Number(r.bindocno) > 0) {
    data.docno = Number(r.bindocno);
    data.source = "prod_entry";
  } else if (r.docno != null) {
    const d = linkMeta({ docno: r.docno, source: r.source });
    if (d.docno) data.docno = d.docno;
    if (d.source) data.source = d.source;
  }
  if (/\[batch\]/i.test(note)) data.batch = true;
  return data;
}

function withRegisterAliases(r, join = {}) {
  if (!r) return r;
  const docno = Number(r.docno);
  const data = buildSynthesizedData(r, join);
  return {
    ...r,
    docno,
    id: docno,
    inbin: r.inbin != null ? Number(r.inbin) : null,
    outbin: r.outbin != null ? Number(r.outbin) : null,
    start_bin: r.inbin != null ? Number(r.inbin) : null,
    end_bin: r.outbin != null ? Number(r.outbin) : null,
    note: r.note ?? null,
    remark: remarkForDisplay(r.note),
    datec: r.datec ?? null,
    created_at: r.datec ?? null,
    userc: r.userc ?? null,
    created_by: r.userc ?? null,
    datee: r.datee ?? null,
    updated_at: r.datee ?? null,
    usere: r.usere ?? null,
    updated_by: r.usere ?? null,
    maccode: r.maccode != null ? Number(r.maccode) : null,
    bindocno: r.bindocno != null ? Number(r.bindocno) : null,
    qty: r.qty != null ? Number(r.qty) : null,
    pjobcardno: r.pjobcardno ?? null,
    location_no: join.locationNo ?? data.location_no ?? null,
    data,
    ...(join.extra || {}),
  };
}

/** Persist remark as user typed — no [batch] prefix. Optional [setup] tag only when needed. */
function noteWithMarkers({ remark, setup, maccode }) {
  let base = String(remark ?? "").trim();
  // Strip legacy [batch] if client re-saves an old note
  base = base.replace(/\[batch\]/gi, "").replace(/\s+/g, " ").trim();
  if (setup && !(maccode > 0)) {
    if (!base) return "[setup]";
    if (/\[setup\]/i.test(base)) return base;
    return `[setup] ${base}`;
  }
  return base || null;
}

/** UI remark = DB note without internal markers. */
function remarkForDisplay(note) {
  const s = String(note ?? "")
    .replace(/\[batch\]/gi, "")
    .replace(/\[setup\]/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  return s || null;
}

/**
 * Process stage → assign columns (never same id in both):
 * - START (first, no prior bin) → outbin only
 * - END (last, nothing after) → inbin only
 * - MID → inbin + outbin (handled in transfer/mid path)
 */
function colsForProcessRole(binRole, id, code) {
  const role = String(binRole || "").trim().toLowerCase();
  const bin = Number(id);
  if (role === "end") {
    return { inbin: bin, outbin: null, codeKey: "start_code", code };
  }
  return { inbin: null, outbin: bin, codeKey: "end_code", code };
}

const ACTIVE_BIN = `COALESCE(LOWER(TRIM(t.status)), 'active') = 'active'
  AND UPPER(TRIM(COALESCE(t.type, ''))) IN ${BIN_TYPE_SQL}`;

async function loadBinById(id, { forUpdate = false, client = null } = {}) {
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

async function loadBinByCode(code, { forUpdate = false, client = null } = {}) {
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

/** Append-only event log — never edited/deleted. */
async function insertBinTxLog(client, row = {}) {
  const q = client?.query ? client.query.bind(client) : dbQuery;
  const type = String(row.type || "assign").toLowerCase();
  const source = LOG_SOURCES.has(String(row.source || "").toLowerCase())
    ? String(row.source).toLowerCase()
    : "bin_manage";
  const qtyRaw = row.qty;
  const qty = qtyRaw != null && Number.isFinite(Number(qtyRaw)) ? Number(qtyRaw) : null;
  const sourceref = row.sourceref ?? row.source_ref;
  const { rows } = await q(
    `INSERT INTO ${T.BIN_TX_LOG} (
       type, source, sourceref, pjobcardno, startcode, endcode, qty, note, userc, datec
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW())
     RETURNING docno, type, source, sourceref, pjobcardno, startcode, endcode, qty, note, userc, datec`,
    [
      LOG_TYPES.has(type) ? type : "assign",
      source,
      sourceref != null && Number(sourceref) > 0 ? Number(sourceref) : null,
      row.pjobcardno || null,
      row.startcode || row.start_code || row._startCode || null,
      row.endcode || row.end_code || row._endCode || null,
      qty,
      row.note || null,
      row.actor || row.userc || null,
    ]
  );
  return rows[0] || null;
}

/** Bin Manage register write → append-only history. */
async function logBinManageTx(client, saved, { qty = null, startCode = null, endCode = null, actor = null } = {}) {
  if (!saved?.docno) return null;
  return insertBinTxLog(client, {
    type: saved.type,
    source: "bin_manage",
    sourceref: saved.docno,
    pjobcardno: saved.pjobcardno,
    startcode: startCode || saved.data?.start_code || null,
    endcode: endCode || saved.data?.end_code || null,
    qty: qty != null ? qty : saved.qty,
    note: saved.note,
    actor: actor || saved.userc,
  });
}

/** Editable Bin Manage register row. */
async function insertRegister(client, row) {
  const q = client?.query ? client.query.bind(client) : dbQuery;
  const { rows } = await q(
    `INSERT INTO ${T.BIN_TX} (
       type, pjobcardno, maccode, bindocno, inbin, outbin,
       qty, note, userc, datec
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW())
     RETURNING docno, type, pjobcardno, maccode, bindocno, inbin, outbin, qty, note,
               userc, datec, usere, datee, datea, usera`,
    [
      row.type,
      row.pjobcardno || null,
      row.maccode != null ? Number(row.maccode) : null,
      row.bindocno != null ? Number(row.bindocno) : null,
      row.inbin != null ? Number(row.inbin) : null,
      row.outbin != null ? Number(row.outbin) : null,
      row.qty,
      row.note || null,
      row.actor || null,
    ]
  );
  return withRegisterAliases(rows[0], {
    startCode: row._startCode || null,
    endCode: row._endCode || null,
    locationNo: row._locationNo || null,
    locid: row._locid ?? null,
  });
}

/** Live stock on tray = aqty (add) − mqty (minus). */
function liveBal(bin) {
  const a = Number(bin?.aqty) || 0;
  const m = Number(bin?.mqty) || 0;
  return Math.max(0, a - m);
}

/**
 * Live ledger write (one round-trip).
 * - clear: wipe JC + aqty/mqty + stamp
 * - link: set JC/stamp only (setup, no qty)
 * - add: aqty += n
 * - minus: mqty += n
 * - subAqty: aqty -= n (true reverse of add — use on PE assign reverse/edit)
 * - subMqty: mqty -= n (true reverse of minus)
 * Auto-clear when live ≤ 0. After qty change, compact to aqty=live, mqty=0 so columns do not balloon.
 */
async function setBinLive(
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
    compact = true,
  }
) {
  const q = client.query.bind(client);
  if (clear) {
    await q(
      `UPDATE ${TM}
       SET pjobcardno = NULL, aqty = NULL, mqty = NULL, entrytype = NULL, ref = NULL,
           updated_by = $2, updated_at = NOW()
       WHERE id = $1`,
      [id, actor]
    );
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
  let bal = Math.max(0, (Number(row.aqty) || 0) - (Number(row.mqty) || 0));

  if (qtyTouched && bal <= 0) {
    await q(
      `UPDATE ${TM}
       SET pjobcardno = NULL, aqty = NULL, mqty = NULL, entrytype = NULL, ref = NULL,
           updated_by = $2, updated_at = NOW()
       WHERE id = $1`,
      [id, actor]
    );
    return { bal: 0, cleared: true };
  }

  // Keep ledger readable: live only on aqty (mqty=0) after PE qty writes.
  if (compact && qtyTouched && bal > 0) {
    const a = Number(row.aqty) || 0;
    const m = Number(row.mqty) || 0;
    if (m !== 0 || a !== bal) {
      await q(
        `UPDATE ${TM}
         SET aqty = $2, mqty = 0, updated_by = $3, updated_at = NOW()
         WHERE id = $1`,
        [id, bal, actor]
      );
    }
  }
  return { bal, cleared: false };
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

/**
 * Assign JC into outbin (legacy end_bin).
 * - Normal: add qty (> 0).
 * - setup: true → link JC (+ optional machine/stage) with no qty move.
 */
export async function assignBin(input = {}) {
  const endId = resolveOutBin(input);
  const jc = jcKey(input.pjobcardno ?? input.jc);
  const setup = input.setup === true || input.setup === 1 || String(input.setup || "").toLowerCase() === "true";
  const q = numQty(input.qty);
  if (!endId) throw httpError(400, "Bin is required.");
  if (!jc) throw httpError(400, "Job card is required.");
  if (!setup && !(q > 0)) throw httpError(400, "Qty must be greater than 0.");

  return withTransaction(async (client) => {
    const bin = await loadBinById(endId, { forUpdate: true, client });
    if (!bin) throw httpError(404, "Bin not found.");
    const curJc = jcKey(bin.pjobcardno);
    const curQty = liveBal(bin);
    if (setup && curJc) {
      throw httpError(409, `Bin ${bin.code} already assigned to JC ${curJc}. Relieve or transfer first.`);
    }
    if (!setup && curJc && curJc !== jc) {
      throw httpError(409, `Bin already holds JC ${curJc}. Relieve or transfer first.`);
    }
    const addQty = setup ? 0 : q;
    const locid = resolveLocid(input, bin);
    const binRole = String(input.bin_role || "start").trim().toLowerCase() || "start";
    const cols = colsForProcessRole(binRole, bin.id, bin.code);
    const link = linkMeta(input);
    const saved = await insertRegister(client, {
      type: "assign",
      inbin: cols.inbin,
      outbin: cols.outbin,
      pjobcardno: jc,
      qty: addQty,
      note: noteWithMarkers({
        remark: resolveRemark(input),
        setup,
        maccode: link.maccode,
      }),
      actor: input.actor,
      maccode: link.maccode ?? null,
      bindocno: link.bindocno ?? null,
      _startCode: cols.codeKey === "start_code" ? bin.code : null,
      _endCode: cols.codeKey === "end_code" ? bin.code : null,
      _locid: locid,
    });
    const stamp = resolveLiveStamp(input, "assign", saved.docno);
    const live = await setBinLive(client, {
      id: bin.id,
      pjobcardno: jc,
      locid,
      actor: input.actor,
      link: setup || !(addQty > 0),
      ...(addQty > 0 ? { add: addQty } : {}),
      ...stamp,
    });
    const bal = live.bal ?? (setup ? curQty : curQty + addQty);
    await logBinManageTx(client, saved, {
      qty: addQty,
      startCode: cols.codeKey === "start_code" ? bin.code : null,
      endCode: cols.codeKey === "end_code" ? bin.code : null,
      actor: input.actor,
    });
    return { ...saved, balance_qty: bal };
  });
}

/** Transfer qty: inbin → outbin. setup: true → link both bins to JC, no qty move. */
export async function transferBin(input = {}) {
  const mode = MODES.has(String(input.mode || "").toLowerCase()) ? String(input.mode).toLowerCase() : "partial";
  const setup = input.setup === true || input.setup === 1 || String(input.setup || "").toLowerCase() === "true";
  const startId = resolveInBin(input);
  const endId = resolveOutBin(input);
  if (!startId || !endId) throw httpError(400, "Start bin and end bin are required.");
  if (startId === endId) throw httpError(400, "Start and end bin must be different.");

  return withTransaction(async (client) => {
    const from = await loadBinById(startId, { forUpdate: true, client });
    if (!from) throw httpError(404, "Start bin not found.");
    const to = await loadBinById(endId, { forUpdate: true, client });
    if (!to) throw httpError(404, "End bin not found.");

    const link = linkMeta(input);

    if (setup) {
      const jc = jcKey(input.pjobcardno ?? input.jc) || jcKey(from.pjobcardno) || jcKey(to.pjobcardno);
      if (!jc) throw httpError(400, "Job card is required.");
      const fromJc = jcKey(from.pjobcardno);
      const toJc = jcKey(to.pjobcardno);
      if (fromJc) throw httpError(409, `Bin ${from.code} already assigned to JC ${fromJc}. Relieve or transfer first.`);
      if (toJc) throw httpError(409, `Bin ${to.code} already assigned to JC ${toJc}. Relieve or transfer first.`);
      const fromQty = liveBal(from);
      const toQty = liveBal(to);
      const saved = await insertRegister(client, {
        type: "transfer",
        inbin: Number(from.id),
        outbin: Number(to.id),
        pjobcardno: jc,
        qty: 0,
        note: resolveRemark(input),
        actor: input.actor,
        maccode: link.maccode ?? null,
        bindocno: link.bindocno ?? null,
        _startCode: from.code,
        _endCode: to.code,
      });
      const stamp = resolveLiveStamp(input, "transfer", saved.docno);
      await setBinLive(client, { id: from.id, pjobcardno: jc, locid: from.locid, actor: input.actor, link: true, ...stamp });
      await setBinLive(client, { id: to.id, pjobcardno: jc, locid: to.locid, actor: input.actor, link: true, ...stamp });
      await logBinManageTx(client, saved, {
        qty: 0,
        startCode: from.code,
        endCode: to.code,
        actor: input.actor,
      });
      return { ...saved, mode: "partial", start_balance: fromQty, end_balance: toQty };
    }

    const fromJc = jcKey(from.pjobcardno) || jcKey(input.pjobcardno ?? input.jc);
    const fromQty = liveBal(from);
    if (!fromJc || !(fromQty > 0)) {
      throw httpError(400, `Start bin ${from.code || ""} has no qty to transfer. Run START first or scan a bin that already has JC qty.`.replace(/\s+/g, " ").trim());
    }

    const moveQty = mode === "full" ? fromQty : numQty(input.qty);
    if (!(moveQty > 0)) throw httpError(400, "Transfer qty must be greater than 0.");
    if (moveQty > fromQty) throw httpError(400, `Only ${fromQty} available on start bin.`);

    const toJc = jcKey(to.pjobcardno);
    if (toJc && toJc !== fromJc) {
      throw httpError(409, `End bin holds JC ${toJc}. Relieve it first.`);
    }

    const saved = await insertRegister(client, {
      type: "transfer",
      inbin: Number(from.id),
      outbin: Number(to.id),
      pjobcardno: fromJc,
      qty: moveQty,
      note: resolveRemark(input),
      actor: input.actor,
      maccode: link.maccode ?? null,
      bindocno: link.bindocno ?? null,
      _startCode: from.code,
      _endCode: to.code,
    });
    const stamp = resolveLiveStamp(input, "transfer", saved.docno);
    const fromLive = await setBinLive(client, { id: from.id, minus: moveQty, actor: input.actor });
    const toLive = await setBinLive(client, {
      id: to.id,
      pjobcardno: fromJc,
      locid: to.locid,
      actor: input.actor,
      add: moveQty,
      ...stamp,
    });
    const endBal = toLive.bal ?? liveBal(to) + moveQty;
    await logBinManageTx(client, saved, {
      qty: moveQty,
      startCode: from.code,
      endCode: to.code,
      actor: input.actor,
    });
    return {
      ...saved,
      mode,
      start_balance: fromLive.bal ?? Math.max(0, fromQty - moveQty),
      end_balance: endBal,
    };
  });
}

/** Relieve — clear JC/qty from outbin (tray_master.id). */
export async function relieveBin(input = {}) {
  const endId = resolveOutBin(input);
  if (!endId) throw httpError(400, "End bin is required.");

  return withTransaction(async (client) => {
    const bin = await loadBinById(endId, { forUpdate: true, client });
    if (!bin) throw httpError(404, "Bin not found.");
    const curJc = jcKey(bin.pjobcardno);
    const curQty = liveBal(bin);
    if (!curJc && !(curQty > 0)) throw httpError(400, "Bin is already empty.");

    const relieveQty = input.qty != null ? numQty(input.qty) : curQty;
    if (!(relieveQty > 0)) throw httpError(400, "Relieve qty must be greater than 0.");
    if (relieveQty > curQty) throw httpError(400, `Only ${curQty} on bin.`);

    const link = linkMeta(input);
    const saved = await insertRegister(client, {
      type: "relieve",
      outbin: Number(bin.id),
      pjobcardno: curJc,
      qty: relieveQty,
      note: resolveRemark(input),
      actor: input.actor,
      maccode: link.maccode ?? null,
      bindocno: link.bindocno ?? null,
      _endCode: bin.code,
    });
    const stamp = resolveLiveStamp(input, "relieve", saved.docno);
    const live = await setBinLive(client, {
      id: bin.id,
      minus: relieveQty,
      actor: input.actor,
      ...(relieveQty < curQty ? stamp : {}),
    });
    const bal = live.bal ?? Math.max(0, curQty - relieveQty);
    await logBinManageTx(client, saved, {
      qty: relieveQty,
      endCode: bin.code,
      actor: input.actor,
    });
    return { ...saved, balance_qty: bal };
  });
}

/** Set outbin locid on tray_master. */
export async function assignBinLocation(input = {}) {
  const endId = resolveOutBin(input);
  const locid = Number(input.locid ?? input.lid);
  if (!endId) throw httpError(400, "End bin is required.");
  if (!(locid > 0)) throw httpError(400, "Location is required.");

  return withTransaction(async (client) => {
    const bin = await loadBinById(endId, { forUpdate: true, client });
    if (!bin) throw httpError(404, "Bin not found.");
    let locationNo = String(input.location_no || "").trim() || null;
    if (!locationNo) {
      const { rows: locRows } = await client.query(
        `SELECT location_no FROM ${IMS_TABLES.LOCATION_MASTER}
         WHERE location_id = $1 LIMIT 1`,
        [locid]
      );
      locationNo = locRows[0]?.location_no ? String(locRows[0].location_no).trim() : null;
    }
    const bal = liveBal(bin);
    const saved = await insertRegister(client, {
      type: "location",
      outbin: Number(bin.id),
      pjobcardno: jcKey(bin.pjobcardno),
      qty: bal,
      note: resolveRemark(input),
      actor: input.actor,
      _endCode: bin.code,
      _locationNo: locationNo,
      _locid: locid,
    });
    // Location only — never touch entrytype / ref / physical type
    await client.query(
      `UPDATE ${TM}
       SET locid = $2, updated_by = $3, updated_at = NOW()
       WHERE id = $1`,
      [bin.id, locid, input.actor]
    );
    await logBinManageTx(client, saved, {
      qty: bal,
      endCode: bin.code,
      actor: input.actor,
    });
    return { ...saved, locid, lid: locid, location_no: locationNo };
  });
}

/**
 * Manage Tray–style batch: many lines, one register row (transaction).
 * types: location | assign (setup) | relieve | transfer
 */
export async function batchBinManage(input = {}) {
  const type = String(input.type || "").trim().toLowerCase();
  if (!TYPES.has(type)) throw httpError(400, "Invalid type.");
  const rawLines = Array.isArray(input.lines) ? input.lines : [];
  if (!rawLines.length) throw httpError(400, "Add at least one line.");

  const jc = jcKey(input.pjobcardno ?? input.jc);
  const link = linkMeta(input);
  const actor = input.actor || null;
  const remark = resolveRemark(input);

  return withTransaction(async (client) => {
    const applied = [];
    const stampedIds = [];
    const preStamp = resolveLiveStamp(input, type);

    for (let i = 0; i < rawLines.length; i++) {
      const line = rawLines[i] || {};
      const n = i + 1;

      if (type === "location") {
        const endId = resolveOutBin(line) ?? binId(line.start_bin);
        const locid = Number(line.locid ?? line.lid);
        if (!endId) throw httpError(400, `Line ${n}: bin required.`);
        if (!(locid > 0)) throw httpError(400, `Line ${n}: location required.`);
        const bin = await loadBinById(endId, { forUpdate: true, client });
        if (!bin) throw httpError(404, `Line ${n}: bin not found.`);
        let locationNo = String(line.location_no || "").trim() || null;
        if (!locationNo) {
          const { rows: locRows } = await client.query(
            `SELECT location_no FROM ${IMS_TABLES.LOCATION_MASTER} WHERE location_id = $1 LIMIT 1`,
            [locid]
          );
          locationNo = locRows[0]?.location_no ? String(locRows[0].location_no).trim() : null;
        }
        // Location only — never touch entrytype / ref / physical type
        await client.query(
          `UPDATE ${TM}
           SET locid = $2, updated_by = $3, updated_at = NOW()
           WHERE id = $1`,
          [bin.id, locid, actor]
        );
        applied.push({
          end_bin: Number(bin.id),
          outbin: Number(bin.id),
          code: bin.code,
          lid: locid,
          locid,
          ...(locationNo ? { location_no: locationNo } : {}),
          pjobcardno: jcKey(bin.pjobcardno),
          qty: liveBal(bin),
        });
        continue;
      }

      if (type === "assign") {
        if (!jc) throw httpError(400, "Job card is required.");
        const startId = resolveInBin(line);
        const endId = resolveOutBin(line) ?? (!startId ? resolveOutBin({ outbin: line.start_bin }) : null);

        if (startId && endId) {
          if (startId === endId) throw httpError(400, `Line ${n}: from and to bin must differ.`);
          const from = await loadBinById(startId, { forUpdate: true, client });
          if (!from) throw httpError(404, `Line ${n}: from bin not found.`);
          const to = await loadBinById(endId, { forUpdate: true, client });
          if (!to) throw httpError(404, `Line ${n}: to bin not found.`);
          const fromJc = jcKey(from.pjobcardno);
          const toJc = jcKey(to.pjobcardno);
          if (fromJc) {
            throw httpError(409, `Line ${n}: bin ${from.code} already assigned to JC ${fromJc}. Relieve or transfer first.`);
          }
          if (toJc) {
            throw httpError(409, `Line ${n}: bin ${to.code} already assigned to JC ${toJc}. Relieve or transfer first.`);
          }
          const fromQty = liveBal(from);
          const toQty = liveBal(to);
          await setBinLive(client, { id: from.id, pjobcardno: jc, locid: from.locid, actor, link: true, ...preStamp });
          await setBinLive(client, { id: to.id, pjobcardno: jc, locid: to.locid, actor, link: true, ...preStamp });
          stampedIds.push(Number(from.id), Number(to.id));
          applied.push({
            start_bin: Number(from.id),
            end_bin: Number(to.id),
            inbin: Number(from.id),
            outbin: Number(to.id),
            start_code: from.code,
            end_code: to.code,
            bin_role: "mid",
            setup: true,
            pjobcardno: jc,
            qty: 0,
          });
          continue;
        }

        const singleId = endId;
        if (!singleId) throw httpError(400, `Line ${n}: bin required.`);
        const bin = await loadBinById(singleId, { forUpdate: true, client });
        if (!bin) throw httpError(404, `Line ${n}: bin not found.`);
        const curJc = jcKey(bin.pjobcardno);
        const curQty = liveBal(bin);
        if (curJc) {
          throw httpError(409, `Line ${n}: bin ${bin.code} already assigned to JC ${curJc}. Relieve or transfer first.`);
        }
        const binRoleRaw = String(line.bin_role || input.bin_role || "start").trim().toLowerCase() || "start";
        const binRole = ["start", "mid", "end"].includes(binRoleRaw) ? binRoleRaw : "start";
        const cols = colsForProcessRole(binRole, bin.id, bin.code);
        await setBinLive(client, {
          id: bin.id,
          pjobcardno: jc,
          locid: bin.locid,
          actor,
          link: true,
          ...preStamp,
        });
        stampedIds.push(Number(bin.id));
        applied.push({
          start_bin: cols.inbin,
          end_bin: cols.outbin,
          inbin: cols.inbin,
          outbin: cols.outbin,
          code: bin.code,
          [cols.codeKey]: bin.code,
          bin_role: binRole,
          setup: true,
          pjobcardno: jc,
          qty: 0,
          balance_qty: curQty,
        });
        continue;
      }

      if (type === "relieve") {
        const endId = resolveOutBin(line);
        if (!endId) throw httpError(400, `Line ${n}: bin required.`);
        const bin = await loadBinById(endId, { forUpdate: true, client });
        if (!bin) throw httpError(404, `Line ${n}: bin not found.`);
        const curJc = jcKey(bin.pjobcardno);
        const curQty = liveBal(bin);
        if (!curJc && !(curQty > 0)) throw httpError(400, `Line ${n}: bin ${bin.code} is already empty.`);
        const relieveQty = line.qty != null ? numQty(line.qty) : curQty;
        if (!(relieveQty > 0)) throw httpError(400, `Line ${n}: relieve qty must be > 0.`);
        if (relieveQty > curQty) throw httpError(400, `Line ${n}: only ${curQty} on ${bin.code}.`);
        const live = await setBinLive(client, {
          id: bin.id,
          minus: relieveQty,
          actor,
          ...(relieveQty < curQty ? preStamp : {}),
        });
        if (!live.cleared) stampedIds.push(Number(bin.id));
        applied.push({
          end_bin: Number(bin.id),
          outbin: Number(bin.id),
          code: bin.code,
          pjobcardno: curJc,
          qty: relieveQty,
          balance_qty: live.bal ?? Math.max(0, curQty - relieveQty),
        });
        continue;
      }

      if (type === "transfer") {
        const startId = resolveInBin(line);
        const endId = resolveOutBin(line);
        const mode = MODES.has(String(line.mode || input.mode || "").toLowerCase())
          ? String(line.mode || input.mode).toLowerCase()
          : "partial";
        if (!startId || !endId) throw httpError(400, `Line ${n}: start and end bin required.`);
        if (startId === endId) throw httpError(400, `Line ${n}: start and end must differ.`);
        const from = await loadBinById(startId, { forUpdate: true, client });
        if (!from) throw httpError(404, `Line ${n}: start bin not found.`);
        const to = await loadBinById(endId, { forUpdate: true, client });
        if (!to) throw httpError(404, `Line ${n}: end bin not found.`);
        const fromJc = jcKey(from.pjobcardno) || jc;
        const fromQty = liveBal(from);
        if (!fromJc || !(fromQty > 0)) {
          throw httpError(400, `Line ${n}: start bin ${from.code} has no qty to transfer.`);
        }
        const moveQty = mode === "full" ? fromQty : numQty(line.qty);
        if (!(moveQty > 0)) throw httpError(400, `Line ${n}: transfer qty required.`);
        if (moveQty > fromQty) throw httpError(400, `Line ${n}: only ${fromQty} on start.`);
        const toJc = jcKey(to.pjobcardno);
        if (toJc && toJc !== fromJc) throw httpError(409, `Line ${n}: end bin holds JC ${toJc}.`);
        const fromLive = await setBinLive(client, { id: from.id, minus: moveQty, actor });
        const toLive = await setBinLive(client, {
          id: to.id,
          pjobcardno: fromJc,
          locid: to.locid,
          actor,
          add: moveQty,
          ...preStamp,
        });
        stampedIds.push(Number(to.id));
        applied.push({
          start_bin: Number(from.id),
          end_bin: Number(to.id),
          inbin: Number(from.id),
          outbin: Number(to.id),
          start_code: from.code,
          end_code: to.code,
          mode,
          pjobcardno: fromJc,
          qty: moveQty,
          start_balance: fromLive.bal ?? Math.max(0, fromQty - moveQty),
          end_balance: toLive.bal ?? liveBal(to) + moveQty,
        });
        continue;
      }

      throw httpError(400, `Line ${n}: unsupported type.`);
    }

    const head = applied[0];
    const headIn = head.inbin != null ? Number(head.inbin) : head.start_bin != null ? Number(head.start_bin) : null;
    const headOut = head.outbin != null ? Number(head.outbin) : head.end_bin != null ? Number(head.end_bin) : null;
    if (!(headIn > 0) && !(headOut > 0)) {
      throw httpError(400, "At least one bin (start or end) is required.");
    }
    const assignRole = String(head.bin_role || input.bin_role || "start").trim().toLowerCase() || "start";
    const startCode =
      head.start_code || (assignRole === "end" && head.code ? head.code : null) || null;
    const endCode =
      head.end_code || (assignRole === "start" && head.code ? head.code : null) || null;
    const batchNote = noteWithMarkers({
      remark,
      setup: type === "assign",
      maccode: link.maccode,
    });
    const saved = await insertRegister(client, {
      type,
      inbin: headIn,
      outbin: headOut,
      pjobcardno: jc || head.pjobcardno || null,
      qty: type === "location" ? head.qty : applied.reduce((s, L) => s + (Number(L.qty) || 0), 0),
      note: batchNote,
      actor,
      maccode: link.maccode ?? null,
      bindocno: link.bindocno ?? null,
      _startCode: startCode,
      _endCode: endCode,
      _locationNo: head.location_no || null,
      _locid: head.locid ?? head.lid ?? null,
    });
    // Location batch already wrote locid only — do not overwrite entrytype/ref.
    const stamp = resolveLiveStamp(input, type, saved.docno);
    const uniqStampIds = [...new Set(stampedIds.filter((id) => Number(id) > 0))];
    if (type !== "location" && uniqStampIds.length && stamp.entrytype) {
      await client.query(
        `UPDATE ${TM}
         SET entrytype = $2, ref = $3, updated_at = NOW()
         WHERE id = ANY($1::int[])`,
        [uniqStampIds, stamp.entrytype, stamp.ref]
      );
    }
    const modeOut = type === "transfer" ? head.mode || input.mode || null : null;
    const batchQty = type === "location" ? head.qty : applied.reduce((s, L) => s + (Number(L.qty) || 0), 0);
    await logBinManageTx(client, saved, {
      qty: batchQty,
      startCode,
      endCode,
      actor,
    });
    return {
      ...saved,
      mode: modeOut,
      line_count: applied.length,
      lines: applied,
      data: {
        ...saved.data,
        batch: true,
        line_count: applied.length,
        lines: applied,
        ...(type === "assign" ? { setup: true, bin_role: assignRole } : {}),
        ...(head.location_no ? { location_no: head.location_no } : {}),
        ...(head.lid != null || head.locid != null ? { lid: head.locid ?? head.lid } : {}),
        ...(head.code ? { code: head.code } : {}),
        ...(startCode ? { start_code: startCode } : {}),
        ...(endCode ? { end_code: endCode } : {}),
        ...(link.maccode ? { machine: link.maccode } : {}),
        ...(link.bindocno ? { docno: link.bindocno, source: "prod_entry" } : {}),
      },
    };
  });
}

export async function listBinManage({ page = 1, limit = 100, type = null, search = null, from_date = null, to_date = null } = {}) {
  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.min(500, Math.max(1, Number(limit) || 100));
  const offset = (safePage - 1) * safeLimit;
  // Register = Bin Manage only (legacy PE ledger rows excluded; new PE writes prod_bin_tx_log).
  const where = ["COALESCE(m.bindocno, 0) = 0"];
  const vals = [];
  let i = 1;

  if (type && TYPES.has(String(type).toLowerCase())) {
    where.push(`m.type = $${i++}`);
    vals.push(String(type).toLowerCase());
  }
  if (from_date) {
    where.push(`m.datec::date >= $${i++}::date`);
    vals.push(from_date);
  }
  if (to_date) {
    where.push(`m.datec::date <= $${i++}::date`);
    vals.push(to_date);
  }
  if (search && String(search).trim()) {
    where.push(
      `(m.pjobcardno ILIKE $${i} OR m.note ILIKE $${i}
        OR sb.code ILIKE $${i} OR eb.code ILIKE $${i}
        OR m.inbin::text ILIKE $${i} OR m.outbin::text ILIKE $${i})`
    );
    vals.push(`%${String(search).trim()}%`);
    i++;
  }

  const locTable = IMS_TABLES.LOCATION_MASTER;
  const rows = await dbQuery(
    `SELECT m.*,
            sb.code AS start_bin_code,
            eb.code AS end_bin_code,
            COALESCE(eb.locid, sb.locid) AS tray_locid,
            loc.location_no,
            e.rproc AS run_proc, rp.procname AS run_proc_name,
            e.nproc AS next_proc, np.procname AS next_proc_name,
            COUNT(*) OVER()::int AS _total
     FROM ${T.BIN_TX} m
     LEFT JOIN ${TM} sb ON sb.id = m.inbin
     LEFT JOIN ${TM} eb ON eb.id = m.outbin
     LEFT JOIN ${locTable} loc ON loc.location_id = COALESCE(eb.locid, sb.locid)
     LEFT JOIN ${T.ENTRY} e ON e.docno = m.bindocno
     LEFT JOIN ${E.PROCESS_MASTER} rp ON rp.proccode = e.rproc
     LEFT JOIN ${E.PROCESS_MASTER} np ON np.proccode = e.nproc
     WHERE ${where.join(" AND ")}
     ORDER BY m.datec DESC, m.docno DESC
     LIMIT $${i++} OFFSET $${i++}`,
    [...vals, safeLimit, offset]
  );
  const total = Number(rows[0]?._total) || 0;
  const mapped = rows.map(
    ({
      _total,
      start_bin_code,
      end_bin_code,
      tray_locid,
      location_no,
      run_proc,
      run_proc_name,
      next_proc,
      next_proc_name,
      ...r
    }) =>
      withRegisterAliases(r, {
        startCode: start_bin_code,
        endCode: end_bin_code,
        locationNo: location_no,
        locid: tray_locid,
        extra: peJoinFields({ run_proc, run_proc_name, next_proc, next_proc_name }),
      })
  );
  const data = await withJcQtyKg(mapped);
  return {
    data,
    total,
    page: safePage,
    limit: safeLimit,
    totalPages: Math.ceil(total / safeLimit) || 0,
  };
}

/** Append-only bin history list (PE + Bin Manage). Journey skips date range (IMS-style). */
export async function listBinTxLog({
  page = 1,
  limit = 100,
  type = null,
  source = null,
  search = null,
  journey = null,
  from_date = null,
  to_date = null,
} = {}) {
  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.min(500, Math.max(1, Number(limit) || 100));
  const offset = (safePage - 1) * safeLimit;
  const where = ["TRUE"];
  const vals = [];
  let i = 1;

  const journeyQ = String(journey || "").trim();
  const journeyMode = Boolean(journeyQ);

  const t = String(type || "").toLowerCase().trim();
  if (t && LOG_TYPES.has(t)) {
    where.push(`l.type = $${i++}`);
    vals.push(t);
  }
  const src = String(source || "").toLowerCase().trim();
  if (src && LOG_SOURCES.has(src)) {
    where.push(`l.source = $${i++}`);
    vals.push(src);
  }
  if (!journeyMode && from_date) {
    where.push(`l.datec::date >= $${i++}::date`);
    vals.push(from_date);
  }
  if (!journeyMode && to_date) {
    where.push(`l.datec::date <= $${i++}::date`);
    vals.push(to_date);
  }
  if (journeyMode) {
    where.push(
      `(l.pjobcardno ILIKE $${i} OR l.note ILIKE $${i} OR l.userc ILIKE $${i}
        OR l.startcode ILIKE $${i} OR l.endcode ILIKE $${i}
        OR l.sourceref::text ILIKE $${i}
        OR CONCAT('PE#', COALESCE(l.sourceref::text, '')) ILIKE $${i})`
    );
    vals.push(`%${journeyQ}%`);
    i++;
  } else if (search && String(search).trim()) {
    where.push(
      `(l.pjobcardno ILIKE $${i} OR l.note ILIKE $${i} OR l.userc ILIKE $${i}
        OR l.startcode ILIKE $${i} OR l.endcode ILIKE $${i}
        OR l.sourceref::text ILIKE $${i})`
    );
    vals.push(`%${String(search).trim()}%`);
    i++;
  }

  const rows = await dbQuery(
    `SELECT l.*, COUNT(*) OVER()::int AS _total
     FROM ${T.BIN_TX_LOG} l
     WHERE ${where.join(" AND ")}
     ORDER BY l.datec DESC, l.docno DESC
     LIMIT $${i++} OFFSET $${i++}`,
    [...vals, safeLimit, offset]
  );
  const total = Number(rows[0]?._total) || 0;
  const data = (rows || []).map(({ _total, ...r }) => {
    const docno = Number(r.docno);
    const startcode = r.startcode || null;
    const endcode = r.endcode || null;
    const sourceref = r.sourceref != null ? Number(r.sourceref) : null;
    return {
      docno,
      id: docno,
      type: r.type,
      source: r.source,
      sourceref,
      pjobcardno: r.pjobcardno ?? null,
      startcode,
      endcode,
      qty: r.qty != null ? Number(r.qty) : null,
      note: r.note ?? null,
      datec: r.datec,
      userc: r.userc,
      created_at: r.datec,
      created_by: r.userc,
      data: { startcode, endcode, source: r.source, sourceref },
    };
  });
  return {
    data,
    total,
    page: safePage,
    limit: safeLimit,
    totalPages: Math.ceil(total / safeLimit) || 0,
  };
}

export async function getBinManage(id) {
  const rowId = resolveDocno(id);
  if (!rowId) throw httpError(400, "id is required.");
  const locTable = IMS_TABLES.LOCATION_MASTER;
  const [row] = await dbQuery(
    `SELECT m.*,
            sb.code AS start_bin_code,
            eb.code AS end_bin_code,
            COALESCE(eb.locid, sb.locid) AS tray_locid,
            loc.location_no,
            e.rproc AS run_proc, rp.procname AS run_proc_name,
            e.nproc AS next_proc, np.procname AS next_proc_name
     FROM ${T.BIN_TX} m
     LEFT JOIN ${TM} sb ON sb.id = m.inbin
     LEFT JOIN ${TM} eb ON eb.id = m.outbin
     LEFT JOIN ${locTable} loc ON loc.location_id = COALESCE(eb.locid, sb.locid)
     LEFT JOIN ${T.ENTRY} e ON e.docno = m.bindocno
     LEFT JOIN ${E.PROCESS_MASTER} rp ON rp.proccode = e.rproc
     LEFT JOIN ${E.PROCESS_MASTER} np ON np.proccode = e.nproc
     WHERE m.docno = $1`,
    [rowId]
  );
  if (!row) throw httpError(404, "Register row not found.");
  const {
    start_bin_code,
    end_bin_code,
    tray_locid,
    location_no,
    run_proc,
    run_proc_name,
    next_proc,
    next_proc_name,
    ...rest
  } = row;
  const mapped = withRegisterAliases(rest, {
    startCode: start_bin_code,
    endCode: end_bin_code,
    locationNo: location_no,
    locid: tray_locid,
    extra: peJoinFields({ run_proc, run_proc_name, next_proc, next_proc_name }),
  });
  const [enriched] = await withJcQtyKg([mapped]);
  return enriched || mapped;
}

/**
 * Update register row — remark (note) only, every type.
 * Never touches live bins: qty/bin/location changes = delete + new entry.
 * PE ledger rows (bindocno) are blocked: their note carries action=apply|reverse.
 */
export async function updateBinManage(input = {}) {
  const rowId = resolveDocno(input);
  if (!rowId) throw httpError(400, "id is required.");
  const actor = input.actor || null;

  return withTransaction(async (client) => {
    const { rows: existingRows } = await client.query(
      `SELECT * FROM ${T.BIN_TX} WHERE docno = $1 FOR UPDATE`,
      [rowId]
    );
    const existing = existingRows[0];
    if (!existing) throw httpError(404, "Register row not found.");
    if (Number(existing.bindocno) > 0) {
      throw httpError(409, "This row was created by Production Entry. Change it from Production Entry.");
    }

    const remark = resolveRemark(input);
    // Assign setup rows keep their [setup] marker (isSetupRow reads it).
    const note =
      String(existing.type || "").toLowerCase() === "assign"
        ? noteWithMarkers({
            remark,
            setup: isSetupRow(existing),
            maccode: existing.maccode != null ? Number(existing.maccode) : null,
          })
        : remark;

    const { rows } = await client.query(
      `UPDATE ${T.BIN_TX}
       SET note = $2, usere = $3, datee = NOW()
       WHERE docno = $1
       RETURNING *`,
      [rowId, note, actor]
    );
    return withRegisterAliases(rows[0]);
  });
}

/** Live stock = aqty − mqty */
const BIN_LIVE_QTY = `GREATEST(COALESCE(t.aqty, 0) - COALESCE(t.mqty, 0), 0)`;
const BIN_OCCUPIED = `(NULLIF(TRIM(COALESCE(t.pjobcardno, '')), '') IS NOT NULL OR ${BIN_LIVE_QTY} > 0)`;
const BIN_VACANT = `(NULLIF(TRIM(COALESCE(t.pjobcardno, '')), '') IS NULL AND ${BIN_LIVE_QTY} = 0)`;
/** Natural code order: PRD_A_1, PRD_A_2 … PRD_A_10 (not 1, 10, 2). */
const CODE_NATURAL_ORDER = `regexp_replace(COALESCE(t.code, ''), '[0-9]+$', ''),
  COALESCE(NULLIF(substring(COALESCE(t.code, '') from '[0-9]+$'), '')::bigint, 0),
  t.code ASC NULLS LAST, t.id ASC`;
const cmpBinCode = (a, b) => String(a || "").localeCompare(String(b || ""), undefined, { numeric: true, sensitivity: "base" });
/** Live JC linked, qty still 0 — waiting for production entry (not register rows). */
const BIN_PENDING_LIVE = `NULLIF(TRIM(COALESCE(t.pjobcardno, '')), '') IS NOT NULL AND ${BIN_LIVE_QTY} = 0`;

const POOL_FILTERS = new Set(["all", "vacant", "occupied"]);

/** Live tray ↔ PE: production ref = first PE docno → run / next process. */
const LIVE_PE_JOINS = `
     LEFT JOIN ${T.ENTRY} e
       ON LOWER(TRIM(COALESCE(t.entrytype, ''))) = 'production'
      AND NULLIF(TRIM(COALESCE(t.pjobcardno, '')), '') IS NOT NULL
      AND TRIM(COALESCE(t.ref, '')) ~ '^[0-9]+$'
      AND e.docno = TRIM(t.ref)::int
     LEFT JOIN ${E.PROCESS_MASTER} rp ON rp.proccode = e.rproc
     LEFT JOIN ${E.PROCESS_MASTER} np ON np.proccode = e.nproc`;

const LIVE_PE_SELECT = `e.rproc AS run_proc, rp.procname AS run_proc_name,
            e.nproc AS next_proc, np.procname AS next_proc_name`;

function mapTrayPoolRow(r) {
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

/**
 * Pending = live PRD bins with JC but qty 0 (awaiting production).
 * Register = DB prod_bin_tx only.
 */
export async function listBinManagePending({
  page = 1,
  limit = 100,
  search = null,
} = {}) {
  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.min(500, Math.max(1, Number(limit) || 100));
  const offset = (safePage - 1) * safeLimit;
  const where = [ACTIVE_BIN, BIN_PENDING_LIVE];
  const vals = [];
  let i = 1;

  if (search && String(search).trim()) {
    where.push(`(t.code ILIKE $${i} OR t.pjobcardno ILIKE $${i} OR t.id::text ILIKE $${i})`);
    vals.push(`%${String(search).trim()}%`);
    i++;
  }

  const rows = await dbQuery(
    `SELECT t.id, t.code, t.pjobcardno, t.entrytype, t.ref, t.aqty, t.mqty, t.locid, loc.location_no,
            ${LIVE_PE_SELECT},
            COUNT(*) OVER()::int AS _total
     FROM ${TM} t
     LEFT JOIN ${IMS_TABLES.LOCATION_MASTER} loc ON loc.location_id = t.locid
     ${LIVE_PE_JOINS}
     WHERE ${where.join(" AND ")}
     ORDER BY ${CODE_NATURAL_ORDER}
     LIMIT $${i++} OFFSET $${i++}`,
    [...vals, safeLimit, offset]
  );
  const total = Number(rows[0]?._total) || 0;
  const data = await withJcQtyKg(
    rows.map(({ _total, ...r }) => mapTrayPoolRow({ ...r, pending: true }))
  );
  return {
    data,
    total,
    page: safePage,
    limit: safeLimit,
    totalPages: Math.ceil(total / safeLimit) || 0,
  };
}

/** Live PRD bin pool KPIs from ims_tray_master. */
export async function binManageReportSummary() {
  const [row] = await dbQuery(
    `SELECT
       COUNT(*)::int AS total_count,
       COUNT(*) FILTER (WHERE ${BIN_VACANT})::int AS vacant_count,
       COUNT(*) FILTER (WHERE ${BIN_OCCUPIED})::int AS occupied_count
     FROM ${TM} t
     WHERE ${ACTIVE_BIN}`
  );
  // Occupied bins per JC (bins holding qty without a JC → pjobcardno null)
  const jcRows = await dbQuery(
    `SELECT NULLIF(TRIM(COALESCE(t.pjobcardno, '')), '') AS pjobcardno,
            COUNT(*)::int AS count
     FROM ${TM} t
     WHERE ${ACTIVE_BIN} AND ${BIN_OCCUPIED}
     GROUP BY 1
     ORDER BY 1 NULLS LAST`
  );
  return {
    total_count: Number(row?.total_count) || 0,
    vacant_count: Number(row?.vacant_count) || 0,
    occupied_count: Number(row?.occupied_count) || 0,
    by_jc: (jcRows || []).map((r) => ({
      pjobcardno: r.pjobcardno || null,
      count: Number(r.count) || 0,
    })),
  };
}

/** Production bin ledger — filter pool: all | vacant | occupied. */
export async function binManageReportBins({
  page = 1,
  limit = 100,
  pool = "all",
  search = null,
  /** Exact JC filter; "__none__" = occupied bins without JC. */
  pjobcardno = null,
} = {}) {
  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.min(2000, Math.max(1, Number(limit) || 100));
  const offset = (safePage - 1) * safeLimit;
  const poolKey = String(pool || "all").trim().toLowerCase();
  if (!POOL_FILTERS.has(poolKey)) {
    throw httpError(400, "pool must be all, vacant, or occupied.");
  }

  const where = [ACTIVE_BIN];
  const vals = [];
  let i = 1;

  if (poolKey === "vacant") where.push(BIN_VACANT);
  else if (poolKey === "occupied") where.push(BIN_OCCUPIED);

  const jcFilter = pjobcardno != null ? String(pjobcardno).trim() : "";
  if (jcFilter === "__none__") {
    where.push(`NULLIF(TRIM(COALESCE(t.pjobcardno, '')), '') IS NULL`);
  } else if (jcFilter) {
    where.push(`TRIM(COALESCE(t.pjobcardno, '')) = $${i++}`);
    vals.push(jcFilter);
  }

  if (search && String(search).trim()) {
    where.push(`(t.code ILIKE $${i} OR t.pjobcardno ILIKE $${i} OR t.id::text ILIKE $${i})`);
    vals.push(`%${String(search).trim()}%`);
    i++;
  }

  const rows = await dbQuery(
    `SELECT t.id, t.code, t.pjobcardno, t.entrytype, t.ref, t.aqty, t.mqty, t.locid, loc.location_no,
            (${BIN_OCCUPIED}) AS occupied,
            ${LIVE_PE_SELECT},
            COUNT(*) OVER()::int AS _total
     FROM ${TM} t
     LEFT JOIN ${IMS_TABLES.LOCATION_MASTER} loc ON loc.location_id = t.locid
     ${LIVE_PE_JOINS}
     WHERE ${where.join(" AND ")}
     ORDER BY ${CODE_NATURAL_ORDER}
     LIMIT $${i++} OFFSET $${i++}`,
    [...vals, safeLimit, offset]
  );
  const total = Number(rows[0]?._total) || 0;
  const data = await withJcQtyKg(rows.map(({ _total, ...r }) => mapTrayPoolRow(r)));
  return {
    data,
    total,
    page: safePage,
    limit: safeLimit,
    totalPages: Math.ceil(total / safeLimit) || 0,
  };
}

/** Hard-delete a bin register row. */
export async function hardDeleteBinManage({ id, actor = null }) {
  const rowId = resolveDocno(id);
  if (!rowId) throw httpError(400, "id is required.");

  return withTransaction(async (client) => {
    const { rows: existingRows } = await client.query(
      `SELECT * FROM ${T.BIN_TX} WHERE docno = $1 FOR UPDATE`,
      [rowId]
    );
    const existing = existingRows[0];
    if (!existing) throw httpError(404, "Register row not found.");
    // PE ledger rows are netted by pairsFromPeRegister — deleting one corrupts PE bin history.
    if (Number(existing.bindocno) > 0) {
      throw httpError(409, "This row was created by Production Entry. Change or delete it from Production Entry.");
    }

    if (String(existing.type).toLowerCase() === "assign" && isSetupRow(existing)) {
      const liveId = Number(existing.outbin) || Number(existing.inbin);
      if (liveId > 0) {
        const { rows: otherSetup } = await client.query(
          `SELECT docno FROM ${T.BIN_TX}
           WHERE docno <> $1 AND type = 'assign'
             AND (outbin = $2 OR inbin = $2)
             AND pjobcardno IS NOT DISTINCT FROM $3
             AND COALESCE(qty, 0) = 0
             AND (maccode IS NOT NULL OR note ILIKE '%setup%')
           LIMIT 1`,
          [rowId, liveId, existing.pjobcardno]
        );
        if (!otherSetup.length) {
          const bin = await loadBinById(liveId, { forUpdate: true, client });
          if (
            bin &&
            jcKey(bin.pjobcardno) === jcKey(existing.pjobcardno) &&
            !(liveBal(bin) > 0)
          ) {
            await setBinLive(client, { id: bin.id, actor, clear: true });
          }
        }
      }
    }

    const inId = existing.inbin != null ? Number(existing.inbin) : null;
    const outId = existing.outbin != null ? Number(existing.outbin) : null;
    const startBin = inId > 0 ? await loadBinById(inId, { client }) : null;
    const endBin = outId > 0 ? await loadBinById(outId, { client }) : null;
    const delQty = existing.qty != null ? Number(existing.qty) : null;
    await insertBinTxLog(client, {
      type: "delete",
      source: "bin_manage",
      sourceref: rowId,
      pjobcardno: existing.pjobcardno || null,
      startcode: startBin?.code || null,
      endcode: endBin?.code || null,
      qty: delQty,
      note: `action=delete|reg#${rowId}|was=${String(existing.type || "").toLowerCase() || "assign"}`,
      actor,
    });

    const { rows } = await client.query(
      `DELETE FROM ${T.BIN_TX} WHERE docno = $1 RETURNING docno`,
      [rowId]
    );
    if (!rows[0]) throw httpError(404, "Register row not found.");
    const docno = Number(rows[0].docno);
    return { docno, id: docno };
  });
}

/**
 * Setup assigns already linked for a JC (+ machine) — Production Entry auto-fill.
 * Process START → ends[] · END → starts[] · MID → pairs[]
 */
export async function listLinkedSetupBins({ pjobcardno, machine = null, stage = null } = {}) {
  const jc = jcKey(pjobcardno);
  if (!jc) return { role: null, starts: [], ends: [], pairs: [] };

  const mac = Number(machine) > 0 ? Number(machine) : null;
  const vals = [jc];
  let i = 2;
  let where = `
    LOWER(TRIM(m.type)) = 'assign'
    AND m.pjobcardno = $1
    AND COALESCE(m.qty, 0) = 0
    AND (m.maccode IS NOT NULL OR m.note ILIKE '%setup%')
  `;
  if (mac) {
    where += ` AND m.maccode = $${i++}`;
    vals.push(mac);
  }

  let rows = await dbQuery(
    `SELECT m.docno, m.inbin, m.outbin, m.maccode, m.note,
            sb.id AS s_id, sb.code AS s_code,
            GREATEST(COALESCE(sb.aqty, 0) - COALESCE(sb.mqty, 0), 0) AS s_qty, sb.pjobcardno AS s_jc,
            eb.id AS e_id, eb.code AS e_code,
            GREATEST(COALESCE(eb.aqty, 0) - COALESCE(eb.mqty, 0), 0) AS e_qty, eb.pjobcardno AS e_jc
     FROM ${T.BIN_TX} m
     LEFT JOIN ${TM} sb ON sb.id = m.inbin
     LEFT JOIN ${TM} eb ON eb.id = m.outbin
     WHERE ${where}
     ORDER BY m.docno DESC
     LIMIT 40`,
    vals
  );

  if (!rows.length && mac) {
    rows = await dbQuery(
      `SELECT m.docno, m.inbin, m.outbin, m.maccode, m.note,
              sb.id AS s_id, sb.code AS s_code,
              GREATEST(COALESCE(sb.aqty, 0) - COALESCE(sb.mqty, 0), 0) AS s_qty, sb.pjobcardno AS s_jc,
              eb.id AS e_id, eb.code AS e_code,
              GREATEST(COALESCE(eb.aqty, 0) - COALESCE(eb.mqty, 0), 0) AS e_qty, eb.pjobcardno AS e_jc
       FROM ${T.BIN_TX} m
       LEFT JOIN ${TM} sb ON sb.id = m.inbin
       LEFT JOIN ${TM} eb ON eb.id = m.outbin
       WHERE LOWER(TRIM(m.type)) = 'assign'
         AND m.pjobcardno = $1
         AND COALESCE(m.qty, 0) = 0
         AND (m.maccode IS NOT NULL OR m.note ILIKE '%setup%')
       ORDER BY m.docno DESC
       LIMIT 40`,
      [jc]
    );
  }

  const startMap = new Map();
  const endMap = new Map();
  const pairs = [];
  let role = null;

  const asBin = (id, code, qty, pjc) => {
    if (!(Number(id) > 0)) return null;
    const aqty = qty != null ? Number(qty) : 0;
    return {
      id: Number(id),
      code: String(code || "").trim() || `BIN ${id}`,
      aqty,
      qty: aqty,
      pjobcardno: pjc || null,
      occupied: Boolean(pjc) || aqty > 0,
    };
  };

  for (const r of rows) {
    const br = inferBinRole(r);
    if (!role && br) role = br;
    const start = asBin(r.s_id || r.inbin, r.s_code, r.s_qty, r.s_jc);
    const end = asBin(r.e_id || r.outbin, r.e_code, r.e_qty, r.e_jc);

    if (br === "mid" && start && end) {
      pairs.push({ start, end });
      continue;
    }
    if (br === "end" && start) {
      if (!startMap.has(start.id)) startMap.set(start.id, start);
      continue;
    }
    if (end) {
      if (!endMap.has(end.id)) endMap.set(end.id, end);
    } else if (start && br !== "end") {
      if (!endMap.has(start.id)) endMap.set(start.id, start);
    }
  }

  if (!role) {
    if (pairs.length) role = "mid";
    else if (startMap.size && !endMap.size) role = "end";
    else role = "start";
  }

  return {
    role,
    starts: [...startMap.values()],
    ends: [...endMap.values()],
    pairs,
  };
}

/** Display kg = gweight × qty (no RM issue %). */
function binQtyKg(gweight, qty) {
  const kg = Number(gweight) * Number(qty);
  if (!(kg > 0) || !Number.isFinite(kg)) return null;
  return Math.round(kg * 1000) / 1000;
}

/** JC itemdcode → { gweight, itemdcode, item_code } from IMS map. */
function metaFromItemMap(itemMap, rawDcode) {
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
async function itemGweightForJc(jc) {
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
async function withJcQtyKg(rows = []) {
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

/** PE join fields on register row (run / next process names). */
function peJoinFields(r = {}) {
  const run = Number(r.run_proc);
  const next = Number(r.next_proc);
  return {
    run_proc: run > 0 ? run : null,
    run_proc_name: r.run_proc_name ? String(r.run_proc_name).trim() : null,
    next_proc: next > 0 ? next : null,
    next_proc_name: r.next_proc_name ? String(r.next_proc_name).trim() : null,
  };
}

function jcNorm(v) {
  return String(v ?? "")
    .trim()
    .replace(/^JC[\s\-]*/i, "")
    .toUpperCase();
}

function trayQtyFromRow(row) {
  if (row?.qty != null) return Math.max(0, Number(row.qty) || 0);
  return Math.max(0, (Number(row?.aqty) || 0) - (Number(row?.mqty) || 0));
}

/**
 * PE bin process gate:
 * - Output → tray PE run_proc = current run_proc (vacant bins always OK).
 * - Input  → tray stock > 0 and PE next_proc = current run_proc (prior step output).
 */
export function assertTrayEligibleForPe(tray, { jc = null, role = "output", run_proc = null } = {}) {
  const wantJc = jcKey(jc);
  const wantRole = String(role || "output").toLowerCase() === "input" ? "input" : "output";
  const run = Number(run_proc);
  const code = String(tray?.code || "").trim() || "Bin";
  const trayJc = jcKey(tray?.pjobcardno);
  const qty = trayQtyFromRow(tray);
  const pe = peJoinFields(tray);
  const trayRun = pe.run_proc;
  const trayNext = pe.next_proc;

  if (wantJc && trayJc && jcNorm(trayJc) !== jcNorm(wantJc)) {
    throw httpError(409, `${code} is on JC ${trayJc} — not for ${wantJc}.`);
  }

  if (!(run > 0)) return;

  if (wantRole === "input") {
    if (!(qty > 0)) throw httpError(400, `${code} has no qty — cannot use as Input bin.`);
    if (trayNext != null && trayNext > 0) {
      if (trayNext !== run) {
        throw httpError(
          409,
          `${code} stock is for next process ${trayNext}, not current run process ${run}. Pick the matching Input bin.`
        );
      }
      return;
    }
    if (trayRun != null && trayRun > 0 && trayRun !== run) {
      throw httpError(409, `${code} run process (${trayRun}) does not feed current process ${run}.`);
    }
    return;
  }

  // output
  const vacant = !trayJc && !(qty > 0);
  if (vacant) return;
  if (!(qty > 0) && trayJc && wantJc && jcNorm(trayJc) === jcNorm(wantJc)) return;
  if (trayRun != null && trayRun > 0 && trayRun !== run) {
    throw httpError(
      409,
      `${code} is stamped for run process ${trayRun}, not ${run}. Pick a matching Output bin or a free bin.`
    );
  }
}

function trayPassesPeFilter(tray, { role = "output", run_proc = null } = {}) {
  try {
    assertTrayEligibleForPe(tray, { role, run_proc });
    return true;
  } catch {
    return false;
  }
}

/** Tray row + run/next from first PE ref (picker + scan). */
export async function loadTrayForPePick(id) {
  const key = binId(id);
  if (!key) return null;
  const [row] = await dbQuery(
    `SELECT t.id, t.code, t.type, t.status, t.pjobcardno, t.entrytype, t.ref, t.aqty, t.mqty, t.locid,
            ${BIN_LIVE_QTY} AS qty,
            (${BIN_OCCUPIED}) AS occupied,
            ${LIVE_PE_SELECT}
     FROM ${TM} t
     ${LIVE_PE_JOINS}
     WHERE t.id = $1 AND ${ACTIVE_BIN}`,
    [key]
  );
  if (!row) return null;
  const qty = Math.max(0, Number(row.qty) || 0);
  return {
    id: Number(row.id),
    code: row.code,
    type: row.type,
    pjobcardno: row.pjobcardno || null,
    entrytype: row.entrytype ? String(row.entrytype).trim() : null,
    ref: row.ref != null && String(row.ref).trim() ? String(row.ref).trim() : null,
    aqty: Number(row.aqty) || 0,
    mqty: Number(row.mqty) || 0,
    qty,
    occupied: row.occupied === true || row.occupied === "t" || Boolean(row.pjobcardno) || qty > 0,
    ...peJoinFields(row),
  };
}

/**
 * Entry picker candidates: same JC · machine setup · free.
 * role=output → free or same JC (top-up); role=input → same JC with stock preferred.
 */
export async function listEntryBinOptions({
  pjobcardno = null,
  machine = null,
  role = "output",
  run_proc = null,
  search = null,
  limit = 80,
} = {}) {
  const jc = jcKey(pjobcardno);
  const mac = Number(machine) > 0 ? Number(machine) : null;
  const want = String(role || "output").toLowerCase() === "input" ? "input" : "output";
  const safeLimit = Math.min(200, Math.max(1, Number(limit) || 80));
  const q = String(search || "").trim();
  const byId = new Map();
  const gweight = await itemGweightForJc(jc);

  const push = (row, group) => {
    const id = Number(row?.id);
    if (!(id > 0) || byId.has(id)) return;
    const qty =
      row.qty != null
        ? Math.max(0, Number(row.qty) || 0)
        : Math.max(0, (Number(row.aqty) || 0) - (Number(row.mqty) || 0));
    const pjc = row.pjobcardno || null;
    const occupied = row.occupied === true || Boolean(pjc) || qty > 0;
    const code = String(row.code || "").trim() || `BIN ${id}`;
    const kg = group === "same_jc" && qty > 0 ? binQtyKg(gweight, qty) : null;
    // No "JC" in label — qty + kg only (info). Free / Machine / linked otherwise.
    const tag =
      group === "same_jc"
        ? qty > 0
          ? `qty ${qty}${kg != null ? ` · ${kg} kg` : ""}`
          : "Linked"
        : group === "machine"
          ? "Machine"
          : "Free";
    byId.set(id, {
      id,
      code,
      pjobcardno: pjc,
      aqty: Number(row.aqty) || 0,
      mqty: Number(row.mqty) || 0,
      qty,
      kg,
      locid: row.locid != null ? Number(row.locid) : null,
      occupied,
      group,
      label: `${code} · ${tag}`,
      ...peJoinFields(row),
    });
  };

  const runProc = Number(run_proc) > 0 ? Number(run_proc) : null;
  const peFilter = { role: want, run_proc: runProc, jc };

  if (jc) {
    const same = await dbQuery(
      `SELECT t.id, t.code, t.pjobcardno, t.aqty, t.mqty, t.locid,
              ${BIN_LIVE_QTY} AS qty,
              (${BIN_OCCUPIED}) AS occupied,
              ${LIVE_PE_SELECT}
       FROM ${TM} t
       ${LIVE_PE_JOINS}
       WHERE ${ACTIVE_BIN} AND t.pjobcardno = $1
       ORDER BY ${BIN_LIVE_QTY} DESC, ${CODE_NATURAL_ORDER}
       LIMIT $2`,
      [jc, safeLimit]
    );
    for (const r of same || []) {
      if (want === "input" && !(Number(r.qty) > 0) && !(r.pjobcardno)) continue;
      if (!trayPassesPeFilter({ ...r, qty: Number(r.qty) || 0, ...peJoinFields(r) }, peFilter)) continue;
      push(r, "same_jc");
    }

    const linked = await listLinkedSetupBins({ pjobcardno: jc, machine: mac });
    const pushLinked = (b) => {
      if (!b?.id) return;
      if (!trayPassesPeFilter({ ...b, qty: trayQtyFromRow(b), ...peJoinFields(b) }, peFilter)) return;
      push(b, mac ? "machine" : "same_jc");
    };
    for (const b of linked.ends || []) pushLinked(b);
    for (const b of linked.starts || []) pushLinked(b);
    for (const p of linked.pairs || []) {
      if (p.start) pushLinked(p.start);
      if (p.end) pushLinked(p.end);
    }
  }

  if (want === "output" || !jc) {
    const vals = [];
    let i = 1;
    const where = [ACTIVE_BIN, BIN_VACANT];
    if (q) {
      where.push(`(t.code ILIKE $${i} OR t.id::text ILIKE $${i})`);
      vals.push(`%${q}%`);
      i++;
    }
    const free = await dbQuery(
      `SELECT t.id, t.code, t.pjobcardno, t.aqty, t.mqty, t.locid,
              ${BIN_LIVE_QTY} AS qty, false AS occupied
       FROM ${TM} t
       WHERE ${where.join(" AND ")}
       ORDER BY ${CODE_NATURAL_ORDER}
       LIMIT $${i}`,
      [...vals, safeLimit]
    );
    for (const r of free || []) push(r, "free");
  } else if (q) {
    const found = await dbQuery(
      `SELECT t.id, t.code, t.pjobcardno, t.aqty, t.mqty, t.locid,
              ${BIN_LIVE_QTY} AS qty,
              (${BIN_OCCUPIED}) AS occupied,
              ${LIVE_PE_SELECT}
       FROM ${TM} t
       ${LIVE_PE_JOINS}
       WHERE ${ACTIVE_BIN}
         AND (t.code ILIKE $1 OR t.pjobcardno ILIKE $1 OR t.id::text ILIKE $1)
       ORDER BY ${CODE_NATURAL_ORDER}
       LIMIT $2`,
      [`%${q}%`, safeLimit]
    );
    for (const r of found || []) {
      const live = Number(r.qty) || 0;
      const group = jc && jcKey(r.pjobcardno) === jc ? "same_jc" : live > 0 ? "same_jc" : "free";
      if (group !== "free" && !trayPassesPeFilter({ ...r, qty: live, ...peJoinFields(r) }, peFilter)) continue;
      push(r, group);
    }
  }

  let data = [...byId.values()];
  if (q) {
    const needle = q.toLowerCase();
    data = data.filter((r) =>
      [r.code, r.pjobcardno, r.label, String(r.id)].some((v) => String(v || "").toLowerCase().includes(needle))
    );
  }
  data.sort((a, b) => {
    const rank = { same_jc: 0, machine: 1, free: 2 };
    return (rank[a.group] ?? 9) - (rank[b.group] ?? 9) || cmpBinCode(a.code, b.code);
  });
  return { data: data.slice(0, safeLimit), total: Math.min(data.length, safeLimit) };
}

/** Parse `id:qty, id:qty` (and legacy `CODE:qty`) from prod_entry.inbin/outbin. */
function parseEntryBinPairs(raw) {
  const text = String(raw || "").trim();
  if (!text) return [];
  const out = [];
  for (const part of text.split(/→|,/)) {
    const s = String(part || "").trim();
    if (!s) continue;
    const m = s.match(/^(\d+)\s*:\s*(\d+(?:\.\d+)?)$/);
    if (m) {
      out.push({ id: Number(m[1]), qty: Number(m[2]) || 0 });
      continue;
    }
    const legacy = s.match(/^(.+?)(?::\s*(\d+(?:\.\d+)?))?$/);
    if (legacy?.[1]) {
      out.push({
        code: String(legacy[1]).trim(),
        qty: legacy[2] != null ? Number(legacy[2]) || 0 : 0,
      });
    }
  }
  return out;
}

async function resolveEntryBinPair(p, client) {
  const qty = Math.max(0, Number(p?.qty) || 0);
  if (Number(p?.id) > 0) return { id: Number(p.id), qty };
  if (p?.code) {
    const bin = await loadBinByCode(p.code, { forUpdate: true, client });
    if (!bin) throw httpError(404, `Bin ${p.code} not found.`);
    return { id: Number(bin.id), qty };
  }
  return null;
}

/** PE qty/bin impact → append-only tx log only. */
async function insertPeLedger(client, row = {}) {
  const pe = Number(row.bindocno) > 0 ? Number(row.bindocno) : null;
  const action = String(row.action || "apply").trim().toLowerCase() || "apply";
  const qty = Math.max(0, Number(row.qty) || 0);
  const noteParts = [
    pe ? `PE#${pe}` : "PE",
    `action=${action}`,
    row._startCode ? `in=${row._startCode}` : null,
    row._endCode ? `out=${row._endCode}` : null,
  ].filter(Boolean);
  return insertBinTxLog(client, {
    type: row.type,
    source: "production_entry",
    sourceref: pe,
    pjobcardno: row.pjobcardno || null,
    startcode: row._startCode || null,
    endcode: row._endCode || null,
    qty,
    note: noteParts.join("|"),
    actor: row.actor || null,
  });
}

/**
 * Legacy PE rows: rebuild in/out pairs from register when inbin/outbin empty.
 * Uses net apply−reverse qty per bin so history stays append-only.
 */
async function pairsFromPeRegister(client, pe) {
  const id = Number(pe);
  if (!(id > 0)) return { ins: [], outs: [] };
  const q = client?.query ? (sql, params) => client.query(sql, params).then((r) => r.rows) : (sql, params) => dbQuery(sql, params);
  const rows = await q(
    `SELECT type, inbin, outbin, qty, note
     FROM ${T.BIN_TX}
     WHERE bindocno = $1
     ORDER BY docno ASC`,
    [id]
  );
  const inNet = new Map();
  const outNet = new Map();
  const addNet = (map, binId, qty) => {
    const bid = Number(binId);
    const qn = Number(qty) || 0;
    if (!(bid > 0) || !qn) return;
    map.set(bid, (map.get(bid) || 0) + qn);
  };
  for (const r of rows || []) {
    const type = String(r.type || "").toLowerCase();
    const qty = Math.max(0, Number(r.qty) || 0);
    if (!(qty > 0)) continue;
    const note = String(r.note || "");
    const isReverse = /action=reverse/i.test(note) || /\[PE reverse\]/i.test(note);
    const sign = isReverse ? -1 : 1;
    if (type === "assign" && r.outbin != null) addNet(outNet, r.outbin, sign * qty);
    else if (type === "relieve" && r.inbin != null) addNet(inNet, r.inbin, sign * qty);
    else if (type === "transfer") {
      if (r.inbin != null) addNet(inNet, r.inbin, sign * qty);
      if (r.outbin != null) addNet(outNet, r.outbin, sign * qty);
    }
  }
  const ins = [...inNet.entries()].filter(([, qn]) => qn > 0).map(([bid, qn]) => ({ id: bid, qty: qn }));
  const outs = [...outNet.entries()].filter(([, qn]) => qn > 0).map(([bid, qn]) => ({ id: bid, qty: qn }));
  return { ins, outs };
}

/**
 * Undo Production Entry live tray effect from stored inbin/outbin (id:qty).
 * assign → minus out · relieve → add back in · transfer → out→in.
 * Appends reverse rows to prod_bin_tx_log only (never the editable register).
 */
export async function reverseProdEntryLiveBins(entry = {}, { actor = null, client = null, writeLedger = true } = {}) {
  const run = async (c) => {
    let inPairs = parseEntryBinPairs(entry.inbin);
    let outPairs = parseEntryBinPairs(entry.outbin);
    const pe = Number(entry.docno) > 0 ? Number(entry.docno) : null;
    if (!inPairs.length && !outPairs.length && pe) {
      const rebuilt = await pairsFromPeRegister(c, pe);
      inPairs = rebuilt.ins;
      outPairs = rebuilt.outs;
    }
    if (!inPairs.length && !outPairs.length) return null;

    const jc = jcKey(entry.pjobcardno ?? entry.jc);
    const mac = Number(entry.machine) > 0 ? Number(entry.machine) : null;

    const ins = [];
    for (const p of inPairs) {
      const row = await resolveEntryBinPair(p, c);
      if (row) ins.push(row);
    }
    const outs = [];
    for (const p of outPairs) {
      const row = await resolveEntryBinPair(p, c);
      if (row) outs.push(row);
    }

    if (!ins.length && outs.length) {
      // assign reverse = undo aqty add (not mqty++ — that ballooned ledger on every edit)
      for (const p of outs) {
        if (!(p.qty > 0)) continue;
        const bin = await loadBinById(p.id, { forUpdate: true, client: c });
        if (!bin) throw httpError(404, "Bin not found.");
        const bal = liveBal(bin);
        if (bal < p.qty) {
          throw httpError(
            400,
            `Cannot reverse entry bins: ${bin.code} has only ${bal}; need ${p.qty}. Move stock back first.`
          );
        }
        const live = await setBinLive(c, { id: p.id, subAqty: p.qty, actor });
        if (writeLedger) {
          await insertPeLedger(c, {
            type: "assign",
            bindocno: pe,
            pjobcardno: jc,
            qty: p.qty,
            actor,
            action: "reverse",
            _endCode: bin.code,
          });
        }
      }
      return { mode: "assign", reversed: outs.length };
    }

    if (ins.length && !outs.length) {
      // relieve reverse: stock was removed (then compacted onto aqty) → add back
      for (const p of ins) {
        if (!(p.qty > 0)) continue;
        const bin = await loadBinById(p.id, { forUpdate: true, client: c });
        if (!bin) throw httpError(404, "Bin not found.");
        const live = await setBinLive(c, {
          id: p.id,
          pjobcardno: jc,
          add: p.qty,
          actor,
          ...productionStampForBin(bin, pe),
        });
        if (writeLedger) {
          await insertPeLedger(c, {
            type: "relieve",
            bindocno: pe,
            pjobcardno: jc,
            qty: p.qty,
            actor,
            action: "reverse",
            _startCode: bin.code,
          });
        }
      }
      return { mode: "relieve", reversed: ins.length };
    }

    // Match apply: 1→N / N→1 / equal pairs (stored inbin/outbin lists can differ in length).
    /** @type {{ inId: number, outId: number, qty: number }[]} */
    let pairs = [];
    if (ins.length === 1 && outs.length >= 1) {
      pairs = outs.map((o) => ({ inId: ins[0].id, outId: o.id, qty: Math.max(0, Number(o.qty) || 0) }));
    } else if (outs.length === 1 && ins.length >= 1) {
      pairs = ins.map((iRow) => ({
        inId: iRow.id,
        outId: outs[0].id,
        qty: Math.max(0, Number(iRow.qty) || 0),
      }));
    } else if (ins.length === outs.length) {
      pairs = ins.map((iRow, i) => ({
        inId: iRow.id,
        outId: outs[i].id,
        qty: Math.max(0, Number(iRow.qty) || Number(outs[i].qty) || 0),
      }));
    } else {
      throw httpError(400, "Cannot reverse MID bins: need 1→N, N→1, or equal Input/Output pairs.");
    }

    let reversed = 0;
    for (const p of pairs) {
      if (!(p.qty > 0)) continue;
      const out = await loadBinById(p.outId, { forUpdate: true, client: c });
      if (!out) throw httpError(404, "Output bin not found.");
      const bal = liveBal(out);
      if (bal < p.qty) {
        throw httpError(
          400,
          `Cannot reverse entry bins: ${out.code} has only ${bal}; need ${p.qty}. Move stock back first.`
        );
      }
      // transfer reverse: out loses added stock (subAqty); in gets stock back (add)
      const outLive = await setBinLive(c, { id: p.outId, subAqty: p.qty, actor });
      const inBin = await loadBinById(p.inId, { forUpdate: true, client: c });
      if (!inBin) throw httpError(404, "Input bin not found.");
      const inLive = await setBinLive(c, {
        id: p.inId,
        pjobcardno: jc,
        add: p.qty,
        actor,
        ...productionStampForBin(inBin, pe),
      });
      if (writeLedger) {
        await insertPeLedger(c, {
          type: "transfer",
          bindocno: pe,
          pjobcardno: jc,
          qty: p.qty,
          actor,
          action: "reverse",
          _startCode: inBin.code,
          _endCode: out.code,
        });
      }
      reversed += 1;
    }
    return { mode: "transfer", reversed };
  };

  if (client) return run(client);
  return withTransaction(run);
}

/**
 * Production Entry → live tray (aqty/mqty + stamp) + append-only prod_bin_tx_log.
 * Log rows use sourceref = PE docno and note action=apply|reverse (never overwrite).
 * Pass `client` to join an outer transaction (create/edit/delete).
 */
export async function applyProdEntryLiveBins(flow = {}, { docno = null, actor = null, client = null, writeLedger = true } = {}) {
  const mode = String(flow.mode || "").trim().toLowerCase();
  if (!TYPES.has(mode) || mode === "location") {
    const err = new Error("Invalid bin mode.");
    err.statusCode = 400;
    throw err;
  }
  const jc = jcKey(flow.pjobcardno ?? flow.jc);
  if (!jc) {
    const err = new Error("Job card is required for bin update.");
    err.statusCode = 400;
    throw err;
  }
  const pe = Number(docno) > 0 ? Number(docno) : Number(flow.docno) > 0 ? Number(flow.docno) : null;
  const mac = Number(flow.machine ?? flow.maccode) > 0 ? Number(flow.machine ?? flow.maccode) : null;
  const multi = Array.isArray(flow.lines) ? flow.lines.filter(Boolean) : [];
  const lines = multi.length
    ? multi
    : [{ start_bin: flow.start_bin, end_bin: flow.end_bin, qty: flow.qty }];

  const run = async (c) => {
    const results = [];
    for (const line of lines) {
      const qty = Math.max(0, Number(line.qty ?? flow.qty) || 0);
      if (!(qty > 0)) {
        const err = new Error("OK quantity is required for bin update.");
        err.statusCode = 400;
        throw err;
      }
      const startId = binId(line.start_bin ?? line.inbin);
      const endId = binId(line.end_bin ?? line.outbin);

      if (mode === "assign") {
        if (!endId) {
          const err = new Error("Output bin is required.");
          err.statusCode = 400;
          throw err;
        }
        const bin = await loadBinById(endId, { forUpdate: true, client: c });
        if (!bin) {
          const err = new Error("Bin not found.");
          err.statusCode = 404;
          throw err;
        }
        const curJc = jcKey(bin.pjobcardno);
        if (curJc && curJc !== jc) {
          const err = new Error(`Bin already holds JC ${curJc}. Relieve or transfer first.`);
          err.statusCode = 409;
          throw err;
        }
        const live = await setBinLive(c, {
          id: bin.id,
          pjobcardno: jc,
          add: qty,
          actor,
          ...productionStampForBin(bin, pe),
        });
        if (writeLedger) {
          await insertPeLedger(c, {
            type: "assign",
            bindocno: pe,
            pjobcardno: jc,
            qty,
            actor,
            action: "apply",
            _endCode: bin.code,
          });
        }
        results.push({ id: Number(bin.id), code: bin.code, qty, balance_qty: live.bal });
        continue;
      }

      if (mode === "transfer") {
        if (!startId || !endId) {
          const err = new Error("Input and output bins are required.");
          err.statusCode = 400;
          throw err;
        }
        if (startId === endId) {
          const err = new Error("Input and Output bin cannot be the same.");
          err.statusCode = 400;
          throw err;
        }
        const from = await loadBinById(startId, { forUpdate: true, client: c });
        if (!from) {
          const err = new Error("Input bin not found.");
          err.statusCode = 404;
          throw err;
        }
        const to = await loadBinById(endId, { forUpdate: true, client: c });
        if (!to) {
          const err = new Error("Output bin not found.");
          err.statusCode = 404;
          throw err;
        }
        const fromJc = jcKey(from.pjobcardno) || jc;
        const fromQty = liveBal(from);
        if (!fromJc || fromQty < qty) {
          const err = new Error(
            `Input bin ${from.code || ""} has only ${fromQty}; need ${qty}.`.replace(/\s+/g, " ").trim()
          );
          err.statusCode = 400;
          throw err;
        }
        const toJc = jcKey(to.pjobcardno);
        if (toJc && toJc !== fromJc) {
          const err = new Error(`Output bin holds JC ${toJc}. Relieve it first.`);
          err.statusCode = 409;
          throw err;
        }
        const fromLive = await setBinLive(c, { id: from.id, minus: qty, actor });
        const toLive = await setBinLive(c, {
          id: to.id,
          pjobcardno: fromJc,
          add: qty,
          actor,
          ...productionStampForBin(to, pe),
        });
        if (writeLedger) {
          await insertPeLedger(c, {
            type: "transfer",
            bindocno: pe,
            pjobcardno: jc,
            qty,
            actor,
            action: "apply",
            _startCode: from.code,
            _endCode: to.code,
          });
        }
        results.push({
          start_bin: Number(from.id),
          end_bin: Number(to.id),
          qty,
          start_balance: fromLive.bal,
          end_balance: toLive.bal,
        });
        continue;
      }

      // relieve
      if (!startId) {
        const err = new Error("Input bin is required.");
        err.statusCode = 400;
        throw err;
      }
      const bin = await loadBinById(startId, { forUpdate: true, client: c });
      if (!bin) {
        const err = new Error("Bin not found.");
        err.statusCode = 404;
        throw err;
      }
      const curQty = liveBal(bin);
      if (curQty < qty) {
        const err = new Error(`Bin ${bin.code} has only ${curQty}; need ${qty}.`);
        err.statusCode = 400;
        throw err;
      }
      // Partial relieve: keep first production ref; full clear wipes stamp in setBinLive
      const live = await setBinLive(c, {
        id: bin.id,
        minus: qty,
        actor,
        ...(qty < curQty ? productionStampForBin(bin, pe) : {}),
      });
      if (writeLedger) {
        await insertPeLedger(c, {
          type: "relieve",
          bindocno: pe,
          pjobcardno: jc,
          qty,
          actor,
          action: "apply",
          _startCode: bin.code,
        });
      }
      results.push({ id: Number(bin.id), code: bin.code, qty, balance_qty: live.bal });
    }
    return results.length === 1 ? results[0] : results;
  };

  if (client) return run(client);
  return withTransaction(run);
}

/**
 * Verify live tray balance for a bin (aqty − mqty).
 * Optionally compare against expected qty; returns mismatch details.
 */
export async function verifyTrayLiveBalance(binRef, { expected = null, client = null } = {}) {
  const id = binId(binRef) || null;
  const code = !id ? binCode(binRef) : null;
  const bin = id
    ? await loadBinById(id, { client })
    : code
      ? await loadBinByCode(code, { client })
      : null;
  if (!bin) throw httpError(404, "Bin not found.");
  const aqty = Number(bin.aqty) || 0;
  const mqty = Number(bin.mqty) || 0;
  const live = liveBal(bin);
  const exp = expected != null ? Math.max(0, Number(expected) || 0) : null;
  return {
    id: Number(bin.id),
    code: bin.code,
    aqty,
    mqty,
    live,
    expected: exp,
    ok: exp == null ? true : live === exp,
    delta: exp == null ? 0 : live - exp,
  };
}

/**
 * Sync tray ledger for PE edit.
 * Assign (START): net-delta on output bins only — no full reverse+re-add (stops aqty ballooning).
 * Other modes: reverse old then apply new.
 */
export async function syncProdEntryLiveBins({
  prev = null,
  flow = null,
  docno = null,
  actor = null,
  client = null,
  writeLedger = true,
} = {}) {
  if (!prev && !flow) return null;
  const run = async (c) => {
    const mode = String(flow?.mode || "").trim().toLowerCase();
    const pe = Number(docno) > 0 ? Number(docno) : null;
    const jc = jcKey(flow?.pjobcardno ?? flow?.jc ?? prev?.pjobcardno ?? prev?.jc);
    const mac =
      Number(flow?.machine ?? flow?.maccode ?? prev?.machine) > 0
        ? Number(flow?.machine ?? flow?.maccode ?? prev?.machine)
        : null;

    /** Build transfer pair list from stored inbin/outbin (same rules as reverse). */
    const pairsFromEntry = (entry) => {
      const ins = parseEntryBinPairs(entry?.inbin).filter((p) => p.id > 0 && p.qty > 0);
      const outs = parseEntryBinPairs(entry?.outbin).filter((p) => p.id > 0 && p.qty > 0);
      if (!ins.length || !outs.length) return null;
      if (ins.length === 1) {
        return outs.map((o) => ({ inId: ins[0].id, outId: o.id, qty: o.qty }));
      }
      if (outs.length === 1) {
        return ins.map((iRow) => ({ inId: iRow.id, outId: outs[0].id, qty: iRow.qty }));
      }
      if (ins.length === outs.length) {
        return ins.map((iRow, i) => ({ inId: iRow.id, outId: outs[i].id, qty: iRow.qty || outs[i].qty }));
      }
      return null;
    };

    const pairKey = (p) => `${p.inId}>${p.outId}`;

    // START assign: net-delta on output bins.
    if (mode === "assign" && prev && flow) {
      const oldMap = new Map();
      for (const p of parseEntryBinPairs(prev.outbin)) {
        if (!(p.id > 0) || !(p.qty > 0)) continue;
        oldMap.set(p.id, (oldMap.get(p.id) || 0) + p.qty);
      }
      const newMap = new Map();
      const multi = Array.isArray(flow.lines) ? flow.lines.filter(Boolean) : [];
      const lines = multi.length ? multi : [{ end_bin: flow.end_bin, qty: flow.qty }];
      for (const line of lines) {
        const id = binId(line.end_bin ?? line.outbin);
        const qty = Math.max(0, Number(line.qty ?? flow.qty) || 0);
        if (!(id > 0) || !(qty > 0)) continue;
        newMap.set(id, (newMap.get(id) || 0) + qty);
      }
      for (const id of new Set([...oldMap.keys(), ...newMap.keys()])) {
        const delta = (newMap.get(id) || 0) - (oldMap.get(id) || 0);
        if (delta === 0) continue;
        const bin = await loadBinById(id, { forUpdate: true, client: c });
        if (!bin) throw httpError(404, "Bin not found.");
        let live;
        let action;
        let qty;
        if (delta < 0) {
          const need = Math.abs(delta);
          const bal = liveBal(bin);
          if (bal < need) {
            throw httpError(
              400,
              `Cannot reverse entry bins: ${bin.code} has only ${bal}; need ${need}. Move stock back first.`
            );
          }
          live = await setBinLive(c, { id, subAqty: need, actor });
          action = "reverse";
          qty = need;
        } else {
          const curJc = jcKey(bin.pjobcardno);
          if (curJc && jc && curJc !== jc) {
            throw httpError(409, `Bin already holds JC ${curJc}. Relieve or transfer first.`);
          }
          live = await setBinLive(c, {
            id,
            pjobcardno: jc,
            add: delta,
            actor,
            ...productionStampForBin(bin, pe),
          });
          action = "apply";
          qty = delta;
        }
        if (writeLedger) {
          await insertPeLedger(c, {
            type: "assign",
            bindocno: pe,
            pjobcardno: jc,
            qty,
            actor,
            action,
            _endCode: bin.code,
          });
        }
      }
      return true;
    }

    // MID transfer: net-delta per in→out pair when pairs unchanged; else full reverse+apply.
    if (mode === "transfer" && prev && flow) {
      const oldPairs = pairsFromEntry(prev);
      const multi = Array.isArray(flow.lines) ? flow.lines.filter(Boolean) : [];
      const newPairs = (multi.length ? multi : [{ start_bin: flow.start_bin, end_bin: flow.end_bin, qty: flow.qty }])
        .map((line) => ({
          inId: binId(line.start_bin ?? line.inbin),
          outId: binId(line.end_bin ?? line.outbin),
          qty: Math.max(0, Number(line.qty ?? flow.qty) || 0),
        }))
        .filter((p) => p.inId > 0 && p.outId > 0 && p.qty > 0);

      const oldKeys = new Set((oldPairs || []).map(pairKey));
      const newKeys = new Set(newPairs.map(pairKey));
      const samePairs =
        oldPairs &&
        oldKeys.size === newKeys.size &&
        [...oldKeys].every((k) => newKeys.has(k));

      if (samePairs) {
        const oldByKey = new Map(oldPairs.map((p) => [pairKey(p), p.qty]));
        const newByKey = new Map(newPairs.map((p) => [pairKey(p), p.qty]));
        for (const key of new Set([...oldByKey.keys(), ...newByKey.keys()])) {
          const [inIdStr, outIdStr] = key.split(">");
          const inId = Number(inIdStr);
          const outId = Number(outIdStr);
          const delta = (newByKey.get(key) || 0) - (oldByKey.get(key) || 0);
          if (delta === 0) continue;
          const from = await loadBinById(inId, { forUpdate: true, client: c });
          const to = await loadBinById(outId, { forUpdate: true, client: c });
          if (!from || !to) throw httpError(404, "Bin not found.");
          let action;
          let qty;
          if (delta > 0) {
            const fromQty = liveBal(from);
            if (fromQty < delta) {
              throw httpError(
                400,
                `Input bin ${from.code || ""} has only ${fromQty}; need ${delta}.`.replace(/\s+/g, " ").trim()
              );
            }
            await setBinLive(c, { id: inId, minus: delta, actor });
            await setBinLive(c, {
              id: outId,
              pjobcardno: jc,
              add: delta,
              actor,
              ...productionStampForBin(to, pe),
            });
            action = "apply";
            qty = delta;
          } else {
            const need = Math.abs(delta);
            const outBal = liveBal(to);
            if (outBal < need) {
              throw httpError(
                400,
                `Cannot reverse entry bins: ${to.code} has only ${outBal}; need ${need}. Move stock back first.`
              );
            }
            await setBinLive(c, { id: outId, subAqty: need, actor });
            await setBinLive(c, {
              id: inId,
              pjobcardno: jc,
              add: need,
              actor,
              ...productionStampForBin(from, pe),
            });
            action = "reverse";
            qty = need;
          }
          if (writeLedger) {
            await insertPeLedger(c, {
              type: "transfer",
              bindocno: pe,
              pjobcardno: jc,
              qty,
              actor,
              action,
              _startCode: from.code,
              _endCode: to.code,
            });
          }
        }
        return true;
      }
    }

    // END relieve: net-delta on input bins.
    if (mode === "relieve" && prev && flow) {
      const oldMap = new Map();
      for (const p of parseEntryBinPairs(prev.inbin)) {
        if (!(p.id > 0) || !(p.qty > 0)) continue;
        oldMap.set(p.id, (oldMap.get(p.id) || 0) + p.qty);
      }
      const newMap = new Map();
      const multi = Array.isArray(flow.lines) ? flow.lines.filter(Boolean) : [];
      const lines = multi.length ? multi : [{ start_bin: flow.start_bin, qty: flow.qty }];
      for (const line of lines) {
        const id = binId(line.start_bin ?? line.inbin);
        const qty = Math.max(0, Number(line.qty ?? flow.qty) || 0);
        if (!(id > 0) || !(qty > 0)) continue;
        newMap.set(id, (newMap.get(id) || 0) + qty);
      }
      for (const id of new Set([...oldMap.keys(), ...newMap.keys()])) {
        const delta = (newMap.get(id) || 0) - (oldMap.get(id) || 0);
        if (delta === 0) continue;
        const bin = await loadBinById(id, { forUpdate: true, client: c });
        if (!bin) throw httpError(404, "Bin not found.");
        let live;
        let action;
        let qty;
        if (delta > 0) {
          const bal = liveBal(bin);
          if (bal < delta) {
            throw httpError(400, `Bin ${bin.code} has only ${bal}; need ${delta}.`);
          }
          live = await setBinLive(c, { id, minus: delta, actor });
          action = "apply";
          qty = delta;
        } else {
          live = await setBinLive(c, {
            id,
            pjobcardno: jc,
            add: Math.abs(delta),
            actor,
            ...productionStampForBin(bin, pe),
          });
          action = "reverse";
          qty = Math.abs(delta);
        }
        if (writeLedger) {
          await insertPeLedger(c, {
            type: "relieve",
            bindocno: pe,
            pjobcardno: jc,
            qty,
            actor,
            action,
            _startCode: bin.code,
          });
        }
      }
      return true;
    }

    if (prev) await reverseProdEntryLiveBins(prev, { actor, client: c, writeLedger });
    if (flow) await applyProdEntryLiveBins(flow, { docno, actor, client: c, writeLedger });
    return true;
  };
  if (client) return run(client);
  return withTransaction(run);
}

/**
 * Bins for an Entry view: prefer prod_entry.inbin/outbin (id:qty);
 * legacy fallback = old prod_bin_tx.bindocno rows.
 */
export async function listEntryBinLines(docno) {
  const id = Number(docno);
  if (!(id > 0)) return [];

  const [entry] = await dbQuery(
    `SELECT inbin, outbin FROM ${T.ENTRY} WHERE docno = $1 LIMIT 1`,
    [id]
  );
  const inPairs = parseEntryBinPairs(entry?.inbin);
  const outPairs = parseEntryBinPairs(entry?.outbin);
  if (inPairs.length || outPairs.length) {
    const ids = [...new Set([...inPairs, ...outPairs].map((p) => p.id).filter((n) => Number(n) > 0))];
    const codeById = new Map();
    if (ids.length) {
      const trays = await dbQuery(
        `SELECT id, code FROM ${TM} WHERE id = ANY($1::int[])`,
        [ids]
      );
      for (const t of trays || []) codeById.set(Number(t.id), String(t.code || "").trim());
    }
    const mapPair = (p, side) => {
      const tid = Number(p.id) > 0 ? Number(p.id) : null;
      const code = tid ? codeById.get(tid) || p.code || `#${tid}` : p.code || "—";
      const qty = Number(p.qty) || 0;
      return {
        docno: id,
        id: tid,
        type: side,
        qty,
        label: code,
        inbin: side === "in" ? tid : null,
        outbin: side === "out" ? tid : null,
        start_bin: side === "in" ? tid : null,
        end_bin: side === "out" ? tid : null,
        start_code: side === "in" ? code : null,
        end_code: side === "out" ? code : null,
        note: null,
        remark: null,
      };
    };
    return [...inPairs.map((p) => mapPair(p, "in")), ...outPairs.map((p) => mapPair(p, "out"))];
  }

  // Legacy: PE used to write register rows with bindocno
  const { rows } = await dbQuery(
    `SELECT t.docno, t.type, t.inbin, t.outbin, t.qty, t.pjobcardno, t.note, t.datec,
            sb.code AS start_code, eb.code AS end_code
     FROM ${T.BIN_TX} t
     LEFT JOIN ${TM} sb ON sb.id = t.inbin
     LEFT JOIN ${TM} eb ON eb.id = t.outbin
     WHERE t.bindocno = $1
     ORDER BY t.docno ASC`,
    [id]
  );

  return (rows || []).map((r) => {
    const type = String(r.type || "").trim().toLowerCase();
    const qty = Number(r.qty) || 0;
    const startCode = String(r.start_code || "").trim() || null;
    const endCode = String(r.end_code || "").trim() || null;
    let label = endCode || startCode || "—";
    if (type === "transfer" && startCode && endCode) label = `${startCode} → ${endCode}`;
    else if (type === "relieve" && startCode) label = startCode;
    else if (type === "assign" && endCode) label = endCode;
    const docnoVal = Number(r.docno);
    return {
      docno: docnoVal,
      id: docnoVal,
      type,
      qty,
      label,
      inbin: r.inbin != null ? Number(r.inbin) : null,
      outbin: r.outbin != null ? Number(r.outbin) : null,
      start_bin: r.inbin != null ? Number(r.inbin) : null,
      end_bin: r.outbin != null ? Number(r.outbin) : null,
      start_code: startCode,
      end_code: endCode,
      note: r.note || null,
      remark: r.note || null,
    };
  });
}