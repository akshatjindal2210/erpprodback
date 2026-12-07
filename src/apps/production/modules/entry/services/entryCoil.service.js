/**
 * Production Entry — RM coils issued to JC (shop floor).
 * PE status: pending = not linked on prod_entry · consumed = saved on an entry docno.
 */
import dbQuery from "../../../../../config/db/db.js";
import { PRODUCTION_TABLES as T } from "../../../../../config/db/dbTables.js";
import { findCoilByUid, findCoils } from "../../../../rmstore/modules/coil/models/coil.model.js";
import { parseCoilUidList, serializeCoilUids } from "../models/entry.model.js";

function httpErr(status, message) {
  const err = new Error(message);
  err.status = status;
  err.statusCode = status;
  return err;
}

function jcKey(v) {
  const s = String(v ?? "").trim();
  return s || null;
}

function normalizePeCoilStatus(v) {
  const s = String(v || "").trim().toLowerCase();
  if (s === "consumed" || s === "pending" || s === "all") return s;
  return null;
}

async function peUseByCoilUid(excludeDocno = null) {
  const rows = await dbQuery(
    `SELECT docno, coildocnos
     FROM ${T.ENTRY}
     WHERE NULLIF(TRIM(COALESCE(coildocnos, '')), '') IS NOT NULL`
  );
  const map = new Map();
  const exclude = Number(excludeDocno) > 0 ? Number(excludeDocno) : null;
  for (const r of rows || []) {
    const docno = Number(r.docno);
    if (exclude && docno === exclude) continue;
    for (const uid of parseCoilUidList(r)) {
      const key = uid.toLowerCase();
      if (!map.has(key)) map.set(key, docno);
    }
  }
  return map;
}


function slimCoilRow(c, { pe_status, pe_docno } = {}) {
  const uid = String(c?.coil_no_uid || "").trim();
  const qty = Number(c?.qty);
  const doc = Number(pe_docno) > 0 ? Number(pe_docno) : null;
  const tag =
    pe_status === "consumed"
      ? doc
        ? `On PE #${doc}`
        : "On another entry"
      : "Available";
  return {
    coil_uid: Number(c?.coil_uid) || null,
    coil_no_uid: uid,
    qty: Number.isFinite(qty) ? qty : null,
    heat_no: c?.heat_no ? String(c.heat_no).trim() : null,
    item_code: c?.item_code ? String(c.item_code).trim() : null,
    item_desc: c?.item_desc ? String(c.item_desc).trim() : null,
    pjobcardno: c?.pjobcardno ? String(c.pjobcardno).trim() : null,
    pe_status: pe_status || "pending",
    pe_docno: pe_docno > 0 ? pe_docno : null,
    label: `${uid}${Number.isFinite(qty) ? ` · qty ${qty}` : ""} · ${tag}`,
  };
}

export async function listEntryCoilOptions(body = {}, user = null) {
  const jc = jcKey(body.jc ?? body.pjobcardno);
  if (!jc) throw httpErr(400, "Job card is required.");

  const superAdmin = String(user?.type || user?.role || "").toLowerCase() === "super_admin";
  const statusIn = normalizePeCoilStatus(body.pe_status ?? body.status);
  const excludeDocno = body.exclude_docno ?? body.docno ?? body.id;
  const search = String(body.search || "").trim() || undefined;

  const pool = await findCoils({
    filters: { shop_floor: true, pjobcardno: jc, status: "out" },
    search,
    page: 1,
    limit: Math.min(200, Math.max(1, Number(body.limit) || 80)),
    permission: {},
  });

  const used = await peUseByCoilUid(excludeDocno);
  let data = (pool?.data || []).map((c) => {
    const uid = String(c.coil_no_uid || "").trim();
    const peDoc = used.get(uid.toLowerCase()) || null;
    const pe_status = peDoc ? "consumed" : "pending";
    return slimCoilRow(c, { pe_status, pe_docno: peDoc });
  });

  if (!superAdmin) {
    data = data.filter((r) => r.pe_status === "pending");
  } else if (statusIn === "pending") data = data.filter((r) => r.pe_status === "pending");
  else if (statusIn === "consumed") data = data.filter((r) => r.pe_status === "consumed");

  if (search) {
    const needle = search.toLowerCase();
    data = data.filter((r) =>
      [r.coil_no_uid, r.heat_no, r.item_code, r.label].some((v) => String(v || "").toLowerCase().includes(needle))
    );
  }

  return { data, total: data.length, super_admin: superAdmin };
}

export async function scanEntryCoil(body = {}) {
  const raw = String(body.code ?? body.coil_no_uid ?? body.raw ?? "").trim();
  if (!raw) throw httpErr(400, "Coil scan is required.");
  const coil = await findCoilByUid(raw);
  if (!coil) throw httpErr(404, "Coil not found.");
  return { data: coil };
}

/** Validate one or many coils for PE save (shop floor + JC + not on another PE). */
export async function assertEntryCoilsAllowed(body = {}, user = null, { excludeDocno = null } = {}) {
  const list = parseCoilUidList(body);
  if (!list.length) return { coildocnos: null };
  const seen = new Set();
  for (const uid of list) {
    const key = uid.toLowerCase();
    if (seen.has(key)) {
      throw httpErr(400, `Duplicate coil ${uid} on this entry.`);
    }
    seen.add(key);
    await assertEntryCoilAllowed({ ...body, coil_no_uid: uid }, user, { excludeDocno });
  }
  return { coildocnos: serializeCoilUids(list) };
}

export async function assertEntryCoilAllowed(body = {}, user = null, { excludeDocno = null } = {}) {
  const uid = String(body.coil_no_uid ?? body.coil ?? "").trim();
  if (!uid) return null;

  const jc = jcKey(body.jc ?? body.pjobcardno);
  const exclude = Number(excludeDocno ?? body.docno ?? body.id) > 0 ? Number(excludeDocno ?? body.docno ?? body.id) : null;

  const coil = await findCoilByUid(uid);
  if (!coil) throw httpErr(400, `Coil ${uid} not found.`);

  const status = String(coil.status || "").toLowerCase();
  if (status !== "out" || !(Number(coil.out_uid) > 0)) {
    throw httpErr(400, `Coil ${uid} is not issued on shop floor for production.`);
  }

  if (jc) {
    const coilJc = jcKey(coil.pjobcardno);
    if (coilJc && coilJc.replace(/^JC[\s\-]*/i, "").toUpperCase() !== jc.replace(/^JC[\s\-]*/i, "").toUpperCase()) {
      throw httpErr(400, `Coil ${uid} is issued for JC ${coilJc}, not ${jc}.`);
    }
  }

  const used = await peUseByCoilUid(exclude);
  const peDoc = used.get(uid.toLowerCase());
  if (peDoc) {
    throw httpErr(
      409,
      `Coil ${uid} is already linked to Production Entry #${peDoc}. It is still on shop floor in RM — unlink it from that entry or pick another coil.`
    );
  }

  return uid;
}