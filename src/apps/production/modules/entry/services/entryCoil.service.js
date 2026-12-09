/**
 * PE coils (shop floor): soft qty hold · lot by heat · consume → IPR.
 * Store only { coil_no_uid, qty, lot, consume } — never heat.
 */
import dbQuery from "../../../../../config/db/db.js";
import { PRODUCTION_TABLES as T, RMSTORE_TABLES as R } from "../../../../../config/db/dbTables.js";
import { findCoilByUid, findCoils, processConsumeCoils } from "../../../../rmstore/modules/coil/models/coil.model.js";
import {
  IPR_STAGE,
  IPR_TYPE,
  insertInProcessRequest,
} from "../../../../rmstore/modules/in-process-request/models/inProcessRequest.model.js";
import { parseCoilLines, serializeCoilLines } from "../models/entry.model.js";

function httpErr(status, message) {
  return Object.assign(new Error(message), { status, statusCode: status });
}

function jcKey(v) {
  const s = String(v ?? "").trim();
  return s || null;
}

function sameJc(a, b) {
  const x = jcKey(a);
  const y = jcKey(b);
  if (!x || !y) return true;
  return x.replace(/^JC[\s\-]*/i, "").toUpperCase() === y.replace(/^JC[\s\-]*/i, "").toUpperCase();
}

function isSuperAdmin(user) {
  const t = String(user?.type || user?.role || "").toLowerCase().trim();
  return t === "super_admin";
}

/** Soft holds (consume=false). Consumed PE lines already cut RM qty. Legacy CSV (no qty) = full hold. */
async function peSoftHoldByCoilUid(excludeDocno = null) {
  const rows = await dbQuery(
    `SELECT docno, coildocnos FROM ${T.ENTRY}
     WHERE NULLIF(TRIM(COALESCE(coildocnos, '')), '') IS NOT NULL`
  );
  const map = new Map();
  const exclude = Number(excludeDocno) > 0 ? Number(excludeDocno) : null;
  for (const r of rows || []) {
    const docno = Number(r.docno);
    if (exclude && docno === exclude) continue;
    for (const line of parseCoilLines(r)) {
      if (line.consume) continue;
      const key = line.coil_no_uid.toLowerCase();
      const qty = Number(line.qty);
      if (!(qty > 0)) {
        map.set(key, Infinity); // old CSV link — block reuse
        continue;
      }
      const prev = map.get(key) || 0;
      if (prev === Infinity) continue;
      map.set(key, prev + qty);
    }
  }
  return map;
}

function heatKey(uid, heat) {
  const h = String(heat || "").trim().toLowerCase();
  if (h) return h;
  return `__uid:${String(uid || "").trim().toLowerCase()}`;
}

/**
 * Lots already stored on PE. Heat is read from the coil's MRN (not stored on PE).
 * Same heat keeps the smallest lot. next = max lot + 1 (or 1).
 */
async function savedLotsByHeat() {
  const rows = await dbQuery(
    `SELECT coildocnos FROM ${T.ENTRY}
     WHERE NULLIF(TRIM(COALESCE(coildocnos, '')), '') IS NOT NULL
       AND LEFT(TRIM(coildocnos), 1) = '['`
  );
  const lines = [];
  let max = 0;
  for (const r of rows || []) {
    for (const line of parseCoilLines(r)) {
      const lot = Number(line.lot);
      if (!(lot > 0)) continue;
      if (lot > max) max = lot;
      lines.push(line);
    }
  }
  const byHeat = new Map();
  if (!lines.length) return { byHeat, next: 1 };

  const uids = [...new Set(lines.map((l) => l.coil_no_uid.toLowerCase()))];
  const heats = await dbQuery(
    `SELECT LOWER(c.coil_no_uid) AS uid,
            COALESCE(NULLIF(TRIM(m.heat_no), ''), NULLIF(TRIM(m.coil_no), '')) AS heat_no
     FROM ${R.COIL_TABLE} c
     LEFT JOIN ${R.MRN} m ON m.uid = c.mrn_uid
     WHERE LOWER(c.coil_no_uid) = ANY($1::text[])`,
    [uids]
  );
  const heatByUid = new Map(
    (heats || []).map((h) => [String(h.uid), h.heat_no ? String(h.heat_no).trim() : ""])
  );
  for (const line of lines) {
    const key = heatKey(line.coil_no_uid, heatByUid.get(line.coil_no_uid.toLowerCase()));
    const lot = Math.floor(Number(line.lot));
    const prev = byHeat.get(key);
    if (prev == null || lot < prev) byHeat.set(key, lot);
  }
  return { byHeat, next: max + 1 };
}

