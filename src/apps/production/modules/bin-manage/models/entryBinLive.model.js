/**
 * Production Entry ↔ live bins — apply / sync / reverse + picker helpers.
 */
import dbQuery, { withTransaction } from "../../../../../config/db/db.js";
import { PRODUCTION_TABLES as T } from "../../../../../config/db/dbTables.js";
import { listLinkedSetupBins } from "./binRegister.model.js";
import { TM, TYPES, binId, binCode, jcKey, liveBal, loadBinById, loadBinByCode, setBinLive, trayIsCleared, insertBinTxLog, peStamp, BIN_LIVE_QTY, BIN_OCCUPIED, BIN_VACANT, cmpBinCode, LIVE_PE_JOINS,
  LIVE_PE_SELECT, peJoinFields, binQtyKg, httpError, trayQtyFromRow, jcNorm, ACTIVE_BIN,
} from "./binTrayLive.model.js";


/**
 * PE bin process gate (dropdown + scan):
 * - Output → Free, or same JC + same run_proc.
 * - Input  → same JC + stock + next_proc = current run_proc.
 */
/**
 * `run_stage` = current stage; `prev_stage` = stage of the route step before it (input bins come from there).
 * A process may repeat in another stage: when the bin and the run both know the stage, it must match too.
 */
export function assertTrayEligibleForPe(tray, { jc = null, role = "output", run_proc = null, run_stage = null, prev_stage = null } = {}) {
  const wantJc = jcKey(jc);
  const wantRole = String(role || "output").toLowerCase() === "input" ? "input" : "output";
  const run = Number(run_proc);
  const runStage = Number(run_stage) > 0 ? Number(run_stage) : null;
  const prevStage = Number(prev_stage) > 0 ? Number(prev_stage) : null;
  const code = String(tray?.code || "").trim() || "Bin";
  const trayJc = jcKey(tray?.pjobcardno);
  const qty = trayQtyFromRow(tray);
  const pe = peJoinFields(tray);
  const trayRun = pe.run_proc;
  const trayNext = pe.next_proc;
  const trayRunStage = pe.run_stage;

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
      if (prevStage && trayRunStage && trayRunStage !== prevStage) {
        throw httpError(409, `${code} stock is from Stage ${trayRunStage}; Stage ${runStage} takes stock from Stage ${prevStage}. Pick the matching Input bin.`);
      }
      return;
    }
    if (trayRun != null && trayRun > 0 && trayRun !== run) {
      throw httpError(409, `${code} run process (${trayRun}) does not feed current process ${run}.`);
    }
    return;
  }

  // output: free always OK; same JC only when run_proc matches current
  const vacant = !trayJc && !(qty > 0);
  if (vacant) return;
  if (trayJc && wantJc && jcNorm(trayJc) === jcNorm(wantJc)) {
    if (trayRun != null && trayRun > 0 && trayRun !== run) {
      throw httpError(
        409,
        `${code} is stamped for run process ${trayRun}, not ${run}. Pick a matching Output bin or a free bin.`
      );
    }
    if (trayRun === run && runStage && trayRunStage && trayRunStage !== runStage) {
      throw httpError(409, `${code} is stamped for Stage ${trayRunStage}, not current Stage ${runStage}. Pick a matching Output bin or a free bin.`);
    }
    return;
  }
  if (trayRun != null && trayRun > 0 && trayRun !== run) {
    throw httpError(
      409,
      `${code} is stamped for run process ${trayRun}, not ${run}. Pick a matching Output bin or a free bin.`
    );
  }
}

function trayPassesPeFilter(tray, { jc = null, role = "output", run_proc = null, run_stage = null, prev_stage = null } = {}) {
  try {
    assertTrayEligibleForPe(tray, { jc, role, run_proc, run_stage, prev_stage });
    return true;
  } catch {
    return false;
  }
}

/**
 * Undo qty that left a tray via minus (transfer / relieve).
 * - New ledger (mqty > 0) → subMqty
 * - Cleared or old compact (mqty 0) → add back (+ stamp)
 */
