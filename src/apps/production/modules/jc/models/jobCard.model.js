import dbQuery, { withTransaction } from "../../../../../config/db/db.js";
import { PRODUCTION_TABLES as T, ENGINEERING_TABLES as E, IMS_TABLES, PURCHASE_TABLES } from "../../../../../config/db/dbTables.js";
import { findPrimeIdsByItems, loadStages, PROCESS_TYPE } from "../../../../engineering/modules/item-process/models/itemProcess.model.js";
import { getImsMapsSafe, canonicalCode } from "../../../../ims/lib/utils/erp-api/lookup/imsLookup.js";
import { latestRemarkText, shortageNotCancelledSql, shortageAcceptedSql, isShortageAccepted, shortageStatusText, SHORTAGE_STATUS } from "../../../../ims/modules/shortage/shortageStatus.js";
import { rmItemMap, labelStageRm } from "../../../../rmstore/modules/production/utils/erpItems.js";
import { sqlDocDtText } from "../../../../ims/modules/box/utils/inventory/boxInventorySql.js";
import { formatPJobCardNo, JC_REGISTER_DEFAULT_DAYS, JC_SERIES, JC_SERIES_DEFAULT, JC_SERIES_KEY, JC_START, JOB_CARD_STATUSES, JOB_CARD_STATUS_CODE, statusCodeFromLabel, statusLabelFromCode } from "../jobCard.config.js";
import { JC_SERIES_CODE, nextJobcardno, resolveFyidForJobCard } from "../jobCardErp.js";
import { createResolveJcForItemService, JC_RESOLVE_OUTCOME } from "../services/resolveJcForItem.service.js";

/**
 * Maintain Job Card — DB layer.
 *
 *   prod_jc (T.JC)     — accept / pending register: one row per accept (prime item, qty sum, latest shortage month).
 *                        ims_shortage.docno → prod_jc.docno. mjcdocno NULL = JC not created yet.
 *   mjcnew  (T.MJCNEW) — job card register: one row per JC. prod_jc.mjcdocno → mjcnew.docno.
 *
 * docno is ONE series across both tables (nextDocno), so a docno always points to one record:
 *   mjcnew.docno       → the job card
 *   prod_jc.docno      → its job card (when mjcdocno is set), else the item's draft card
 * A draft is promoted to a job card with the SAME docno (assignErpNumbersToJobCard).
 *
 * Card rows keep the old API keys (status_code, approved, approved_by, tooling_approved, created_by, …)
 * so controllers / frontend are unchanged.
 */

const ACC = T.JC;
const MJC = T.MJCNEW;

/** prod_jc.status / statuscode — Pending = no job card yet · Linked = connected to a job card (mjcdocno set). */
export const ACC_STATUS = {
  PENDING: { label: "Pending", code: 1 },
  LINKED: { label: "Linked", code: 2 },
};

/** Serialises docno allocation across prod_jc + mjcnew (released at commit). */
const DOCNO_LOCK_KEY = 42007001;

const runner = (client) => (sql, params) =>
  client ? client.query(sql, params).then((r) => r.rows) : dbQuery(sql, params);

async function inTx(client, fn) {
  return client ? fn(client) : withTransaction(fn);
}

/**
 * Next docno for prod_jc / mjcnew — needs a transaction client.
 * pur_bop_shortage (Purchase BOP Shortage) shares the series: ims_shortage.docno must never point to two tables.
 */
async function nextDocno(client) {
  await client.query(`SELECT pg_advisory_xact_lock($1)`, [DOCNO_LOCK_KEY]);
  const { rows } = await client.query(
    `SELECT GREATEST(
       COALESCE((SELECT MAX(docno) FROM ${ACC}), 0),
       COALESCE((SELECT MAX(docno) FROM ${MJC}), 0),
       COALESCE((SELECT MAX(docno) FROM ${PURCHASE_TABLES.BOP_SHORTAGE}), 0)
     ) + 1 AS docno`
  );
  return Math.max(Number(rows[0]?.docno) || 1, JC_START);
}

/* ───────────────────────── Card read ───────────────────────── */

/** Tooling of a job card = latest decided accept row (else latest). */
const JC_FROM = `${MJC} m
  LEFT JOIN LATERAL (
    SELECT a.toola, a.toolr, a.usert, a.datet FROM ${ACC} a
    WHERE a.mjcdocno = m.docno AND a.isdel = false
    ORDER BY (a.toola IS NULL), a.docno DESC LIMIT 1
  ) t ON true`;

const JC_COLS = `m.docno, m.pjobcardno, ${sqlDocDtText("m.jobcarddt")} AS jobcarddt, m.itemdcode,
  m.status, m.statuscode AS status_code, m.remarks, m.jobcardno, m.jcseriescode, m.fyid, m.planqty,
  m.isapp AS approved, m.usera AS approved_by, m.datea AS approved_at,
  t.toola AS tooling_approved, t.toolr AS tooling_remark, t.usert AS tooling_by, t.datet AS tooling_at,
  m.userc AS created_by, m.datec AS created_at, m.usere AS updated_by, m.datee AS updated_at,
  ARRAY(SELECT a.docno FROM ${ACC} a WHERE a.mjcdocno = m.docno AND a.isdel = false ORDER BY a.docno) AS acc_docnos,
  false AS is_draft`;

