/**
 * Prime Item helpers — used by Shortage → Prime Item tab and Maintain Job Card.
 *
 * ims_shortage.statuscode: 1 Approved = Production pending · 2 Accepted (+ 5 Complete) · 3 Rejected · 4 Cancelled (hidden)
 *
 * Prime item is NOT stored in the DB. It comes from the IMS item master (item → primitemdcode),
 * so the flow is:
 *   1. loadProductionShortages()  → rows from DB + IMS details (item code, prime item, weight)
 *   2. groupByPrimeItem(rows)     → one row per prime item, its entries inside `children`
 */
import dbQuery from "../../../../../config/db/db.js";
import { IMS_TABLES, PRODUCTION_TABLES } from "../../../../../config/db/dbTables.js";
import { canonicalCode } from "../../../../ims/lib/utils/erp-api/lookup/imsLookup.js";
import { SHORTAGE_LIST_TYPES } from "../shortage.config.js";
import { isOldMonth } from "../../../../../platform/utils/date/shortageMonth.js";
import { PRODUCTION_GROUP_NAME } from "../../../lib/config/groupFilter.js";
import { enrichShortageRows } from "../controllers/shortage.controller.js";
import { loadPrimeProcesses, JC_SERIES } from "../../jc/models/jobCard.model.js";
import { rmItemMap } from "../../../../rmstore/modules/production/utils/erpItems.js";
import { planRmByPrimeItems } from "../../../../engineering/modules/item-process/models/itemProcess.model.js";
import { issueQtyKg } from "../../jc/jobCard.config.js";
import { SHORTAGE_STATUS, latestRemarkText, isShortageAccepted, shortageAcceptedSql } from "../../../../ims/modules/shortage/shortageStatus.js";
import { storeQtyByRmItemDcodes } from "../../../../rmstore/modules/issue-request/utils/stock/issueRequestCoilReserve.js";

/* ───────────────────────── Status ───────────────────────── */

export const PRIME_STATUSES = ["pending", "accepted", "rejected"];

/**
 * Production queue from `statuscode` — `a` = column prefix ("s." or "").
 * Pending = IMS Approved (1). Accepted = Production Accepted (2) or job card Complete (5). Rejected = 3.
 * Cancelled (4) is not shown in Production.
 */
const STATUS_SQL = {
  pending: (a) => `${a}statuscode = ${SHORTAGE_STATUS.APPROVED}`,
  accepted: (a) => `${a}statuscode IN (${SHORTAGE_STATUS.ACCEPTED}, ${SHORTAGE_STATUS.COMPLETE})`,
  rejected: (a) => `${a}statuscode = ${SHORTAGE_STATUS.REJECTED}`,
};

/** "pending" → "s.statuscode = 1". Pass alias "" for UPDATE statements. */
export function primeStatusSql(status, alias = "s") {
  const key = status === "approved" ? "accepted" : status;
  return (STATUS_SQL[key] || STATUS_SQL.pending)(alias ? `${alias}.` : "");
}

/** true when value is a real date like "2026-12-01". */
function isValidDay(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value));
}

/**
 * Month filter → SQL conditions.
 *   body = { from_date: "2026-12-01", to_date: "2026-12-31" }
 *   → ["s.month >= '2026-12-01'", "s.month <= '2026-12-31'"]
 * Nothing sent → [] (no filter, all months). Only valid dates are put in SQL, so it is safe.
 */
export function shortageMonthRangeSql(body = {}, alias = "s") {
  const conditions = [];
  if (isValidDay(body?.from_date)) conditions.push(`${alias}.month >= '${body.from_date}'`);
  if (isValidDay(body?.to_date)) conditions.push(`${alias}.month <= '${body.to_date}'`);
  return conditions;
}

/**
 * Row → Production bucket from statuscode.
 * Must match `primeStatusSql` / Accept:
 *   pending  = IMS Approved (1) only — 0 (IMS Action Pending) is NOT Production pending
 *   accepted = 2 or 5 (complete) · rejected = 3 · cancelled = 4 (hidden)
 */
