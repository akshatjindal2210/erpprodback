/**
 * Bin Manage register — assign / transfer / relieve / location / list / reports.
 */
import dbQuery, { withTransaction } from "../../../../../config/db/db.js";
import { ENGINEERING_TABLES as E, IMS_TABLES, PRODUCTION_TABLES as T } from "../../../../../config/db/dbTables.js";
import { TM, TYPES, MODES, LOG_TYPES, LOG_SOURCES, binId, binCode, jcKey, numQty, resolveInBin, resolveOutBin, resolveDocno, resolveRemark, resolveLocid, resolveLiveStamp, liveBal, loadBinById, setBinLive, insertBinTxLog, ACTIVE_BIN, BIN_LIVE_QTY, BIN_OCCUPIED,
  BIN_VACANT, BIN_PENDING_LIVE, CODE_NATURAL_ORDER, cmpBinCode, POOL_FILTERS, LIVE_PE_JOINS, LIVE_PE_SELECT, mapTrayPoolRow, withJcQtyKg, httpError,
  linkMeta, peJoinFields,
} from "./binTrayLive.model.js";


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

/** Bin Manage register write → append-only history. */
async function logBinManageTx(client, saved, { startCode = null, endCode = null, actor = null } = {}) {
  if (!saved?.docno) return null;
  return insertBinTxLog(client, {
    type: saved.type,
    source: "bin_manage",
    sourceref: saved.docno,
    pjobcardno: saved.pjobcardno,
    startcode: startCode || saved.data?.start_code || null,
    endcode: endCode || saved.data?.end_code || null,
    note: saved.note,
    actor: actor || saved.userc,
  });
}

/** Editable Bin Manage register row. */
async function insertRegister(client, row) {
  const q = client?.query ? client.query.bind(client) : dbQuery;
  const { rows } = await q(
    `INSERT INTO ${T.BIN_TRANSACTION} (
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

    // Live 0 but JC/stamp left after full transfer → relieve clears stamp only.
    if (curJc && !(curQty > 0)) {
      const link = linkMeta(input);
      const saved = await insertRegister(client, {
        type: "relieve",
        outbin: Number(bin.id),
        pjobcardno: curJc,
        qty: 0,
        note: resolveRemark(input),
        actor: input.actor,
        maccode: link.maccode ?? null,
        bindocno: link.bindocno ?? null,
        _endCode: bin.code,
      });
      await setBinLive(client, { id: bin.id, actor: input.actor, clear: true });
      await logBinManageTx(client, saved, {
        endCode: bin.code,
        actor: input.actor,
      });
      return { ...saved, balance_qty: 0 };
    }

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
      clearOnZero: true,
      ...(relieveQty < curQty ? stamp : {}),
    });
    const bal = live.bal ?? Math.max(0, curQty - relieveQty);
    await logBinManageTx(client, saved, {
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
        if (curJc && !(curQty > 0)) {
          await setBinLive(client, { id: bin.id, actor, clear: true });
          applied.push({
            end_bin: Number(bin.id),
            outbin: Number(bin.id),
            code: bin.code,
            pjobcardno: curJc,
            qty: 0,
            balance_qty: 0,
          });
          continue;
        }
        const relieveQty = line.qty != null ? numQty(line.qty) : curQty;
        if (!(relieveQty > 0)) throw httpError(400, `Line ${n}: relieve qty must be > 0.`);
        if (relieveQty > curQty) throw httpError(400, `Line ${n}: only ${curQty} on ${bin.code}.`);
        const live = await setBinLive(client, {
          id: bin.id,
          minus: relieveQty,
          actor,
          clearOnZero: true,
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
    await logBinManageTx(client, saved, {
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
  // Register = Bin Manage only (legacy PE ledger rows excluded; new PE writes prod_bin_transaction_log).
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
     FROM ${T.BIN_TRANSACTION} m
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
  bin = null,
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
  // One bin's entries (bin code)
  const binKey = binCode(bin);
  if (binKey) {
    where.push(`UPPER(TRIM(l.bincode)) = $${i++}`);
    vals.push(binKey);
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
        OR l.startcode ILIKE $${i} OR l.endcode ILIKE $${i} OR l.bincode ILIKE $${i}
        OR l.sourceref::text ILIKE $${i}
        OR CONCAT('PE#', COALESCE(l.sourceref::text, '')) ILIKE $${i})`
    );
    vals.push(`%${journeyQ}%`);
    i++;
  } else if (search && String(search).trim()) {
    where.push(
      `(l.pjobcardno ILIKE $${i} OR l.note ILIKE $${i} OR l.userc ILIKE $${i}
        OR l.startcode ILIKE $${i} OR l.endcode ILIKE $${i} OR l.bincode ILIKE $${i}
        OR l.sourceref::text ILIKE $${i})`
    );
    vals.push(`%${String(search).trim()}%`);
    i++;
  }

  const rows = await dbQuery(
    `SELECT l.*, COUNT(*) OVER()::int AS _total
     FROM ${T.BIN_TRANSACTION_LOG} l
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
      // Bin entry: in (aqty) / out (mqty) for this bin — null on old event-only rows
      bindocno: r.bindocno != null ? Number(r.bindocno) : null,
      bincode: r.bincode ?? null,
      aqty: r.aqty != null ? Number(r.aqty) : null,
      mqty: r.mqty != null ? Number(r.mqty) : null,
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
     FROM ${T.BIN_TRANSACTION} m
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
 * PE ledger rows (bindocno) are blocked — change them from Production Entry.
 */
export async function updateBinManage(input = {}) {
  const rowId = resolveDocno(input);
  if (!rowId) throw httpError(400, "id is required.");
  const actor = input.actor || null;

  return withTransaction(async (client) => {
    const { rows: existingRows } = await client.query(
      `SELECT * FROM ${T.BIN_TRANSACTION} WHERE docno = $1 FOR UPDATE`,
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
      `UPDATE ${T.BIN_TRANSACTION}
       SET note = $2, usere = $3, datee = NOW()
       WHERE docno = $1
       RETURNING *`,
      [rowId, note, actor]
    );
    return withRegisterAliases(rows[0]);
  });
}


/**
 * Pending = live PRD bins with JC but qty 0 (awaiting production).
 * Register = DB prod_bin_transaction only.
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
      `SELECT * FROM ${T.BIN_TRANSACTION} WHERE docno = $1 FOR UPDATE`,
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
          `SELECT docno FROM ${T.BIN_TRANSACTION}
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
    await insertBinTxLog(client, {
      type: "delete",
      source: "bin_manage",
      sourceref: rowId,
      pjobcardno: existing.pjobcardno || null,
      startcode: startBin?.code || null,
      endcode: endBin?.code || null,
      note: resolveRemark({ note: existing.note, remark: existing.remark }) || null,
      actor,
    });

    const { rows } = await client.query(
      `DELETE FROM ${T.BIN_TRANSACTION} WHERE docno = $1 RETURNING docno`,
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
     FROM ${T.BIN_TRANSACTION} m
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
       FROM ${T.BIN_TRANSACTION} m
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