async function findMjcCard(docno, client = null) {
  const [row] = await runner(client)(`SELECT ${JC_COLS} FROM ${JC_FROM} WHERE m.docno = $1 AND m.isdel = false`, [docno]);
  return row ?? null;
}

/** Draft card = pending accepts (mjcdocno NULL) of the same item AND same month as `docno`. */
async function findDraftCard(docno, client = null) {
  const rows = await runner(client)(
    `SELECT a.docno, a.itemdcode, a.qty, a.remarks, a.toola, a.toolr, a.usert, a.datet, a.userc, a.datec, a.usere, a.datee
     FROM ${ACC} h
     JOIN ${ACC} a ON a.itemdcode = h.itemdcode AND a.month = h.month AND a.isdel = false AND a.mjcdocno IS NULL
     WHERE h.docno = $1 AND h.isdel = false AND h.mjcdocno IS NULL
     ORDER BY a.docno`,
    [docno]
  );
  if (!rows.length) return null;
  const own = rows.find((r) => Number(r.docno) === Number(docno)) || rows[rows.length - 1];
  const tool = [...rows].sort((x, y) => (x.toola == null) - (y.toola == null) || Number(y.docno) - Number(x.docno))[0];
  return {
    docno: Number(docno),
    pjobcardno: null,
    jobcarddt: null,
    itemdcode: Number(rows[0].itemdcode),
    status: statusLabelFromCode(JOB_CARD_STATUS_CODE.PENDING),
    status_code: JOB_CARD_STATUS_CODE.PENDING,
    remarks: own.remarks ?? null,
    jobcardno: null,
    jcseriescode: JC_SERIES_DEFAULT,
    fyid: null,
    planqty: rows.reduce((s, r) => s + (Number(r.qty) || 0), 0),
    approved: false,
    approved_by: null,
    approved_at: null,
    tooling_approved: tool?.toola ?? null,
    tooling_remark: tool?.toolr ?? null,
    tooling_by: tool?.usert ?? null,
    tooling_at: tool?.datet ?? null,
    created_by: own.userc ?? null,
    created_at: own.datec ?? null,
    updated_by: own.usere ?? null,
    updated_at: own.datee ?? null,
    acc_docnos: rows.map((r) => Number(r.docno)),
    is_draft: true,
  };
}

/** Job card (mjcnew) by docno, or the item's draft when docno is a pending accept row. */
export async function findJobCard(docno, client = null) {
  const id = Number(docno);
  if (!id) return null;
  const jc = await findMjcCard(id, client);
  if (jc) return jc;
  const [acc] = await runner(client)(`SELECT mjcdocno FROM ${ACC} WHERE docno = $1 AND isdel = false`, [id]);
  if (!acc) return null;
  if (acc.mjcdocno) return findMjcCard(Number(acc.mjcdocno), client);
  return findDraftCard(id, client);
}

/* ───────────────────────── Resolve (merge / duplicate) ───────────────────────── */

async function listJcsByPrimeItemdcode(itemdcode, client = null) {
  return runner(client)(
    `SELECT docno, pjobcardno, status, statuscode AS status_code, datec AS created_at
     FROM ${MJC}
     WHERE itemdcode = $1 AND isdel = false
     ORDER BY datec ASC NULLS LAST, docno ASC`,
    [itemdcode]
  );
}

const resolveJcForPrimeItem = createResolveJcForItemService({
  listJcsByItemdcode: listJcsByPrimeItemdcode,
});

export { JOB_CARD_STATUSES, JOB_CARD_STATUS_CODE, JC_SERIES, JC_SERIES_DEFAULT, JC_SERIES_KEY, statusCodeFromLabel, statusLabelFromCode };

/** Linked shortages (ims_shortage.docno = prod_jc.docno) all Accepted (2) or Complete (5). Alias = a prod_jc alias. */
export function shortageFullyApprovedSql(accAlias = "") {
  const doc = accAlias ? `${accAlias}.docno` : "docno";
  return `(
    EXISTS (
      SELECT 1 FROM ${IMS_TABLES.SHORTAGE} s
      WHERE s.docno = ${doc} AND COALESCE(s.is_deleted, false) = false
    )
    AND NOT EXISTS (
      SELECT 1 FROM ${IMS_TABLES.SHORTAGE} s
      WHERE s.docno = ${doc} AND COALESCE(s.is_deleted, false) = false
        AND NOT ${shortageAcceptedSql("s")}
    )
  )`;
}

/* ───────────────────────── Register list ───────────────────────── */

/** Job date for list filters (jobcarddt, else created day). */
const JC_LIST_DATE = `COALESCE(m.jobcarddt, m.datec::date)`;

/**
 * Register list (mjcnew). With `dateFilter`: from/to + can_view_days; empty → JC_REGISTER_DEFAULT_DAYS.
 * `status` (e.g. "Running") → only that status, and the From/To + default-days range is NOT applied
 * (all such job cards, any date). The user's can_view_days cap still applies.
 */