export function primeStatusOf(row) {
  const code = Number(row?.statuscode);
  if (code === SHORTAGE_STATUS.APPROVED) return "pending";
  if (isShortageAccepted(code)) return "accepted";
  if (code === SHORTAGE_STATUS.REJECTED) return "rejected";
  if (code === SHORTAGE_STATUS.CANCELLED) return "cancelled";
  // statuscode 0 (IMS Pending) / unknown — not shown on Production Prime / New Shortage
  return "ims_pending";
}

/* ───────────────────────── Scope ───────────────────────── */

/** Shortage on an authorized job card (ims_shortage.docno → prod_jc.docno → mjcnew). */
export function shortageOnAuthorizedJobCardSql(alias = "s", jcseriescode = JC_SERIES.JC) {
  return `EXISTS (
    SELECT 1 FROM ${PRODUCTION_TABLES.JC} a
    INNER JOIN ${PRODUCTION_TABLES.MJCNEW} jc ON jc.docno = a.mjcdocno
    WHERE a.isdel = false AND jc.isdel = false
      AND jc.jcseriescode = ${Number(jcseriescode) || JC_SERIES.JC} AND jc.isapp = true
      AND ${alias}.docno = a.docno
  )`;
}

/**
 * Shortage already tied to a numbered JC (pjobcardno set) — Running/Hold/etc.
 * Maintain Pending must exclude these so qty / New use only open stub lines.
 */
export function shortageOnNumberedJobCardSql(alias = "s", jcseriescode = JC_SERIES.JC) {
  return `EXISTS (
    SELECT 1 FROM ${PRODUCTION_TABLES.JC} a
    INNER JOIN ${PRODUCTION_TABLES.MJCNEW} jc ON jc.docno = a.mjcdocno
    WHERE a.isdel = false AND jc.isdel = false
      AND jc.jcseriescode = ${Number(jcseriescode) || JC_SERIES.JC}
      AND ${alias}.docno = a.docno
      AND NULLIF(TRIM(COALESCE(jc.pjobcardno, '')), '') IS NOT NULL
  )`;
}

/**
 * Prefer the item's draft (pending accept, no job card yet) for Pending → New; else latest job card.
 * docno = draft accept docno (pending) or mjcnew docno. job_card_no only when pjobcardno exists (FE hides those from Pending).
 */
export async function attachOpenJobCardNo(groups = [], jcseriescode = JC_SERIES.JC, range = {}) {
  const primes = [...new Set(groups.map((g) => Number(g.prime_key || g.id)).filter(Boolean))];
  if (!primes.length) return;
  // Each month has its own draft. Month filter given → keep job cards, but only drafts of that month.
  const month = shortageMonthRangeSql(range, "a");
  const monthSql = month.length ? `AND (a.mjcdocno IS NOT NULL OR (${month.join(" AND ")}))` : "";

  // One query: every accepted prod_jc row of these items. Draft = no job card yet (mjcdocno NULL).
  const rows = await dbQuery(
    `SELECT a.itemdcode, a.docno, a.qty, a.mjcdocno, jc.pjobcardno,
            EXISTS (SELECT 1 FROM ${PRODUCTION_TABLES.PLAN} p WHERE p.pjobcardno = jc.pjobcardno) AS jc_has_plan
     FROM ${PRODUCTION_TABLES.JC} a
     LEFT JOIN ${PRODUCTION_TABLES.MJCNEW} jc ON jc.docno = a.mjcdocno AND jc.isdel = false
     WHERE a.isdel = false AND a.itemdcode = ANY($2::int[])
       AND (a.mjcdocno IS NULL OR jc.jcseriescode = $1)
       ${monthSql}
       AND EXISTS (
         SELECT 1 FROM ${IMS_TABLES.SHORTAGE} s
         WHERE s.docno = a.docno AND ${shortageAcceptedSql("s")} AND COALESCE(s.is_deleted, false) = false
       )
     ORDER BY a.docno`,
    [Number(jcseriescode) || JC_SERIES.JC, primes]
  );

  const byItem = new Map();
  for (const r of rows || []) {
    const key = Number(r.itemdcode);
    byItem.set(key, [...(byItem.get(key) || []), r]);
  }

  for (const g of groups) {
    const list = byItem.get(Number(g.prime_key || g.id));
    if (!list) continue;

    // Saved draft docno(s) + qty (still waiting for a job card).
    const drafts = list.filter((r) => r.mjcdocno == null);
    if (drafts.length) {
      g.acc_docnos = drafts.map((r) => r.docno);
      g.total_qty = sum(drafts.map((r) => r.qty)); // qty as stored in prod_jc
      const kg = issueQtyKg(g.gweight, g.total_qty);
      if (kg == null) delete g.total_weight_kg;
      else g.total_weight_kg = kg;
    }

    // Draft first, else the newest job card.
    const latest = (drafts.length ? drafts : list).at(-1);
    const no = String(latest.pjobcardno || "").trim();
    if (no) {
      g.job_card_no = no;
      g.pjobcardno = no;
    }
    g.docno = latest.mjcdocno ?? latest.docno;
    g.jc_has_plan = Boolean(latest.jc_has_plan);
  }
}