async function restoreMinusQty(c, { id, qty, jc, actor, pe = null, other = null } = {}) {
  const need = Math.max(0, Number(qty) || 0);
  if (!(need > 0) || !(Number(id) > 0)) return null;
  const bin = await loadBinById(id, { forUpdate: true, client: c });
  if (!bin) throw httpError(404, "Bin not found.");
  const m = Number(bin.mqty) || 0;
  if (trayIsCleared(bin)) {
    await setBinLive(c, {
      id,
      pjobcardno: jc,
      add: need,
      actor,
      ...peStamp("production", bin, pe, other),
    });
  } else if (m > 0) {
    const take = Math.min(m, need);
    await setBinLive(c, { id, subMqty: take, actor });
    if (need > take) {
      await setBinLive(c, {
        id,
        pjobcardno: jc,
        add: need - take,
        actor,
        ...peStamp("production", bin, pe, other),
      });
    }
  } else {
    await setBinLive(c, {
      id,
      pjobcardno: jc,
      add: need,
      actor,
      ...peStamp("production", bin, pe, other),
    });
  }
  return bin;
}

/**
 * Undo aqty on an output tray for PE reverse/sync/delete.
 * Takes only live balance (stock may already have moved to next process).
 * When live hits 0, wipe stamp so Free dropdown works — only for this PE's stamp
 * (or transfer outs that keep parent ref). Never wipe another PE's empty stamp.
 * Returns { bin, take } — take can be 0; caller still may update the entry.
 */
async function reverseOutAqtyAvailable(c, { id, need, actor, pe = null } = {}) {
  const qtyNeed = Math.max(0, Number(need) || 0);
  const bin = await loadBinById(id, { forUpdate: true, client: c });
  if (!bin) throw httpError(404, "Output bin not found.");
  const take = Math.min(liveBal(bin), qtyNeed);
  const peKey = Number(pe) > 0 ? String(Number(pe)) : "";
  const refKey = String(bin.ref || "").trim();
  const et = String(bin.entrytype || "").trim().toLowerCase();
  // Own stamp, or MID transfer out (ref often = parent PE).
  const stampOurs = !refKey || (peKey && refKey === peKey) || et === "transfer";

  if (take > 0) {
    await setBinLive(c, { id, subAqty: take, actor, clearOnZero: stampOurs });
    return { bin, take };
  }
  // Stock already gone — clear leftover JC / entrytype / ref so bin is Free again.
  if (stampOurs && !(liveBal(bin) > 0) && (jcKey(bin.pjobcardno) || bin.entrytype || bin.ref)) {
    await setBinLive(c, { id, actor, clear: true });
  }
  return { bin, take };
}