export async function findAllJobCards({
  approved,
  jcseriescode = JC_SERIES_DEFAULT,
  from_date = null,
  to_date = null,
  view_days = 0,
  dateFilter = false,
  status = null,
} = {}) {
  const where = ["m.isdel = false", "m.jcseriescode = $1"];
  const values = [Number(jcseriescode) || JC_SERIES_DEFAULT];
  if (approved === true || approved === false) where.push(`m.isapp = $${values.push(approved)}`);

  const byStatus = JOB_CARD_STATUSES.find((s) => s.toLowerCase() === String(status ?? "").trim().toLowerCase());
  if (byStatus) where.push(`m.statuscode = $${values.push(statusCodeFromLabel(byStatus))}`);

  if (dateFilter) {
    const from = byStatus ? "" : String(from_date || "").slice(0, 10);
    const to = byStatus ? "" : String(to_date || "").slice(0, 10);
    const ok = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d);
    const cap = Math.max(0, Math.floor(Number(view_days)) || 0);
    const empty = !byStatus && !ok(from) && !ok(to);
    const back = Math.max(0, (cap || (empty ? JC_REGISTER_DEFAULT_DAYS : 0)) - 1);
    if (cap || empty) where.push(`${JC_LIST_DATE} >= CURRENT_DATE - INTERVAL '${back} days'`);
    if (empty) where.push(`${JC_LIST_DATE} <= CURRENT_DATE`);
    if (ok(from)) {
      values.push(from);
      where.push(`${JC_LIST_DATE} >= $${values.length}::date`);
    }
    if (ok(to)) {
      values.push(to);
      where.push(`${JC_LIST_DATE} <= $${values.length}::date`);
    }
  }

  return dbQuery(`SELECT ${JC_COLS} FROM ${JC_FROM} WHERE ${where.join(" AND ")} ORDER BY m.docno DESC`, values);
}

/* ───────────────────────── Shortage ↔ card ───────────────────────── */

/** Card for these shortage lines: their job card, else the item's draft. */
export async function findJobCardByShortageIds(shortageIds = [], client = null) {
  const ids = [...new Set((shortageIds || []).map(Number).filter(Boolean))];
  if (!ids.length) return null;

  const run = runner(client);
  const shortages = await run(
    `SELECT s.id, s.itemdcode, s.statuscode, a.docno AS acc_docno, a.mjcdocno
     FROM ${IMS_TABLES.SHORTAGE} s
     LEFT JOIN ${ACC} a ON a.docno = s.docno AND a.isdel = false
     WHERE s.id = ANY($1::int[]) AND COALESCE(s.is_deleted, false) = false`,
    [ids]
  );
  if (!shortages.length) return null;

  const jcDocno = shortages.map((s) => Number(s.mjcdocno)).find(Boolean);
  if (jcDocno) return findJobCard(jcDocno, client);
  const accDocno = Math.max(0, ...shortages.map((s) => Number(s.acc_docno) || 0));
  if (accDocno) return findJobCard(accDocno, client);

  // Accepted but no accept row yet → create it (same rules as Accept).
  if (!shortages.every((s) => isShortageAccepted(s.statuscode))) return null;
  const { itemMap } = await getImsMapsSafe();
  const primeOf = (d) => Number(itemMap.get(canonicalCode(d))?.primitemdcode) || Number(d);
  const primeKeys = [...new Set(shortages.map((s) => primeOf(s.itemdcode)).filter(Boolean))];
  if (primeKeys.length !== 1) return null;

  const resolved = await resolveJcForPrimeItem({ itemdcode: primeKeys[0], client });
  // Same item already has a started JC — do not auto-create here (SA Force New only via Accept).
  if (resolved.outcome === JC_RESOLVE_OUTCOME.DUPLICATE_REQUIRES_PERMISSION) return null;

  await applyShortageDecisionToJobCards({
    primeKeys: [primeKeys[0]],
    approved: true,
    user: "system",
    shortageIdsByPrime: new Map([[primeKeys[0], ids]]),
    client,
  });
  const [linked] = await run(
    `SELECT a.docno, a.mjcdocno FROM ${IMS_TABLES.SHORTAGE} s
     INNER JOIN ${ACC} a ON a.docno = s.docno AND a.isdel = false
     WHERE s.id = ANY($1::int[]) LIMIT 1`,
    [ids]
  );
  return linked ? findJobCard(Number(linked.mjcdocno || linked.docno), client) : null;
}

