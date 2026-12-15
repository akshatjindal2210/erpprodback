/**
 * PE coils (shop floor): soft qty hold · lot by heat · consume → IPR.
 * Store only { coil_no_uid, qty, lot, consume } — never heat.
 */
import dbQuery from "../../../../../config/db/db.js";
import { PRODUCTION_TABLES as T, RMSTORE_TABLES as R } from "../../../../../config/db/dbTables.js";
import { findCoilByUid, findCoils, processConsumeCoils, resolveEffectiveShopFloorLockAssignment } from "../../../../rmstore/modules/coil/models/coil.model.js";
import { IPR_STAGE, IPR_TYPE, insertInProcessRequest } from "../../../../rmstore/modules/in-process-request/models/inProcessRequest.model.js";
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

function uidList(list) {
  return [...new Set((list || []).map((u) => String(u || "").trim().toLowerCase()).filter(Boolean))];
}

function heatKey(uid, heat) {
  const h = String(heat || "").trim().toLowerCase();
  return h || `__uid:${String(uid || "").trim().toLowerCase()}`;
}

const HEAT_SQL = `COALESCE(NULLIF(TRIM(m.heat_no), ''), NULLIF(TRIM(m.coil_no), ''))`;
const PE_JSON_ELEMS = `
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN LEFT(TRIM(COALESCE(e.coildocnos, '')), 1) = '[' THEN e.coildocnos::jsonb ELSE '[]'::jsonb END
  ) elem`;

/** Soft holds (consume=false). Optional UIDs → only PE rows that mention them. */
async function peSoftHoldByCoilUid(excludeDocno = null, coilUids = null) {
  const want = uidList(coilUids);
  if (coilUids != null && !want.length) return new Map();

  const rows = want.length
    ? await dbQuery(
        `SELECT docno, coildocnos FROM ${T.ENTRY}
         WHERE NULLIF(TRIM(COALESCE(coildocnos, '')), '') IS NOT NULL
           AND coildocnos ILIKE ANY($1::text[])`,
        [want.map((u) => `%${u.replace(/[%_]/g, "")}%`)]
      )
    : await dbQuery(
        `SELECT docno, coildocnos FROM ${T.ENTRY}
         WHERE NULLIF(TRIM(COALESCE(coildocnos, '')), '') IS NOT NULL`
      );

  const map = new Map();
  const exclude = Number(excludeDocno) > 0 ? Number(excludeDocno) : null;
  const wantSet = want.length ? new Set(want) : null;
  for (const r of rows || []) {
    if (exclude && Number(r.docno) === exclude) continue;
    for (const line of parseCoilLines(r)) {
      if (line.consume) continue;
      const key = line.coil_no_uid.toLowerCase();
      if (wantSet && !wantSet.has(key)) continue;
      const qty = Number(line.qty);
      if (!(qty > 0)) {
        map.set(key, Infinity); // legacy CSV — full block
        continue;
      }
      const prev = map.get(key) || 0;
      if (prev !== Infinity) map.set(key, prev + qty);
    }
  }
  return map;
}

/**
 * Lots already on PE.
 * - next = max lot + 1
 * - same heat → min lot (heat from MRN)
 * - no heat → lot keyed by `__uid:` (same as before)
 */