/** JS check: row belongs to Production (same rule as the SQL in loadProductionShortages). */
export function isProductionScopeRow(row) {
  if (!row || row.is_deleted === true) return false;
  const typeOk = SHORTAGE_LIST_TYPES.includes(String(row.type ?? "").trim());
  const groupOk = String(row.grpname ?? "").trim().toLowerCase() === PRODUCTION_GROUP_NAME.toLowerCase();
  return typeOk && groupOk;
}

/* ───────────────────────── Step 1: load rows ───────────────────────── */

/**
 * Production shortage rows + IMS details.
 * `where` = extra SQL conditions, e.g. [primeStatusSql("pending")].
 *
 * Each returned row has: id, itemdcode, qty, type, month, status, remarks, ...
 *   + from IMS: item_code, item_desc, primitemdcode, primitem_code, primitemdesc, gweight
 *   + weight_kg = Issue Qty = (gweight × qty) + 10%
 *   + accepted_remark = latest remarks text (Maintain JC UI field name)
 */
export async function loadProductionShortages(where = []) {
  const conditions = [
    "s.is_deleted = false",
    "s.type = ANY($1::text[])", // PPC / Additional
    "LOWER(TRIM(COALESCE(s.grpname, ''))) = LOWER($2)", // Production group
    ...where,
  ];

  const rows = await dbQuery(
    `SELECT s.id, s.itemdcode, s.itemcode, s.grpname, s.type, s.qty, s.month, s.remarks, s.status, s.statuscode, s.created_by, s.created_at
     FROM ${IMS_TABLES.SHORTAGE} s
     WHERE ${conditions.join(" AND ")}
     ORDER BY s.id DESC`,
    [SHORTAGE_LIST_TYPES, PRODUCTION_GROUP_NAME]
  );

  // Adds item_code / item_desc / prime item / gweight from IMS item master (cached).
  const enriched = await enrichShortageRows(rows || []);

  const result = [];
  for (const row of enriched) {
    const gweight = toNumberOrNull(row.gweight ?? row.item_weight);
    const weightKg = issueQtyKg(gweight, row.qty);
    // remarks → latest remark text (the JSON history is only for the DB; UI shows text)
    const remarks = latestRemarkText(row.remarks) || null;
    result.push({ ...row, remarks, item_weight: gweight, gweight, weight_kg: weightKg });
  }

  return result;
}

/* ───────────────────────── Step 2: group by prime item ───────────────────────── */

/** Group key = prime item dcode. Item without a prime item in IMS = its own prime item. */
export function primeKeyOf(row) {
  return canonicalCode(row?.primitemdcode) || canonicalCode(row?.itemdcode);
}

/**
 * Example — 4 rows, all with prime HN013:
 *   HN013 6000, HN013 4000, HN013AB 4870, HN013TW 4352
 * → 1 group:
 *   { prime_item_code: "HN013", entry_count: 4, total_qty: 19222,
 *     items: [HN013 (10000), HN013AB (4870), HN013TW (4352)], children: [the 4 rows] }
 */
export function groupByPrimeItem(rows = []) {
  // 1) put every row into its prime item's group
  const groups = new Map();
  for (const row of rows) {
    const key = primeKeyOf(row);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, newGroup(key, row));
    groups.get(key).children.push(row);
  }

  // 2) fill totals for each group
  const result = [];
  for (const group of groups.values()) {
    fillGroupTotals(group);
    result.push(group);
  }

  // 3) newest shortage first (max child id), then prime code
  result.sort((a, b) => {
    const idDiff = (Number(b.latest_id) || 0) - (Number(a.latest_id) || 0);
    if (idDiff) return idDiff;
    return compareCode(a.prime_item_code, b.prime_item_code);
  });

  return result;
}