/** prod_jc docnos behind each card docno (job card → its accepts; draft → item's pending accepts). */
async function accDocnosByCard(cards = [], client = null) {
  const out = new Map();
  const need = [];
  for (const c of cards) {
    const d = Number(c?.docno);
    if (!d || out.has(d)) continue;
    if (Array.isArray(c.acc_docnos)) out.set(d, c.acc_docnos.map(Number).filter(Boolean));
    else need.push(d);
  }
  if (need.length) {
    const rows = await runner(client)(
      `SELECT c.card, a.docno
       FROM unnest($1::int[]) AS c(card)
       INNER JOIN ${ACC} a ON a.isdel = false AND (
         a.mjcdocno = c.card
         OR (
           a.mjcdocno IS NULL
           AND NOT EXISTS (SELECT 1 FROM ${MJC} m WHERE m.docno = c.card AND m.isdel = false)
           AND EXISTS (
             SELECT 1 FROM ${ACC} b
             WHERE b.docno = c.card AND b.isdel = false AND b.mjcdocno IS NULL
               AND b.itemdcode = a.itemdcode AND b.month = a.month
           )
         )
       )`,
      [need]
    );
    for (const d of need) out.set(d, []);
    for (const r of rows) out.get(Number(r.card)).push(Number(r.docno));
  }
  return out;
}

/**
 * Shortage lines via ims_shortage.docno → prod_jc → card: qty, items, shortage_approved, shortage_remark.
 * Returns Map docno → { items, qty, shortage_approved, shortage_remark, shortage_count }
 */
export async function loadQtyItemsByShortageIds(cards = [], client = null) {
  const empty = { items: [], qty: 0, shortage_approved: false, shortage_remark: null, shortage_count: 0 };
  const out = new Map();
  const accByCard = await accDocnosByCard(cards, client);
  const allAcc = [...new Set([...accByCard.values()].flat())];
  if (!allAcc.length) {
    for (const c of cards) out.set(c.docno, { ...empty });
    return out;
  }

  const lines = await runner(client)(
    `SELECT id, itemdcode, qty, remarks, docno, statuscode
     FROM ${IMS_TABLES.SHORTAGE}
     WHERE COALESCE(is_deleted, false) = false AND docno = ANY($1::int[])
       AND ${shortageNotCancelledSql()}`,
    [allAcc]
  );
  const linesByAcc = new Map();
  for (const r of lines) {
    const d = Number(r.docno);
    if (!linesByAcc.has(d)) linesByAcc.set(d, []);
    linesByAcc.get(d).push(r);
  }

  for (const c of cards) {
    const rows = (accByCard.get(Number(c.docno)) || []).flatMap((d) => linesByAcc.get(d) || []);
    const qtyByItem = new Map();
    const remarks = [];
    let allApproved = rows.length > 0;
    for (const row of rows) {
      if (!isShortageAccepted(row.statuscode)) allApproved = false;
      const dcode = Number(row.itemdcode);
      qtyByItem.set(dcode, (qtyByItem.get(dcode) || 0) + (Number(row.qty) || 0));
      const r = latestRemarkText(row.remarks);
      if (r) remarks.push(r);
    }
    const items = [...qtyByItem].map(([itemdcode, qty]) => ({ itemdcode, qty }));
    out.set(c.docno, {
      items,
      qty: items.reduce((s, it) => s + it.qty, 0),
      shortage_approved: allApproved,
      shortage_remark: [...new Set(remarks)].join(" | ") || null,
      shortage_count: rows.length,
    });
  }
  return out;
}

/* ───────────────────────── Accept rows ───────────────────────── */

/** Tooling of a job card's latest decided accept row — copied onto a merged accept. */
async function toolingOfJobCard(mjcdocno, client) {
  const [row] = await runner(client)(
    `SELECT toola, toolr, usert, datet FROM ${ACC}
     WHERE mjcdocno = $1 AND isdel = false
     ORDER BY (toola IS NULL), docno DESC LIMIT 1`,
    [mjcdocno]
  );
  return row || {};
}

/**
 * One accept = ONE prod_jc row for the prime item: qty = sum of the lines (or the qty entered),
 * month = latest shortage month of the lines. All lines get ims_shortage.docno = this row.
 * rows: [{ id, qty, mon: 'YYYY-MM-01' }]. mjcdocno set = merged straight into that job card.
 * Returns [new prod_jc docno].
 */
export async function insertAcceptRows({ primeKey, rows, user, mjcdocno = null, qtyOverride = null, client = null }) {
  const list = (rows || []).filter((r) => Number(r.id) > 0);
  if (!list.length) return [];

  const total = list.reduce((s, r) => s + (Number(r.qty) || 0), 0);
  const wanted = Number(qtyOverride);
  const qty = qtyOverride != null && Number.isFinite(wanted) && wanted > 0 ? wanted : total;
  const month = list.map((r) => String(r.mon || "").slice(0, 10)).filter(Boolean).sort().pop() || null;

  return inTx(client, async (tx) => {
    const tool = mjcdocno ? await toolingOfJobCard(mjcdocno, tx) : {};
    const st = mjcdocno ? ACC_STATUS.LINKED : ACC_STATUS.PENDING;
    const docno = await nextDocno(tx);
    await tx.query(
      `INSERT INTO ${ACC}
         (docno, itemdcode, month, qty, mjcdocno, status, statuscode,
          toola, toolr, usert, datet, userc, datec, isapp, usera, datea)
       VALUES ($1, $2, COALESCE($3::date, date_trunc('month', CURRENT_DATE)::date), $4, $5, $6, $7,
               $8, $9, $10, $11, $12, NOW(), true, $12, NOW())`,
      [docno, Number(primeKey), month, qty, mjcdocno, st.label, st.code,
        tool.toola ?? null, tool.toolr ?? null, tool.usert ?? null, tool.datet ?? null, user || "system"]
    );
    await tx.query(
      `UPDATE ${IMS_TABLES.SHORTAGE} SET docno = $1 WHERE id = ANY($2::int[]) AND COALESCE(is_deleted, false) = false`,
      [docno, list.map((r) => Number(r.id))]
    );
    return [docno];
  });
}