async function savedLotsByHeat(coilsOrHeats = null) {
  const byHeat = new Map();
  const list = Array.isArray(coilsOrHeats) ? coilsOrHeats : [];
  // Accept coil rows OR plain heat strings
  const heats = [
    ...new Set(
      list
        .map((x) => (x && typeof x === "object" ? x.heat_no : x))
        .map((h) => String(h || "").trim().toLowerCase())
        .filter(Boolean)
    ),
  ];
  const noHeatUids = uidList(
    list
      .filter((x) => x && typeof x === "object" && !String(x.heat_no || "").trim())
      .map((x) => x.coil_no_uid)
  );

  const nextQ = dbQuery(
    `SELECT COALESCE(MAX((elem->>'lot')::numeric), 0)::int AS max_lot
     FROM ${T.ENTRY} e
     ${PE_JSON_ELEMS}
     WHERE LEFT(TRIM(COALESCE(e.coildocnos, '')), 1) = '['
       AND (elem->>'lot') ~ '^[0-9]+(\\.[0-9]+)?$'`
  );

  const heatQ = heats.length
    ? dbQuery(
        `SELECT LOWER(TRIM(${HEAT_SQL})) AS heat_no,
                MIN((elem->>'lot')::numeric)::int AS lot
         FROM ${T.ENTRY} e
         ${PE_JSON_ELEMS}
         JOIN ${R.COIL_TABLE} c ON LOWER(c.coil_no_uid) = LOWER(TRIM(elem->>'coil_no_uid'))
         LEFT JOIN ${R.MRN} m ON m.uid = c.mrn_uid
         WHERE LEFT(TRIM(COALESCE(e.coildocnos, '')), 1) = '['
           AND (elem->>'lot') ~ '^[0-9]+(\\.[0-9]+)?$'
           AND LOWER(TRIM(${HEAT_SQL})) = ANY($1::text[])
         GROUP BY 1`,
        [heats]
      )
    : Promise.resolve([]);

  // No-heat coils: keep lot by uid (heatKey `__uid:…`)
  const uidQ = noHeatUids.length
    ? dbQuery(
        `SELECT LOWER(TRIM(elem->>'coil_no_uid')) AS uid,
                MIN((elem->>'lot')::numeric)::int AS lot
         FROM ${T.ENTRY} e
         ${PE_JSON_ELEMS}
         WHERE LEFT(TRIM(COALESCE(e.coildocnos, '')), 1) = '['
           AND (elem->>'lot') ~ '^[0-9]+(\\.[0-9]+)?$'
           AND LOWER(TRIM(elem->>'coil_no_uid')) = ANY($1::text[])
         GROUP BY 1`,
        [noHeatUids]
      )
    : Promise.resolve([]);

  const [nextRow, lotRows, uidRows] = await Promise.all([nextQ, heatQ, uidQ]);

  for (const r of lotRows || []) {
    const heat = String(r.heat_no || "").trim().toLowerCase();
    const lot = Math.floor(Number(r.lot) || 0);
    if (heat && lot > 0) byHeat.set(heat, lot);
  }
  for (const r of uidRows || []) {
    const uid = String(r.uid || "").trim().toLowerCase();
    const lot = Math.floor(Number(r.lot) || 0);
    if (uid && lot > 0) byHeat.set(`__uid:${uid}`, lot);
  }
  const max = Number(nextRow?.[0]?.max_lot) || 0;
  return { byHeat, next: max > 0 ? max + 1 : 1 };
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
  const available = !Number.isFinite(live) ? null : hold === Infinity ? 0 : Math.max(0, live - hold);
  const heat = c?.heat_no ? String(c.heat_no).trim() : null;
  return {
    coil_no_uid: uid,
    qty: Number.isFinite(live) ? live : null,
    available_qty: available,
    status,
    heat_no: heat,
    label:
      status === "consumed"
        ? `${uid}${heat ? ` | ${heat}` : ""} | consumed`
        : `${uid}${available != null ? ` · ${available}` : ""}${heat ? ` · ${heat}` : ""}`,
    ...(Number(lot) > 0 ? { lot: Math.floor(Number(lot)) } : {}),
  };
}

function assertShopFloorCoil(coil, uid, jc, { allowConsumed = false } = {}) {
  if (!coil) throw httpErr(400, `Coil ${uid} not found.`);
  const status = String(coil.status || "").toLowerCase();
  if (!(status === "out" && Number(coil.out_uid) > 0) && !(allowConsumed && status === "consumed")) {
    throw httpErr(400, `Coil ${uid} is not on shop floor.`);
  }
  // After reassign, lock is the balance / target JC — not store-out issue JC.
  const effectiveJc = resolveEffectiveShopFloorLockAssignment(coil).pjobcardno || coil.pjobcardno;
  if (!sameJc(effectiveJc, jc)) {
    throw httpErr(400, `Coil ${uid} is issued for JC ${effectiveJc || coil.pjobcardno}, not ${jc}.`);
  }
}

/** Strip JC-/JC prefix so lean list matches scan/assert `sameJc`. */
function jcNormSql(expr) {
  return `UPPER(REGEXP_REPLACE(TRIM(COALESCE(${expr}, '')), '^JC[\\s\\-]*', '', 'i'))`;
}

/**
 * Lean shop-floor (out) coils for JC — fast path (no full findCoils COUNT/joins).
 * Effective JC = latest approved reassign target when present, else store-out JC
 * (same rule as resolveEffectiveShopFloorLockAssignment).
 */