/** Empty group — names / description come from the first row of that prime item. */
function newGroup(key, row) {
  const hasPrime = Boolean(canonicalCode(row.primitemdcode));
  return {
    id: `prime-${key}`,
    prime_key: key,
    prime_item_code: (hasPrime ? row.primitem_code : row.item_code) || row.itemcode || key,
    prime_item_desc: (hasPrime ? row.primitemdesc : row.item_desc) || null,
    has_prime: hasPrime,
    children: [],
  };
}

/** Totals for the parent row: qty, required qty, item-wise list, remark. */
function fillGroupTotals(group) {
  const children = group.children;

  group.entry_count = children.length;
  group.total_qty = sum(children.map((c) => c.qty));

  // Required Qty (KG) = (prime gweight × total qty) + extra % — one simple formula.
  const primeRow = children.find((c) => canonicalCode(c.itemdcode) === group.prime_key) || children[0];
  group.gweight = toNumberOrNull(primeRow?.gweight ?? primeRow?.item_weight);
  group.total_weight_kg = issueQtyKg(group.gweight, group.total_qty);
  group.weight_missing = group.total_weight_kg == null;

  group.items = buildItemList(children, group.prime_key);
  group.item_count = group.items.length;
  group.item_codes = group.items.map((it) => it.item_code).filter(Boolean);

  const remarks = children.map((c) => latestRemarkText(c.remarks)).filter(Boolean);
  group.accepted_remark = [...new Set(remarks)].join(" | ") || null;

  // Newest line in the group — drives New Shortage list order (top = latest).
  let latestId = 0;
  let latestAt = null;
  for (const c of children) {
    const id = Number(c.id) || 0;
    if (id >= latestId) {
      latestId = id;
      latestAt = c.created_at ?? latestAt;
    }
  }
  group.latest_id = latestId || null;
  group.created_at = latestAt;
}

/** Same item's entries added together → [{ item_code: "HN013", qty: 10000, weight_kg, ... }]. Prime item first. */
function buildItemList(children, primeKey) {
  const byItem = new Map();

  for (const c of children) {
    const key = String(c.itemdcode);
    if (!byItem.has(key)) {
      byItem.set(key, {
        itemdcode: c.itemdcode,
        item_code: c.item_code || c.itemcode || key,
        item_weight: c.item_weight ?? null,
        gweight: c.gweight ?? c.item_weight ?? null,
        qty: 0,
        weight_kg: 0,
        weight_missing: false,
      });
    }
    const item = byItem.get(key);
    item.qty += Number(c.qty) || 0;
    if (c.weight_kg == null) item.weight_missing = true;
    else item.weight_kg = round2(item.weight_kg + c.weight_kg);
  }

  const items = [...byItem.values()];
  items.sort((a, b) => {
    const aIsPrime = String(a.itemdcode) === primeKey;
    const bIsPrime = String(b.itemdcode) === primeKey;
    if (aIsPrime !== bIsPrime) return aIsPrime ? -1 : 1;
    return compareCode(a.item_code, b.item_code);
  });
  return items;
}

function compact(row) {
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    if (v == null || v === "") continue;
    if (k === "weight_missing" && v === false) continue;
    out[k] = v;
  }
  return out;
}

/** Tooling list shape — one row per prime item, totals only. */
function slimPrimeTotals(group) {
  return compact({
    prime_key: group.prime_key,
    prime_item_code: group.prime_item_code,
    prime_item_desc: group.prime_item_desc ?? null,
    total_qty: group.total_qty ?? 0,
    gweight: group.gweight ?? null,
    total_weight_kg: group.total_weight_kg ?? null,
    weight_missing: Boolean(group.weight_missing),
  });
}