/** Free accepted shortage lines (not on a live accept row) with their month. */
async function freeShortageRows(ids, client) {
  return runner(client)(
    `SELECT s.id, s.qty, to_char(date_trunc('month', s.month), 'YYYY-MM-DD') AS mon
     FROM ${IMS_TABLES.SHORTAGE} s
     WHERE s.id = ANY($1::int[]) AND COALESCE(s.is_deleted, false) = false
       AND (s.docno IS NULL OR NOT EXISTS (SELECT 1 FROM ${ACC} a WHERE a.docno = s.docno AND a.isdel = false))`,
    [ids]
  );
}

/* ───────────────────────── Job card numbers (draft → mjcnew) ───────────────────────── */

/**
 * Give a card its ERP number. Draft → new mjcnew row (same docno) + all pending accepts of the item linked.
 * Already-numbered job card → null (nothing to do).
 */
export async function assignErpNumbersToJobCard(docno, { jobcarddt, fyid, jobcardnoOverride, user, planqty, remarks } = {}, client) {
  const card = await findJobCard(docno, client);
  if (!card || card.jobcardno != null) return null;

  const dt = String(jobcarddt ?? "").trim().slice(0, 10) || new Date().toISOString().slice(0, 10);
  const resolvedFy = await resolveFyidForJobCard(dt, fyid);
  const seriesCode = Number(card.jcseriescode) || JC_SERIES_CODE;
  const jobcardno =
    jobcardnoOverride != null && jobcardnoOverride !== ""
      ? Number(jobcardnoOverride)
      : await nextJobcardno(seriesCode, resolvedFy, client);
  const pjobcardno = formatPJobCardNo(seriesCode, jobcardno);
  const who = user || "system";

  if (!card.is_draft) {
    await client.query(
      `UPDATE ${MJC}
       SET jobcardno = $2, fyid = $3, jcseriescode = $4, pjobcardno = $5, jobcarddt = $6::date, usere = $7, datee = NOW()
       WHERE docno = $1 AND isdel = false`,
      [card.docno, jobcardno, resolvedFy, seriesCode, pjobcardno, dt, who]
    );
    return findJobCard(card.docno, client);
  }

  // Lock the draft's pending accepts (same item + same month) so two saves cannot both promote them.
  const pending = (
    await client.query(
      `SELECT a.docno FROM ${ACC} h
       JOIN ${ACC} a ON a.itemdcode = h.itemdcode AND a.month = h.month AND a.isdel = false AND a.mjcdocno IS NULL
       WHERE h.docno = $1
       ORDER BY a.docno FOR UPDATE OF a`,
      [card.docno]
    )
  ).rows.map((r) => Number(r.docno));
  if (!pending.includes(Number(card.docno))) return null;

  const qty = Number(planqty);
  await client.query(
    `INSERT INTO ${MJC}
       (docno, pjobcardno, jobcarddt, jobcardno, jcseriescode, fyid, itemdcode, planqty,
        status, statuscode, remarks, userc, datec)
     VALUES ($1, $2, $3::date, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW())`,
    [card.docno, pjobcardno, dt, jobcardno, seriesCode, resolvedFy, card.itemdcode,
      Number.isFinite(qty) && qty > 0 ? qty : card.planqty,
      statusLabelFromCode(JOB_CARD_STATUS_CODE.PENDING), JOB_CARD_STATUS_CODE.PENDING,
      remarks !== undefined ? remarks : card.remarks, who]
  );
  await client.query(
    `UPDATE ${ACC}
     SET mjcdocno = $1, status = $2, statuscode = $3
     WHERE docno = ANY($4::int[])`,
    [card.docno, ACC_STATUS.LINKED.label, ACC_STATUS.LINKED.code, pending]
  );
  return findJobCard(card.docno, client);
}

/* ───────────────────────── Update / delete ───────────────────────── */

/** API field → mjcnew column. */
const MJC_COL = {
  jobcarddt: "jobcarddt",
  status: "status",
  status_code: "statuscode",
  remarks: "remarks",
  planqty: "planqty",
  approved: "isapp",
  approved_by: "usera",
  approved_at: "datea",
  updated_by: "usere",
  updated_at: "datee",
};

/** API field → prod_jc column (draft: remark + edit audit only). */
const ACC_COL = { remarks: "remarks", updated_by: "usere", updated_at: "datee" };

/** Keep status + status_code paired whenever either is set. */
function withStatusPair(fields = {}) {
  const next = { ...fields };
  if (next.status == null && next.status_code == null) return next;
  const code = next.status_code != null ? Number(next.status_code) : statusCodeFromLabel(next.status);
  next.status_code = code;
  next.status = statusLabelFromCode(code);
  return next;
}