function lotForHeat(row, saved) {
  const known = saved?.byHeat?.get(heatKey(row?.coil_no_uid, row?.heat_no));
  return known > 0 ? known : null;
}

function slimCoilRow(c, holdQty = 0, lot = null, { ignoreHold = false } = {}) {
  const uid = String(c?.coil_no_uid || "").trim();
  const live = Number(c?.qty);
  const status = String(c?.status || "").toLowerCase() || "out";
  const hold = ignoreHold ? 0 : holdQty === Infinity ? Infinity : Number(holdQty) || 0;
  const available = !Number.isFinite(live)
    ? null
    : hold === Infinity
      ? 0
      : Math.max(0, live - hold);
  return {
    coil_no_uid: uid,
    qty: Number.isFinite(live) ? live : null,
    available_qty: available,
    status,
    heat_no: c?.heat_no ? String(c.heat_no).trim() : null,
    label:
      status === "consumed"
        ? `${uid}${c?.heat_no ? ` | ${String(c.heat_no).trim()}` : ""} | consumed`
        : `${uid}${available != null ? ` · ${available}` : ""}${c?.heat_no ? ` · ${String(c.heat_no).trim()}` : ""}`,
    ...(Number(lot) > 0 ? { lot: Math.floor(Number(lot)) } : {}),
  };
}

function assertShopFloorCoil(coil, uid, jc, { allowConsumed = false } = {}) {
  if (!coil) throw httpErr(400, `Coil ${uid} not found.`);
  const status = String(coil.status || "").toLowerCase();
  if (!(status === "out" && Number(coil.out_uid) > 0) && !(allowConsumed && status === "consumed")) {
    throw httpErr(400, `Coil ${uid} is not on shop floor.`);
  }
  if (!sameJc(coil.pjobcardno, jc)) {
    throw httpErr(400, `Coil ${uid} is issued for JC ${coil.pjobcardno}, not ${jc}.`);
  }
}

export async function listEntryCoilOptions(body = {}, user = null) {
  const jc = jcKey(body.jc ?? body.pjobcardno);
  if (!jc) throw httpErr(400, "Job card is required.");

  const sa = isSuperAdmin(user);
  const excludeDocno = body.exclude_docno ?? body.docno ?? body.id;
  const search = String(body.search || "").trim() || undefined;
  const limit = Math.min(200, Math.max(1, Number(body.limit) || 80));

  const poolOut = await findCoils({
    filters: { shop_floor: true, pjobcardno: jc, status: "out" },
    search,
    page: 1,
    limit,
    permission: {},
  });
  const byUid = new Map();
  for (const c of poolOut?.data || []) {
    const key = String(c.coil_no_uid || "").trim().toLowerCase();
    if (key) byUid.set(key, c);
  }
  if (sa) {
    const poolConsumed = await findCoils({
      filters: { pjobcardno: jc, status: "consumed" },
      search,
      page: 1,
      limit,
      permission: {},
    });
    for (const c of poolConsumed?.data || []) {
      const key = String(c.coil_no_uid || "").trim().toLowerCase();
      if (key && !byUid.has(key)) byUid.set(key, c);
    }
  }

  const [holds, savedLots] = await Promise.all([
    peSoftHoldByCoilUid(excludeDocno),
    savedLotsByHeat(),
  ]);
  let data = [...byUid.values()].map((c) => {
    const uid = String(c.coil_no_uid || "").trim();
    return slimCoilRow(c, holds.get(uid.toLowerCase()) || 0, lotForHeat(c, savedLots), {
      ignoreHold: sa,
    });
  });

  // Normal: pending (available) only. SA: also show consumed (view only — no re-consume).
  data = data.filter((r) => {
    if (sa && r.status === "consumed") return true;
    return r.available_qty == null || r.available_qty > 0;
  });

  if (search) {
    const needle = search.toLowerCase();
    data = data.filter((r) =>
      [r.coil_no_uid, r.heat_no, r.label].some((v) => String(v || "").toLowerCase().includes(needle))
    );
  }

  return { data, total: data.length, next_lot: savedLots.next };
}