export function slimShortageChild(row) {
  const status = Number(row.statuscode);
  return compact({
    id: row.id,
    itemdcode: row.itemdcode,
    item_code: row.item_code || row.itemcode || null,
    item_desc: row.item_desc ?? null,
    qty: row.qty,
    type: row.type ?? null,
    month: row.month ?? null,
    weight_kg: row.weight_kg ?? null,
    item_weight: row.item_weight ?? null,
    status: Number.isFinite(status) ? status : null,
    remarks: latestRemarkText(row.remarks) || null, // latest remark text (not the JSON history)
    accepted_remark: latestRemarkText(row.remarks) || null,
    created_by: row.created_by ?? null,
    created_at: row.created_at ?? null,
  });
}

/** Shortage → Prime Item list — item-wise totals for table/drawer; line detail loads on expand. */
/**
 * Oldest shortage month of these lines (frontend colors old-month rows).
 * Example: [{ month: "2026-12-01" }, { month: "2026-11-01" }] → "2026-11-01"
 */
function oldestMonth(lines = []) {
  let oldest = null;
  for (const line of lines) {
    if (!line?.month) continue;
    let month = line.month;
    if (month instanceof Date) month = month.toISOString();
    month = String(month).slice(0, 10);
    if (!oldest || month < oldest) oldest = month;
  }
  return oldest;
}

export function slimPrimeGroup(group, { id, status } = {}) {
  return compact({
    ...slimPrimeTotals(group),
    id: id ?? group.id,
    entry_count: group.entry_count ?? 0,
    // ims_shortage line ids of this prime item, e.g. [1576, 1585]
    shortage_ids: (group.children ?? []).map((c) => c.id).sort((a, b) => a - b),
    accepted_remark: group.accepted_remark ?? null,
    item_codes: group.item_codes ?? [],
    items: (group.items ?? []).map((it) =>
      compact({
        itemdcode: it.itemdcode,
        item_code: it.item_code,
        qty: it.qty,
        item_weight: it.item_weight ?? null,
        weight_kg: it.weight_kg ?? null,
        weight_missing: it.weight_missing,
      })
    ),
    status,
    latest_id: group.latest_id ?? null,
    created_at: group.created_at ?? null,
    oldest_month: oldestMonth(group.children),
    // Page flag: violet Old Month row (not Rejected)
    old_month: status !== "rejected" && isOldMonth(oldestMonth(group.children)),
  });
}

/** Expand row — shortage lines for one prime item (+ optional status filter). */
export async function loadPrimeItemChildren(primeKey, status) {
  const key = canonicalCode(primeKey);
  if (!key) return [];
  const statusKey = status === "approved" ? "accepted" : status;
  let rows = await loadProductionShortages(statusKey && PRIME_STATUSES.includes(statusKey) ? [primeStatusSql(statusKey)] : []);
  rows = rows.filter((r) => primeKeyOf(r) === key);
  return rows.map(slimShortageChild);
}

/** Maintain Job Card pending — Tooling-sized row + ids for create. */
export function slimJobCardPendingGroup(group) {
  const children = group.children ?? [];
  const allAccepted = children.length > 0 && children.every((c) => isShortageAccepted(c.statuscode));
  return compact({
    ...slimPrimeTotals(group),
    id: String(group.prime_key),
    item_codes: group.item_codes ?? [],
    items: group.items ?? [],
    shortage_ids: children.map((c) => c.id),
    gweight: group.gweight ?? null,
    status: allAccepted ? "accepted" : "pending",
    job_card_no: group.job_card_no ?? null,
    docno: group.docno ?? null,
    jc_has_plan: group.jc_has_plan ?? false,
    latest_id: group.latest_id ?? null,
    created_at: group.created_at ?? null,
    oldest_month: oldestMonth(children),
    // Page flag: violet Old Month row
    old_month: isOldMonth(oldestMonth(children)),
  });
}

/** True when any prime-process step has tooling ON (same rule as `process_tooling` on list rows). */
export function primeProcessRequiresTooling(stages = []) {
  return (stages || []).some((s) => (s.processes || []).some((p) => p.tooling === true));
}

/**
 * Prime Process Master flags for Job Card list: `rm`, `process_tooling` (any step with rm_wire / tooling ON).
 * Optional `wireList` fills process RM codes (legacy); Job Card drawer RM uses Production attach instead.
 */