/** `client` optional — pass transaction client when pairing with plan writes. Returns the fresh card. */
export async function updateJobCard(docno, fields = {}, client = null) {
  const card = await findJobCard(docno, client);
  if (!card) return null;
  const paired = withStatusPair(fields);
  const map = card.is_draft ? ACC_COL : MJC_COL;
  const keys = Object.keys(paired).filter((k) => map[k]);
  if (!keys.length) return null;
  const table = card.is_draft ? ACC : MJC;
  await runner(client)(
    `UPDATE ${table}
     SET ${keys.map((k, i) => `${map[k]} = $${i + 2}`).join(", ")}
     WHERE docno = $1 AND isdel = false`,
    [card.docno, ...keys.map((k) => paired[k])]
  );

  // Job card status changed → shortage lines follow (Complete ↔ Accepted)
  if (!card.is_draft && paired.status_code != null) {
    const isComplete = Number(paired.status_code) === JOB_CARD_STATUS_CODE.COMPLETE;
    await syncShortageCompleteForJobCard(card.docno, isComplete, client);
  }
  return findJobCard(card.docno, client);
}

/**
 * Delete a card — linked shortages go back to New Shortage (statuscode Approved, docno cleared),
 * accept rows (prod_jc) and the job card row are hard-deleted (plan lines cascade).
 */
export async function hardDeleteJobCard(docno, client = null) {
  const card = await findJobCard(docno, client);
  if (!card) return null;
  const run = runner(client);
  const acc = (card.acc_docnos || []).map(Number).filter(Boolean);

  if (acc.length) {
    await run(
      `UPDATE ${IMS_TABLES.SHORTAGE}
       SET statuscode = $2, status = $3, docno = NULL
       WHERE docno = ANY($1::int[]) AND COALESCE(is_deleted, false) = false`,
      [acc, SHORTAGE_STATUS.APPROVED, shortageStatusText(SHORTAGE_STATUS.APPROVED)]
    );
    // Hard delete the accept rows (no soft delete) — the job card row goes right after.
    await run(`DELETE FROM ${ACC} WHERE docno = ANY($1::int[])`, [acc]);
  }
  if (!card.is_draft) await run(`DELETE FROM ${MJC} WHERE docno = $1`, [card.docno]);
  return card;
}

/**
 * Job card status → its shortage lines (ims_shortage.docno → prod_jc.docno, prod_jc.mjcdocno = job card).
 *   Job card Complete          → Accepted (2) lines become Complete (5)
 *   Job card not Complete again → Complete (5) lines go back to Accepted (2)
 * Example: syncShortageCompleteForJobCard(120, true) → every accepted line of job card 120 = "complete".
 */
export async function syncShortageCompleteForJobCard(mjcdocno, isComplete, client = null) {
  if (!mjcdocno) return;

  let fromCode = SHORTAGE_STATUS.ACCEPTED;
  let toCode = SHORTAGE_STATUS.COMPLETE;
  if (!isComplete) {
    fromCode = SHORTAGE_STATUS.COMPLETE;
    toCode = SHORTAGE_STATUS.ACCEPTED;
  }

  await runner(client)(
    `UPDATE ${IMS_TABLES.SHORTAGE} s
     SET statuscode = $2, status = $3
     FROM ${ACC} a
     WHERE a.docno = s.docno
       AND a.mjcdocno = $1
       AND a.isdel = false
       AND s.statuscode = $4
       AND COALESCE(s.is_deleted, false) = false`,
    [mjcdocno, toCode, shortageStatusText(toCode), fromCode]
  );
}

/* ───────────────────────── Accept / Reject (Shortage → Prime Item) ───────────────────────── */

/**
 * Accept → one prod_jc row per prime item (pending, no job card yet), qty = sum of the lines.
 *   Pending/Planning job card already open for the item → rows go straight into it (mjcdocno set).
 *   Started job card only → 409 unless Force New + Duplicate permission (then a new pending accept).
 * Reject / Reset → shortage lines unlinked; pending accept rows left with no lines are soft-deleted.
 */