export async function scanEntryCoil(body = {}, user = null) {
  const raw = String(body.code ?? body.coil_no_uid ?? body.raw ?? "").trim();
  if (!raw) throw httpErr(400, "Coil scan is required.");

  const sa = isSuperAdmin(user);
  const coil = await findCoilByUid(raw);
  const jc = jcKey(body.jc ?? body.pjobcardno);
  // SA may scan consumed coils to select (view) — not to consume again.
  assertShopFloorCoil(coil, raw, jc, { allowConsumed: sa });

  const excludeDocno = body.exclude_docno ?? body.docno ?? body.id;
  const [holds, savedLots] = await Promise.all([
    peSoftHoldByCoilUid(excludeDocno),
    savedLotsByHeat(),
  ]);
  const uid = String(coil.coil_no_uid || "").trim();
  const row = slimCoilRow(coil, holds.get(uid.toLowerCase()) || 0, lotForHeat(coil, savedLots), {
    ignoreHold: sa,
  });
  if (row.status !== "consumed" && row.available_qty != null && row.available_qty <= 0) {
    throw httpErr(400, `Coil ${uid} has no remaining qty.`);
  }
  return { data: row, next_lot: savedLots.next };
}

export async function assertEntryCoilsAllowed(body = {}, user = null, { excludeDocno = null } = {}) {
  const lines = parseCoilLines(body);
  if (!lines.length) return { coildocnos: null, lines: [] };

  const sa = isSuperAdmin(user);
  const jc = jcKey(body.jc ?? body.pjobcardno);
  const exclude =
    Number(excludeDocno ?? body.docno ?? body.id) > 0
      ? Number(excludeDocno ?? body.docno ?? body.id)
      : null;
  const holds = await peSoftHoldByCoilUid(exclude);
  const seen = new Set();
  const out = [];

  for (const line of lines) {
    const key = line.coil_no_uid.toLowerCase();
    if (seen.has(key)) throw httpErr(400, `Duplicate coil ${line.coil_no_uid}.`);
    seen.add(key);

    const coil = await findCoilByUid(line.coil_no_uid);
    const status = String(coil?.status || "").toLowerCase();
    // Edit re-save after consume: coil may already be status=consumed.
    assertShopFloorCoil(coil, line.coil_no_uid, jc, {
      allowConsumed: sa || status === "consumed" || Boolean(line.consume),
    });

    const live = Number(coil.qty);
    const holdRaw = sa ? 0 : holds.get(key) || 0;
    const available = !Number.isFinite(live)
      ? null
      : holdRaw === Infinity
        ? 0
        : Math.max(0, live - holdRaw);
    // Stock left → full available. Else keep PE qty (edit / already-consumed select).
    const useQty =
      available != null && available > 0
        ? available
        : Number(line.qty) > 0
          ? Number(line.qty)
          : 0;
    const lot = Number(line.lot);
    // Consumed coil: select OK; keep consume=true so soft-hold skips; IPR skips status=consumed.
    const consume = status === "consumed" ? true : Boolean(line.consume);

    if (!(useQty > 0) && status !== "consumed") {
      throw httpErr(400, `Coil ${line.coil_no_uid}: no available qty.`);
    }
    if (!(lot > 0)) throw httpErr(400, `Coil ${line.coil_no_uid}: lot required.`);

    out.push({
      coil_no_uid: line.coil_no_uid,
      qty: useQty > 0 ? useQty : Math.max(0, Number(line.qty) || 0),
      lot: Math.floor(lot),
      consume,
      _coil: coil,
    });
  }

  return { coildocnos: serializeCoilLines(out), lines: out };
}