export async function attachRmWireFromPrimeProcess(groups = [], { wireList = false } = {}) {
  if (!groups.length) return;

  const keys = [...new Set(groups.map((g) => Number(g.prime_key)).filter(Boolean))];
  if (!keys.length) return;

  const primeProcesses = await loadPrimeProcesses(keys);
  let defaultRmByPrime;
  let rmMap;
  if (wireList) {
    [rmMap, defaultRmByPrime] = await Promise.all([
      rmItemMap(),
      planRmByPrimeItems(keys),
    ]);
  }

  for (const g of groups) {
    const key = Number(g.prime_key);
    const stageList = primeProcesses.get(key);
    if (!stageList?.length) {
      g.rm = null;
      g.process_tooling = null;
      if (wireList) g.rm_wire_items = [];
      continue;
    }

    const processes = stageList.flatMap((s) => s.processes || []);
    g.rm = processes.some((p) => p.rm_wire === true);
    g.process_tooling = primeProcessRequiresTooling(stageList);
    if (!wireList) continue;

    let items = processes
      .filter((p) => p.rm_wire)
      .flatMap((p) => p.rm_items || [])
      .map((r) => ({
        rm_item_code: r.rm_item_code || null,
        rm_item_desc: r.rm_item_desc ?? null,
      }))
      .filter((r) => r.rm_item_code);

    if (g.rm && !items.length) {
      items = mapProductionRmItems(defaultRmByPrime.get(key), rmMap);
    }

    g.rm_wire_items = dedupeRmWireItems(items).map((r) => r.rm_item_code);
  }
}

/**
 * Shortage / Maintain JC list: RM wire from Engineering `eng_item_process.rm_items`
 * (same source as Item RM Master in RM Store).
 */
/** @param setRmFlag — when false, only `rm_wire_items` + `production_rm` (Job Card drawer); leaves `rm` for process attach. */
export async function attachRmWireFromProduction(groups = [], { wireList = true, setRmFlag = true } = {}) {
  if (!groups.length) return;

  const keys = [...new Set(groups.map((g) => Number(g.prime_key)).filter(Boolean))];
  if (!keys.length) return;

  const byPrime = await planRmByPrimeItems(keys);
  const rmMap = wireList ? await rmItemMap() : null;

  for (const g of groups) {
    const key = Number(g.prime_key);
    const rmList = byPrime.get(key) || [];
    if (!rmList.length) {
      if (setRmFlag) g.rm = null;
      else g.production_rm = null;
      g.rm_wire_items = [];
      continue;
    }
    if (wireList) {
      g.rm_wire_items = dedupeRmWireItems(mapProductionRmItems(rmList, rmMap));
      const hasWire = g.rm_wire_items.length > 0;
      if (setRmFlag) g.rm = hasWire;
      else g.production_rm = hasWire;
    } else {
      // No name map — keep rm_wire_items empty (drawer shows Yes/No from `rm`).
      // `_rm_dcodes` feeds Required/Available; stripped after attach.
      const dcodes = uniqPositiveInts(rmList.map((x) => x.rm_item_dcode));
      g.rm_wire_items = [];
      g._rm_dcodes = dcodes;
      if (setRmFlag) g.rm = dcodes.length > 0;
      else g.production_rm = dcodes.length > 0;
    }
  }
}

/* ───────────────────────── Small helpers ───────────────────────── */

function mapProductionRmItems(rmList, rmMap) {
  return (rmList || [])
    .map((rm) => {
      const dcode = Number(rm.rm_item_dcode);
      const live = rmMap.get(canonicalCode(rm.rm_item_dcode));
      const rm_item_code = live?.item_code || rm.rm_item_code || null;
      if (!rm_item_code) return null;
      return {
        rm_item_dcode: Number.isFinite(dcode) && dcode > 0 ? dcode : null,
        rm_item_code,
        rm_item_desc: live?.item_desc ?? rm.rm_item_desc ?? null,
      };
    })
    .filter(Boolean);
}

function uniqPositiveInts(vals = []) {
  return [...new Set(vals.map(Number).filter((n) => Number.isFinite(n) && n > 0))];
}

function primeKeyOfRow(row) {
  return Number(row?.prime_key ?? row?.prime_item_dcode ?? row?.itemdcode);
}