export async function applyShortageDecisionToJobCards({
  primeKeys,
  approved,
  user,
  shortageIdsByPrime = null,
  client = null,
  allowDuplicate = false,
  forceNew = false,
  planqty: planqtyOverride = null,
} = {}) {
  const keys = [...new Set((primeKeys || []).map(Number).filter(Boolean))];
  if (!keys.length) return { count: 0, createdDocnos: [] };
  const run = runner(client);
  const who = user ?? "system";
  /** forceNew still needs duplicate permission when a Pending/Planning merge target exists. */
  const skipMerge = Boolean(forceNew) && Boolean(allowDuplicate);
  const overrideQty = (() => {
    if (planqtyOverride == null || planqtyOverride === "") return null;
    const n = Number(planqtyOverride);
    return Number.isFinite(n) && n > 0 ? n : null;
  })();

  if (approved === true) {
    const createdDocnos = [];
    for (const key of keys) {
      const ids = shortageIdsByPrime?.get?.(key) || [];
      if (!ids.length) continue;
      const free = await freeShortageRows(ids, client);
      if (!free.length) continue;

      const resolved = await resolveJcForPrimeItem({ itemdcode: key, forceNew: skipMerge, client });
      let mjcdocno = null;
      if (resolved.outcome === JC_RESOLVE_OUTCOME.MERGE && resolved.jc?.docno) {
        mjcdocno = Number(resolved.jc.docno);
      } else if (resolved.outcome === JC_RESOLVE_OUTCOME.DUPLICATE_REQUIRES_PERMISSION && !skipMerge) {
        const jc = resolved.conflicts?.[0];
        const label = jc?.pjobcardno || (jc?.docno ? `#${jc.docno}` : "existing");
        const err = new Error(`Job card ${label} already exists for this item. Merge into it, or ask Super Admin / special permission to Create Separate.`);
        err.statusCode = 409;
        err.code = "DUPLICATE_REQUIRES_PERMISSION";
        throw err;
      }

      const made = await insertAcceptRows({ primeKey: key, rows: free, user: who, mjcdocno, qtyOverride: overrideQty, client });
      if (!mjcdocno) createdDocnos.push(...made);
    }
    return { count: keys.length, createdDocnos };
  }

  const shortageIds = [...new Set(keys.flatMap((k) => shortageIdsByPrime?.get?.(k) || []).map(Number).filter(Boolean))];
  if (shortageIds.length) {
    const linked = await run(
      `SELECT DISTINCT docno FROM ${IMS_TABLES.SHORTAGE} WHERE id = ANY($1::int[]) AND docno IS NOT NULL`,
      [shortageIds]
    );
    await run(
      `UPDATE ${IMS_TABLES.SHORTAGE} SET docno = NULL WHERE id = ANY($1::int[]) AND COALESCE(is_deleted, false) = false`,
      [shortageIds]
    );
    const accDocnos = linked.map((r) => Number(r.docno)).filter(Boolean);
    if (accDocnos.length) {
      await run(
        `UPDATE ${ACC} a SET isdel = true, userd = $2, dated = NOW()
         WHERE a.docno = ANY($1::int[]) AND a.isdel = false AND a.mjcdocno IS NULL
           AND NOT EXISTS (SELECT 1 FROM ${IMS_TABLES.SHORTAGE} s WHERE s.docno = a.docno AND COALESCE(s.is_deleted, false) = false)`,
        [accDocnos, who]
      );
    }
  }
  // Pending accepts of these items go back to Tooling Pending.
  await run(
    `UPDATE ${ACC}
     SET toola = NULL, toolr = NULL, usert = NULL, datet = NULL
     WHERE isdel = false AND mjcdocno IS NULL AND itemdcode = ANY($1::int[])`,
    [keys]
  );
  return { count: keys.length, createdDocnos: [] };
}

/* ───────────────────────── Tooling (on prod_jc) ───────────────────────── */

/** Tooling Pending (NULL) or Register (Yes/No decided) — one row per prime item. */
export async function listJobCardsForTooling(register) {
  return dbQuery(
    `SELECT DISTINCT ON (a.itemdcode)
        COALESCE(a.mjcdocno, a.docno) AS docno, m.pjobcardno, COALESCE(m.jcseriescode, ${JC_SERIES_DEFAULT}) AS jcseriescode,
        a.itemdcode AS item_dcode, a.toola AS approved, a.toolr AS remark, a.usert AS tooling_by, a.datet AS tooling_at,
        SUM(a.qty) OVER (PARTITION BY a.itemdcode, a.mjcdocno)::float AS saved_qty -- qty stored in prod_jc (same job card / same open drafts)
     FROM ${ACC} a
     LEFT JOIN ${MJC} m ON m.docno = a.mjcdocno AND m.isdel = false
     WHERE a.isdel = false AND ${shortageFullyApprovedSql("a")} AND a.toola IS ${register ? "NOT " : ""}NULL
     ORDER BY a.itemdcode, a.docno DESC`
  );
}

/**
 * Accept rows a tooling decision applies to: the item's pending accepts, else the accepts of its latest job card.
 * `decidedOnly` → only rows that already have a decision (for Register delete).
 */
async function toolingTargetDocnos(primeKey, { decidedOnly = false } = {}) {
  const rows = await dbQuery(
    `SELECT a.docno, a.mjcdocno, a.toola FROM ${ACC} a
     WHERE a.isdel = false AND a.itemdcode = $1 AND ${shortageFullyApprovedSql("a")}
     ORDER BY a.docno DESC`,
    [Number(primeKey)]
  );
  const pool = decidedOnly ? rows.filter((r) => r.toola != null) : rows;
  if (!pool.length) return [];
  const pending = pool.filter((r) => r.mjcdocno == null);
  if (pending.length) return pending.map((r) => Number(r.docno));
  const latestJc = Number(pool[0].mjcdocno);
  return pool.filter((r) => Number(r.mjcdocno) === latestJc).map((r) => Number(r.docno));
}