async function leanOutCoils(jc, { search, limit } = {}) {
  const jcNorm = String(jc || "")
    .trim()
    .replace(/^JC[\s\-]*/i, "")
    .toUpperCase();
  const vals = [jcNorm];
  let i = 2;
  let searchSql = "";
  if (search) {
    vals.push(`%${search}%`);
    searchSql = ` AND (c.coil_no_uid ILIKE $${i} OR ${HEAT_SQL} ILIKE $${i})`;
    i += 1;
  }
  vals.push(Math.min(200, Math.max(1, Number(limit) || 80)));
  // Latest reassign target only — lighter than full COIL_REASSIGN_JOIN history agg.
  const latestReassignTarget = `
    LEFT JOIN LATERAL (
      SELECT NULLIF(TRIM(COALESCE(ipr.reassign_jc->>'pjobcardno', '')), '') AS target_jc
      FROM ${R.IN_PROCESS_REQUEST} ipr
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(ipr.coils) = 'array' THEN ipr.coils ELSE '[]'::jsonb END
      ) AS line
      WHERE ipr.is_deleted = false
        AND COALESCE(ipr.approved, false) = true
        AND (
          ipr.type = 'reassign'
          OR NULLIF(TRIM(COALESCE(ipr.reassign_jc->>'pjobcardno', '')), '') IS NOT NULL
        )
        AND LOWER(TRIM(line->>'coil_no_uid')) = LOWER(TRIM(c.coil_no_uid))
        AND NULLIF(TRIM(COALESCE(ipr.reassign_jc->>'pjobcardno', '')), '') IS NOT NULL
      ORDER BY COALESCE(ipr.approved_at, ipr.updated_at, ipr.created_at) DESC NULLS LAST, ipr.ipr_uid DESC
      LIMIT 1
    ) r ON TRUE`;
  return dbQuery(
    `SELECT c.coil_no_uid, c.qty, c.status, c.out_uid, ${HEAT_SQL} AS heat_no
     FROM ${R.COIL_TABLE} c
     JOIN ${R.OUT_ENTRY} o ON o.out_uid = c.out_uid AND o.is_deleted = false
     LEFT JOIN ${R.MRN} m ON m.uid = c.mrn_uid
     ${latestReassignTarget}
     WHERE LOWER(COALESCE(c.status, '')) = 'out'
       AND c.out_uid IS NOT NULL
       AND ${jcNormSql("COALESCE(NULLIF(TRIM(r.target_jc), ''), o.pjobcardno)")} = $1
       ${searchSql}
     ORDER BY c.coil_no_uid ASC
     LIMIT $${i}`,
    vals
  );
}

export async function listEntryCoilOptions(body = {}, user = null) {
  const jc = jcKey(body.jc ?? body.pjobcardno);
  if (!jc) throw httpErr(400, "Job card is required.");

  const sa = isSuperAdmin(user);
  const excludeDocno = body.exclude_docno ?? body.docno ?? body.id;
  const search = String(body.search || "").trim() || undefined;
  const limit = Math.min(200, Math.max(1, Number(body.limit) || 80));

  // Panel open (limit:1) only needs next_lot — keep soft-hold/lot logic intact elsewhere.
  if (limit <= 1 && !search) {
    const { next } = await savedLotsByHeat([]);
    return { data: [], total: 0, next_lot: next };
  }

  // Fast out pool. SA consumed uses findCoils so JC/IPR parity stays exact.
  const [outRows, consumedPack] = await Promise.all([
    leanOutCoils(jc, { search, limit }),
    sa
      ? findCoils({
          filters: { pjobcardno: jc, status: "consumed" },
          search,
          page: 1,
          limit,
          permission: {},
          skipCount: true,
        })
      : Promise.resolve(null),
  ]);

  const byUid = new Map();
  for (const c of outRows || []) {
    const key = String(c.coil_no_uid || "").trim().toLowerCase();
    if (key) byUid.set(key, c);
  }
  for (const c of consumedPack?.data || []) {
    const key = String(c.coil_no_uid || "").trim().toLowerCase();
    if (key && !byUid.has(key)) byUid.set(key, c);
  }

  const pool = [...byUid.values()];
  const uids = uidList(pool.map((c) => c.coil_no_uid));
  const [holds, savedLots] = await Promise.all([
    peSoftHoldByCoilUid(excludeDocno, uids),
    savedLotsByHeat(pool),
  ]);

  let data = pool.map((c) =>
    slimCoilRow(c, holds.get(String(c.coil_no_uid || "").toLowerCase()) || 0, lotForHeat(c, savedLots), {
      ignoreHold: sa,
    })
  );
  // Normal: available only. SA: also consumed (view / no re-consume).
  data = data.filter((r) => (sa && r.status === "consumed") || r.available_qty == null || r.available_qty > 0);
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
  const uid = String(coil.coil_no_uid || "").trim();
  const [holds, savedLots] = await Promise.all([
    peSoftHoldByCoilUid(excludeDocno, [uid]),
    savedLotsByHeat([coil]),
  ]);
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
  const holds = await peSoftHoldByCoilUid(
    exclude,
    lines.map((l) => l.coil_no_uid)
  );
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

    // Out + soft-hold: must use remaining available (block legacy full-hold / over-hold).
    // Consumed / already-used: keep PE line qty (edit re-save after consume).
    let useQty = 0;
    if (status === "consumed") {
      useQty = Number(line.qty) > 0 ? Number(line.qty) : 0;
    } else if (available != null && available > 0) {
      useQty = available;
    } else if (available == null && Number(line.qty) > 0) {
      useQty = Number(line.qty);
    }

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