/** Plan RM first, else wire-list / internal `_rm_dcodes` on the row. */
function rmDcodesFromRow(row) {
  const fromPlan = [];
  for (const s of row?.process_plan || []) {
    fromPlan.push(...(s.rm_item_dcodes || []), ...(s.rm_items || []).map((r) => r.rm_item_dcode));
  }
  const planIds = uniqPositiveInts(fromPlan);
  if (planIds.length) return planIds;
  const fromWire = uniqPositiveInts(
    (row?.rm_wire_items || []).map((w) => (typeof w === "object" ? w?.rm_item_dcode : null))
  );
  if (fromWire.length) return fromWire;
  return uniqPositiveInts(row?._rm_dcodes || []);
}

function rmRequiredKg(row) {
  if (row.total_weight_kg != null && Number.isFinite(Number(row.total_weight_kg))) {
    return +Number(row.total_weight_kg).toFixed(3);
  }
  return issueQtyKg(row.gweight, Number(row.total_qty ?? row.qty ?? row.planqty));
}

/**
 * List API fields (FE only displays):
 *   rm_required_kg  — (gweight × qty) + 10% when rm === true; else null
 *   rm_available_kg — issuable store KG for that RM; else null
 *   rm_details      — [{ rm_item_code, rm_item_desc, qty_kg }] for the RM used, priority 1 first; else []
 */
export async function attachRmRequiredAvailable(rows = []) {
  if (!rows.length) return;

  try {
    for (const row of rows) {
      row.rm_required_kg = row.rm === true ? rmRequiredKg(row) : null;
      row.rm_available_kg = null;
      row.rm_details = [];
    }

    const active = rows.filter((r) => r.rm === true);
    if (!active.length) return;

    const idsByRow = new Map();
    const allIds = new Set();
    const needEng = [];

    for (const row of active) {
      const ids = rmDcodesFromRow(row);
      if (ids.length) {
        idsByRow.set(row, ids);
        for (const id of ids) allIds.add(id);
      } else {
        needEng.push(row);
      }
    }

    // Only re-query eng when wire attach left no dcodes (avoids duplicate planRmByPrimeItems).
    if (needEng.length) {
      const primeKeys = uniqPositiveInts(needEng.map(primeKeyOfRow));
      const engByPrime = primeKeys.length
        ? await planRmByPrimeItems(primeKeys)
        : new Map();
      for (const row of needEng) {
        const eng = engByPrime.get(primeKeyOfRow(row)) || [];
        const ids = uniqPositiveInts(eng.map((x) => x.rm_item_dcode));
        idsByRow.set(row, ids);
        for (const id of ids) allIds.add(id);
      }
    }
    if (!allIds.size) return;

    // RM master failing must not hide RM Available — then code falls back to the dcode.
    const [store, rmMap] = await Promise.all([storeQtyByRmItemDcodes([...allIds]), rmItemMap().catch(() => new Map())]);
    for (const row of active) {
      const ids = idsByRow.get(row) || [];
      row.rm_details = ids.map((id) => {
        const rm = rmMap.get(canonicalCode(id));
        const kg = store[id];
        return {
          rm_item_code: rm?.item_code || String(id),
          rm_item_desc: rm?.item_desc || null,
          qty_kg: kg != null && Number.isFinite(Number(kg)) ? +Number(kg).toFixed(3) : null, // store KG of this RM
        };
      });
      if (!ids.length || ids.some((id) => store[id] == null)) continue;
      row.rm_available_kg = +ids.reduce((sum, id) => sum + (Number(store[id]) || 0), 0).toFixed(3);
    }
  } catch {
    // Available stays null — list still returns Required.
  } finally {
    for (const row of rows) delete row._rm_dcodes;
  }
}

function dedupeRmWireItems(items) {
  const seen = new Set();
  const out = [];
  for (const it of items) {
    const code = it.rm_item_code;
    if (!code || seen.has(code)) continue;
    seen.add(code);
    out.push(it);
  }
  return out;
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

/** Sum numbers, ignoring null / non-numbers. */
function sum(values) {
  let total = 0;
  for (const v of values) total += Number(v) || 0;
  return total;
}

function toNumberOrNull(v) {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** "HN2" before "HN10" (numeric-aware). */
function compareCode(a, b) {
  return String(a).localeCompare(String(b), undefined, { numeric: true });
}