export async function saveJobCardTooling({ primeKey, tooling, remark, user }) {
  const docnos = await toolingTargetDocnos(primeKey);
  if (!docnos.length) return null;
  const rows = await dbQuery(
    `UPDATE ${ACC}
     SET toola = $2, toolr = $3, usert = $4, datet = NOW()
     WHERE docno = ANY($1::int[])
     RETURNING docno, itemdcode`,
    [docnos, tooling, remark ?? null, user ?? null]
  );
  return rows[0] ?? null;
}

export async function resetJobCardToolingToPending({ primeKey }) {
  const docnos = await toolingTargetDocnos(primeKey, { decidedOnly: true });
  if (!docnos.length) return null;
  const rows = await dbQuery(
    `UPDATE ${ACC}
     SET toola = NULL, toolr = NULL, usert = NULL, datet = NULL
     WHERE docno = ANY($1::int[])
     RETURNING docno, itemdcode`,
    [docnos]
  );
  return rows[0] ?? null;
}

/* ───────────────────────── Engineering lookups ───────────────────────── */

export async function loadPrimeProcesses(itemDcodes = []) {
  const result = new Map();
  const primeByItem = await findPrimeIdsByItems(itemDcodes);
  if (!primeByItem.size) return result;
  const [stageMap, rmMap] = await Promise.all([
    loadStages([...primeByItem.values()], PROCESS_TYPE.PRIME),
    rmItemMap(),
  ]);
  for (const [itemDcode, primeId] of primeByItem) {
    const stages = stageMap.get(primeId)?.stages;
    if (stages?.length) result.set(itemDcode, await labelStageRm(stages, rmMap));
  }
  return result;
}

export async function checkPrimeAndFinish(primeDcode, itemDcodes = []) {
  const prime = Number(primeDcode);
  const items = [...new Set(itemDcodes.map(Number))];

  const rows = await dbQuery(
    `SELECT item_dcode, prime_process, finish_process, prime_approved, finish_approved
     FROM ${E.ITEM_PROCESS}
     WHERE is_deleted = false AND item_dcode = ANY($1::int[])`,
    [[prime, ...items]]
  );
  const byItem = new Map((rows || []).map((r) => [Number(r.item_dcode), r]));

  const { itemMap } = await getImsMapsSafe();
  const codeOf = (dcode) => itemMap.get(canonicalCode(dcode))?.item_code || String(dcode);

  const primeRow = byItem.get(prime);
  if (!primeRow?.prime_process) {
    return `Prime Process not saved for ${codeOf(prime)}. Save it in Engineering → Prime Process Master.`;
  }
  if (!primeRow.prime_approved) {
    return `Prime Process of ${codeOf(prime)} is pending approval. Approve it in Engineering → Prime Process Master.`;
  }

  let finishRequired = true;
  try {
    const { getProductionMaintainJobcardFinishValidation } = await import(
      "../../../../core/configuration/models/appConfig.model.js"
    );
    finishRequired = await getProductionMaintainJobcardFinishValidation();
  } catch {
    finishRequired = true;
  }
  if (!finishRequired) return null;

  const notSaved = items.filter((d) => !byItem.get(d)?.finish_process);
  if (notSaved.length) {
    return `Finish Process not saved for ${notSaved.map(codeOf).join(", ")}. Save it in Engineering → Finish Process Master.`;
  }

  const notApproved = items.filter((d) => !byItem.get(d)?.finish_approved);
  if (notApproved.length) {
    return `Finish Process pending approval for ${notApproved.map(codeOf).join(", ")}. Approve it in Engineering → Finish Process Master.`;
  }

  return null;
}

export async function findPrimeProcess(itemDcode) {
  return (await loadPrimeProcesses([itemDcode])).get(Number(itemDcode)) || null;
}




/**
 * Register → Shortage Log: every prod_jc accept row (deleted ones too), newest first.
 * Date filter on the accept date (datec). items = its shortage lines: [{ item_code: "HN013TW", qty: 4352 }, …]
 */
export async function listShortageLog({ fromDate = null, toDate = null } = {}) {
  return dbQuery(
    `SELECT a.docno, a.itemdcode, a.month, a.qty, a.mjcdocno, a.status, a.statuscode, a.remarks,
            a.toola, a.toolr, a.usert, a.datet, a.userc, a.datec, a.usere, a.datee,
            a.usera, a.datea, a.isdel, a.userd, a.dated,
            jc.pjobcardno AS job_card_no,
            (SELECT COALESCE(json_agg(json_build_object('item_code', x.itemcode, 'qty', x.qty) ORDER BY x.itemcode), '[]'::json)
             FROM (SELECT MAX(s.itemcode) AS itemcode, SUM(s.qty)::float AS qty FROM ${IMS_TABLES.SHORTAGE} s
                   WHERE s.docno = a.docno AND COALESCE(s.is_deleted, false) = false GROUP BY s.itemdcode) x) AS items
     FROM ${ACC} a
     LEFT JOIN ${MJC} jc ON jc.docno = a.mjcdocno
     WHERE ($1::date IS NULL OR a.datec::date >= $1::date)
       AND ($2::date IS NULL OR a.datec::date <= $2::date)
     ORDER BY a.docno DESC`,
    [fromDate, toDate]
  );
}