/** After PE reverse/delete: wipe empty trays still stamped with this PE docno. */
async function clearEmptyTraysForPe(c, pe, actor) {
  const id = Number(pe);
  if (!(id > 0)) return;
  const q = c?.query ? (sql, params) => c.query(sql, params).then((r) => r.rows) : (sql, params) => dbQuery(sql, params);
  const rows = await q(
    `SELECT t.id
     FROM ${TM} t
     WHERE ${ACTIVE_BIN}
       AND TRIM(COALESCE(t.ref, '')) = $1::text
       AND ${BIN_LIVE_QTY} = 0
       AND (
         NULLIF(TRIM(COALESCE(t.pjobcardno, '')), '') IS NOT NULL
         OR NULLIF(TRIM(COALESCE(t.entrytype, '')), '') IS NOT NULL
         OR NULLIF(TRIM(COALESCE(t.ref, '')), '') IS NOT NULL
       )`,
    [String(id)]
  );
  for (const r of rows || []) {
    if (Number(r.id) > 0) await setBinLive(c, { id: Number(r.id), actor, clear: true });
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
 * Entry picker candidates:
 * - output → Free, or same JC + same run_proc
 * - input  → same JC + stock + next_proc = current run
 */
export async function listEntryBinOptions({
  pjobcardno = null,
  machine = null,
  role = "output",
  run_proc = null,
  run_stage = null,
  prev_stage = null,
  search = null,
  limit = 80,
} = {}) {
  const jc = jcKey(pjobcardno);
  const mac = Number(machine) > 0 ? Number(machine) : null;
  const want = String(role || "output").toLowerCase() === "input" ? "input" : "output";
  const safeLimit = Math.min(200, Math.max(1, Number(limit) || 80));
  const q = String(search || "").trim();
  const byId = new Map();
  // Skip IMS map on picker path — FE already has form.gweight for chip kg labels.
  const gweight = null;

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
    const pe = peJoinFields(row);
    const kg = group === "same_jc" && qty > 0 ? binQtyKg(gweight, qty) : null;
    // Short label: code · qty · kg  |  Free
    const tag =
      group === "same_jc" && qty > 0
        ? `${qty}${kg != null ? ` · ${kg} kg` : ""}`
        : group === "machine"
          ? "Machine"
          : group === "same_jc"
            ? "Same JC"
            : "Free";
    byId.set(id, {
      id,
      code,
      pjobcardno: pjc,
      aqty: Number(row.aqty) || 0,
      mqty: row.mqty != null ? Number(row.mqty) : null,
      qty,
      kg,
      locid: row.locid != null ? Number(row.locid) : null,
      occupied,
      group,
      label: `${code} · ${tag}`,
      ...pe,
    });
  };

  const runProc = Number(run_proc) > 0 ? Number(run_proc) : null;
  const peFilter = { role: want, run_proc: runProc, run_stage, prev_stage, jc };
  // Picker: cheap code order in SQL; final sort uses cmpBinCode (numeric) in JS.
  const pickOrder = `t.code ASC NULLS LAST, t.id ASC`;

  const tasks = [];
  if (jc) {
    tasks.push(
      dbQuery(
        `SELECT t.id, t.code, t.pjobcardno, t.aqty, t.mqty, t.locid,
                ${BIN_LIVE_QTY} AS qty,
                (${BIN_OCCUPIED}) AS occupied,
                ${LIVE_PE_SELECT}
         FROM ${TM} t
         ${LIVE_PE_JOINS}
         WHERE ${ACTIVE_BIN} AND t.pjobcardno = $1
         ORDER BY ${BIN_LIVE_QTY} DESC, ${pickOrder}
         LIMIT $2`,
        [jc, safeLimit]
      ).then((same) => ({ kind: "same", same }))
    );
    tasks.push(
      listLinkedSetupBins({ pjobcardno: jc, machine: mac }).then((linked) => ({
        kind: "linked",
        linked,
      }))
    );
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
    tasks.push(
      dbQuery(
        `SELECT t.id, t.code, t.pjobcardno, t.aqty, t.mqty, t.locid,
                ${BIN_LIVE_QTY} AS qty, false AS occupied
         FROM ${TM} t
         WHERE ${where.join(" AND ")}
         ORDER BY ${pickOrder}
         LIMIT $${i}`,
        [...vals, safeLimit]
      ).then((free) => ({ kind: "free", free }))
    );
  } else if (q) {
    tasks.push(
      dbQuery(
        `SELECT t.id, t.code, t.pjobcardno, t.aqty, t.mqty, t.locid,
                ${BIN_LIVE_QTY} AS qty,
                (${BIN_OCCUPIED}) AS occupied,
                ${LIVE_PE_SELECT}
         FROM ${TM} t
         ${LIVE_PE_JOINS}
         WHERE ${ACTIVE_BIN}
           AND (t.code ILIKE $1 OR t.pjobcardno ILIKE $1 OR t.id::text ILIKE $1)
         ORDER BY ${pickOrder}
         LIMIT $2`,
        [`%${q}%`, safeLimit]
      ).then((found) => ({ kind: "search", found }))
    );
  }

  const parts = await Promise.all(tasks);
  for (const part of parts) {
    if (part.kind === "same") {
      for (const r of part.same || []) {
        const live = Number(r.qty) || 0;
        // Input: need stock + next_proc. Output: same JC + run_proc (free added below).
        if (want === "input" && !(live > 0)) continue;
        if (!trayPassesPeFilter({ ...r, qty: live, ...peJoinFields(r) }, peFilter)) continue;
        push(r, "same_jc");
      }
    } else if (part.kind === "linked") {
      const linked = part.linked || {};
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
    } else if (part.kind === "free") {
      for (const r of part.free || []) push(r, "free");
    } else if (part.kind === "search") {
      for (const r of part.found || []) {
        const live = Number(r.qty) || 0;
        const group = jc && jcKey(r.pjobcardno) === jc ? "same_jc" : live > 0 ? "same_jc" : "free";
        if (group !== "free" && !trayPassesPeFilter({ ...r, qty: live, ...peJoinFields(r) }, peFilter)) continue;
        push(r, group);
      }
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

/** PE qty/bin impact → append-only tx log only.
 * Ref / bins / apply|reverse live in sourceref, startcode/endcode, signed aqty/mqty.
 * `note` is plain remark only (no PE#|action=|in=|out= encoding). */
async function insertPeLedger(client, row = {}) {
  const pe = Number(row.bindocno) > 0 ? Number(row.bindocno) : null;
  const remark = String(row.note ?? row.remark ?? "").trim() || null;
  return insertBinTxLog(client, {
    type: row.type,
    source: "production_entry",
    sourceref: pe,
    pjobcardno: row.pjobcardno || null,
    startcode: row._startCode || null,
    endcode: row._endCode || null,
    note: remark,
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
     FROM ${T.BIN_TRANSACTION}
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
 * Appends reverse rows to prod_bin_transaction_log only (never the editable register).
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
    if (!inPairs.length && !outPairs.length) {
      // Still wipe empty trays stamped with this PE (orphan JC after delete).
      await clearEmptyTraysForPe(c, pe, actor);
      return null;
    }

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

    let result = null;

    if (!ins.length && outs.length) {
      // assign reverse = undo aqty add (only what's still on the tray)
      for (const p of outs) {
        if (!(p.qty > 0)) continue;
        const { bin, take } = await reverseOutAqtyAvailable(c, { id: p.id, need: p.qty, actor, pe });
        if (writeLedger && (take > 0 || p.qty > 0)) {
          await insertPeLedger(c, {
            type: "assign",
            bindocno: pe,
            pjobcardno: jc,
            qty: take > 0 ? take : p.qty,
            actor,
            action: "reverse",
            _endCode: bin.code,
          });
        }
      }
      result = { mode: "assign", reversed: outs.length };
    } else if (ins.length && !outs.length) {
      // relieve reverse: restore stock that was minused out
      for (const p of ins) {
        if (!(p.qty > 0)) continue;
        const bin = await restoreMinusQty(c, { id: p.id, qty: p.qty, jc, actor, pe });
        if (writeLedger) {
          await insertPeLedger(c, {
            type: "relieve",
            bindocno: pe,
            pjobcardno: jc,
            qty: p.qty,
            actor,
            action: "reverse",
            _startCode: bin?.code,
          });
        }
      }
      result = { mode: "relieve", reversed: ins.length };
    } else {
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
        // transfer reverse: take what's still on out; restore that much to in (stock may have moved on)
        const { bin: out, take } = await reverseOutAqtyAvailable(c, { id: p.outId, need: p.qty, actor, pe });
        const inBin =
          take > 0
            ? await restoreMinusQty(c, {
                id: p.inId,
                qty: take,
                jc,
                actor,
                pe,
                other: out,
              })
            : await loadBinById(p.inId, { client: c });
        if (writeLedger) {
          await insertPeLedger(c, {
            type: "transfer",
            bindocno: pe,
            pjobcardno: jc,
            qty: p.qty,
            actor,
            action: "reverse",
            _startCode: inBin?.code,
            _endCode: out.code,
          });
        }
        reversed += 1;
      }
      result = { mode: "transfer", reversed };
    }

    // PE delete/edit: empty trays still pointing at this PE → Free for dropdown.
    await clearEmptyTraysForPe(c, pe, actor);
    return result;
  };

  if (client) return run(client);
  return withTransaction(run);
}

/**
 * Production Entry → live tray (aqty/mqty + stamp) + append-only prod_bin_transaction_log.
 * Log rows use sourceref = PE docno; apply|reverse is signed aqty/mqty (never overwrite).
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
          ...peStamp("production", bin, pe),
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
          ...peStamp("transfer", from, pe, to),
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
      // Partial: mqty += qty keep stamp. Full: clearOnZero wipes aqty/mqty/ref/entrytype.
      const live = await setBinLive(c, {
        id: bin.id,
        minus: qty,
        actor,
        clearOnZero: true,
        ...(qty < curQty ? peStamp("production", bin, pe) : {}),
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
          // Stock may already have left this tray — reverse only what's still there.
          const { bin: liveBin, take } = await reverseOutAqtyAvailable(c, { id, need, actor, pe });
          live = liveBin;
          action = "reverse";
          qty = take > 0 ? take : need;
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
            ...peStamp("production", bin, pe),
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
            _endCode: (live?.code || bin.code),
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
              ...peStamp("transfer", from, pe, to),
            });
            action = "apply";
            qty = delta;
          } else {
            const need = Math.abs(delta);
            // Output stock often already moved to next process — reverse available only.
            const { take } = await reverseOutAqtyAvailable(c, { id: outId, need, actor, pe });
            if (take > 0) {
              await restoreMinusQty(c, { id: inId, qty: take, jc, actor, pe, other: to });
            }
            action = "reverse";
            qty = take > 0 ? take : need;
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
          live = await setBinLive(c, { id, minus: delta, actor, clearOnZero: true });
          action = "apply";
          qty = delta;
        } else {
          const need = Math.abs(delta);
          await restoreMinusQty(c, { id, qty: need, jc, actor, pe });
          live = { bal: liveBal(await loadBinById(id, { client: c })) };
          action = "reverse";
          qty = need;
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
 * legacy fallback = old prod_bin_transaction.bindocno rows.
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
     FROM ${T.BIN_TRANSACTION} t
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