/** After PE save: IPR consume for checked lines. */
export async function consumePeCoilsViaIpr(lines = [], { actor = "user", jc = null, docno = null } = {}) {
  const todo = (lines || []).filter((l) => l.consume && Number(l.qty) > 0);
  if (!todo.length) return { created: 0 };

  const coilLines = [];
  for (const line of todo) {
    const coil = line._coil || (await findCoilByUid(line.coil_no_uid));
    if (!coil) throw httpErr(400, `Coil ${line.coil_no_uid} not found for consume.`);
    // Already consumed coil — select/show only, never IPR again.
    if (String(coil.status || "").toLowerCase() === "consumed") continue;
    const original = Number(coil.qty);
    const used = Number(line.qty) || 0;
    if (!(original > 0)) throw httpErr(400, `Coil ${line.coil_no_uid} has no qty to consume.`);
    if (used > original + 1e-9) {
      throw httpErr(400, `Coil ${line.coil_no_uid}: qty ${used} exceeds live qty ${original}.`);
    }
    coilLines.push({
      coil_no_uid: line.coil_no_uid,
      original_qty: original,
      consumed_qty: used,
      remaining_qty: Math.max(0, original - used),
      qty: used,
      pjobcardno: jcKey(jc) || jcKey(coil.pjobcardno),
      out_uid: Number(coil.out_uid) > 0 ? Number(coil.out_uid) : null,
      macname: coil.macname || null,
      // Same snapshot fields normal IPR consume keeps on the header/coil line
      mrn_uid: coil.mrn_uid != null && String(coil.mrn_uid).trim() !== "" ? String(coil.mrn_uid).trim() : null,
      mrn_no: coil.mrn_no ?? null,
      heat_no: coil.heat_no || null,
      item_code: coil.item_code || null,
      item_desc: coil.item_desc || null,
      acc_name: coil.acc_name || null,
    });
  }

  if (!coilLines.length) return { created: 0 };

  const mrnUids = [...new Set(coilLines.map((c) => c.mrn_uid).filter(Boolean))];
  const peReason = docno ? `PE consume #${docno}` : "PE consume";

  const row = await insertInProcessRequest({
    type: IPR_TYPE.CONSUME,
    stage: IPR_STAGE.CONSUMED,
    reason: peReason,
    remarks: peReason,
    // Match RM Store IPR create: header mrn_uid from coil(s)
    mrn_uid: mrnUids.length === 1 ? mrnUids[0] : mrnUids.length > 1 ? mrnUids.join(" | ") : null,
    coils: coilLines.map((c) => ({
      coil_no_uid: c.coil_no_uid,
      original_qty: c.original_qty,
      remaining_qty: c.remaining_qty,
      pjobcardno: c.pjobcardno,
      out_uid: c.out_uid,
      macname: c.macname,
      mrn_uid: c.mrn_uid,
    })),
    approved: true,
    approved_by: actor,
    approved_at: new Date(),
    created_by: actor,
  });

  await processConsumeCoils(row.ipr_uid, coilLines, actor);
  return { created: 1, ipr_uid: row.ipr_uid };
}

/** Consume failed after the entry was saved — drop the flag so the qty stays held and can be retried. */
export async function clearPeConsumeFlags(docno, uids = []) {
  const id = Number(docno);
  const drop = new Set(
    (uids || []).map((u) => String(u || "").trim().toLowerCase()).filter(Boolean)
  );
  if (!(id > 0) || !drop.size) return;
  const [row] = await dbQuery(`SELECT coildocnos FROM ${T.ENTRY} WHERE docno = $1`, [id]);
  if (!row) return;
  const lines = parseCoilLines(row).map((l) =>
    drop.has(l.coil_no_uid.toLowerCase()) ? { ...l, consume: false } : l
  );
  await dbQuery(`UPDATE ${T.ENTRY} SET coildocnos = $2 WHERE docno = $1`, [
    id,
    serializeCoilLines(lines),
  ]);
}
