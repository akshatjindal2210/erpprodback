/**
 * Monthly packing limit for Packing Entry (Daily Production) New Sticker / generate.
 *
 * Rule (business):
 * - Base = SUM(approved shortage for same item + month) — PPC + WIP + Additional + Deviation.
 *   Schedule plan is NOT used.
 * - Allowed = base + floor(base × shortage_qty_percentage/100).
 *   e.g. base 2000 + 10% ⇒ max 2200; % = 0 ⇒ max = base only.
 * - No shortage rows → base/allowed = 0 (must add shortage / Create Deviation first).
 * - Over allowed → Create Deviation first, then New Sticker.
 *
 * Used = already sticker-generated qty this month for the item (dailyprod + production boxes).
 */
import dbQuery from "../../../../../config/db/db.js";
import { IMS_TABLES as T } from "../../../../../config/db/dbTables.js";
import { getShortageQtyPercentage } from "../../../../core/configuration/models/appConfig.model.js";
import { shortageApprovedQtySql } from "../../../modules/shortage/shortageStatus.js";
import { fetchFromIMS, fetchImsDataRaw } from "../../services/ims.service.js";
import { toCalendarDateKey } from "../packing-entry/parse/packRowParse.js";
import { getItemSellableQty, resolveStickerRequestedQty } from "./itemSellableStock.js";

export { resolveStickerRequestedQty };

function pad2(n) {
  return String(n).padStart(2, "0");
}

function currentCalendarMonth() {
  return new Date().getMonth() + 1;
}

function currentYearMonth() {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
}

/** Resolve YYYY-MM and schmonth (1–12) from optional doc_dt / year_month. */
export function resolveLimitMonth({ doc_dt = null, year_month = null } = {}) {
  const ymRaw = year_month != null ? String(year_month).trim().slice(0, 7) : "";
  if (/^\d{4}-\d{2}$/.test(ymRaw)) {
    return { yearMonth: ymRaw, schmonth: parseInt(ymRaw.slice(5, 7), 10) };
  }

  const key = toCalendarDateKey(doc_dt);
  if (/^\d{4}-\d{2}-\d{2}$/.test(key)) {
    return {
      yearMonth: key.slice(0, 7),
      schmonth: parseInt(key.slice(5, 7), 10),
    };
  }

  return {
    yearMonth: currentYearMonth(),
    schmonth: currentCalendarMonth(),
  };
}

/**
 * Qty already stickered this month for the item.
 * GREATEST(dailyprod total_qty, production box qty sum).
 */
export async function getItemMonthlyPackingUsed(
  itemdcode,
  { yearMonth = currentYearMonth(), excludeDocNo = null } = {}
) {
  const code = String(itemdcode ?? "").trim();
  if (!code || !yearMonth) return 0;

  const values = [code, yearMonth];
  let excludeSql = "";
  if (excludeDocNo != null && String(excludeDocNo).trim() !== "") {
    values.push(String(excludeDocNo).trim());
    excludeSql = `AND TRIM(dp.doc_no::text) IS DISTINCT FROM $${values.length}`;
  }

  const monthExpr = `to_char(
    COALESCE(dp.doc_dt, dp.system_generate_date::date, CURRENT_DATE),
    'YYYY-MM'
  )`;

  const [dpRows, boxRows] = await Promise.all([
    dbQuery(
      `SELECT COALESCE(SUM(COALESCE(dp.total_qty, 0)), 0)::float AS used_qty
       FROM ims_dailyprod dp
       WHERE dp.sticker_generated = true
         AND TRIM(dp.item_dcode::text) = TRIM($1::text)
         AND ${monthExpr} = $2
         ${excludeSql}`,
      values
    ),
    dbQuery(
      `SELECT COALESCE(SUM(COALESCE(b.qty, 0)), 0)::float AS used_qty
       FROM ims_box_table b
       INNER JOIN ims_dailyprod dp
         ON TRIM(b.packing_number::text) = TRIM(dp.doc_no::text)
       WHERE b.is_deleted = false
         AND b.sa_id IS NULL
         AND dp.sticker_generated = true
         AND TRIM(dp.item_dcode::text) = TRIM($1::text)
         AND ${monthExpr} = $2
         ${excludeSql}`,
      values
    ),
  ]);

  const fromDp = Number(dpRows?.[0]?.used_qty) || 0;
  const fromBoxes = Number(boxRows?.[0]?.used_qty) || 0;
  return Math.max(fromDp, fromBoxes);
}

/**
 * Batch packing-used for many items × months.
 * Returns Map<itemdcode string, totalUsed> where totalUsed = sum over months of
 * GREATEST(dailyprod, boxes) for that item+month.
 */
export async function getItemsMonthlyPackingUsedBatch(itemdcodes = [], yearMonths = [], { byMonth = false } = {}) {
  const codes = [
    ...new Set(
      (itemdcodes || [])
        .map((c) => String(c ?? "").trim())
        .filter(Boolean)
    ),
  ];
  const months = [
    ...new Set(
      (yearMonths || [])
        .map((m) => String(m ?? "").trim().slice(0, 7))
        .filter((m) => /^\d{4}-\d{2}$/.test(m))
    ),
  ];
  const out = byMonth ? new Map() : new Map(codes.map((c) => [c, 0]));
  if (!codes.length || !months.length) return out;

  const monthExpr = `to_char(
    COALESCE(dp.doc_dt, dp.system_generate_date::date, CURRENT_DATE),
    'YYYY-MM'
  )`;

  const [dpRows, boxRows] = await Promise.all([
    dbQuery(
      `SELECT TRIM(dp.item_dcode::text) AS itemdcode,
              ${monthExpr} AS ym,
              COALESCE(SUM(COALESCE(dp.total_qty, 0)), 0)::float AS used_qty
       FROM ims_dailyprod dp
       WHERE dp.sticker_generated = true
         AND TRIM(dp.item_dcode::text) = ANY($1::text[])
         AND ${monthExpr} = ANY($2::text[])
       GROUP BY 1, 2`,
      [codes, months]
    ),
    dbQuery(
      `SELECT TRIM(dp.item_dcode::text) AS itemdcode,
              ${monthExpr} AS ym,
              COALESCE(SUM(COALESCE(b.qty, 0)), 0)::float AS used_qty
       FROM ims_box_table b
       INNER JOIN ims_dailyprod dp
         ON TRIM(b.packing_number::text) = TRIM(dp.doc_no::text)
       WHERE b.is_deleted = false
         AND b.sa_id IS NULL
         AND dp.sticker_generated = true
         AND TRIM(dp.item_dcode::text) = ANY($1::text[])
         AND ${monthExpr} = ANY($2::text[])
       GROUP BY 1, 2`,
      [codes, months]
    ),
  ]);

  const perKey = new Map();
  for (const row of dpRows || []) {
    const key = `${String(row.itemdcode).trim()}|${String(row.ym).trim()}`;
    const prev = perKey.get(key) || { dp: 0, box: 0 };
    prev.dp = Number(row.used_qty) || 0;
    perKey.set(key, prev);
  }
  for (const row of boxRows || []) {
    const key = `${String(row.itemdcode).trim()}|${String(row.ym).trim()}`;
    const prev = perKey.get(key) || { dp: 0, box: 0 };
    prev.box = Number(row.used_qty) || 0;
    perKey.set(key, prev);
  }

  for (const [key, vals] of perKey.entries()) {
    const used = Math.max(vals.dp, vals.box);
    if (byMonth) out.set(key, used);
    else {
      const itemdcode = key.split("|")[0];
      if (out.has(itemdcode)) out.set(itemdcode, (out.get(itemdcode) || 0) + used);
    }
  }
  return out;
}

/**
 * All approved shortage qty for item/month (PPC + WIP + Additional + Deviation).
 * This is the monthly packing budget for Packing Entry stickers.
 */
export async function getApprovedShortageQty(itemdcode, yearMonth = currentYearMonth()) {
  const code = parseInt(String(itemdcode), 10);
  const ym = String(yearMonth || "").slice(0, 7);
  if (!Number.isFinite(code) || !/^\d{4}-\d{2}$/.test(ym)) {
    return { total: 0, hasRows: false, deviation: 0, ppcAdditional: 0 };
  }

  const [row] = await dbQuery(
    `SELECT
       COUNT(*)::int AS row_count,
       COALESCE(SUM(COALESCE(qty, 0)), 0)::float AS shortage_qty,
       COALESCE(SUM(CASE WHEN type = 'Deviation' THEN COALESCE(qty, 0) ELSE 0 END), 0)::float AS deviation_qty,
       COALESCE(SUM(CASE WHEN type IN ('PPC', 'Additional') THEN COALESCE(qty, 0) ELSE 0 END), 0)::float AS ppc_additional_qty
     FROM ${T.SHORTAGE}
     WHERE is_deleted = false
       AND ${shortageApprovedQtySql()}
       AND itemdcode = $1
       AND to_char(month, 'YYYY-MM') = $2`,
    [code, ym]
  );

  const rowCount = Number(row?.row_count) || 0;
  return {
    total: Number(row?.shortage_qty) || 0,
    deviation: Number(row?.deviation_qty) || 0,
    ppcAdditional: Number(row?.ppc_additional_qty) || 0,
    hasRows: rowCount > 0,
  };
}

function reorderFromItem(row) {
  if (!row || typeof row !== "object") return 0;
  for (const [key, value] of Object.entries(row)) {
    if (String(key).replace(/[^a-z]/gi, "").toLowerCase() !== "reorderqty") continue;
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

function maxQtyFromItem(row) {
  if (!row || typeof row !== "object") return 0;
  for (const [key, value] of Object.entries(row)) {
    if (String(key).replace(/[^a-z]/gi, "").toLowerCase() !== "maxqty") continue;
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

function findImsItemRow(records, itemdcode, itemCode = null) {
  const code = String(itemdcode ?? "").trim();
  const codeText = String(itemCode ?? "").trim().toUpperCase();
  if (!code && !codeText) return null;
  return (records || []).find((r) => {
    const d = String(r.ItemDcode ?? r.itemdcode ?? r.Itemdcode ?? "").trim();
    const c = String(r.Item_Code ?? r.item_code ?? r.ItemCode ?? r.itemcode ?? "").trim().toUpperCase();
    if (code && d === code) return true;
    if (codeText && c === codeText) return true;
    return false;
  }) || null;
}

async function getItemReorderQty(itemdcode, itemCode = null) {
  const row = findImsItemRow(await fetchFromIMS("item"), itemdcode, itemCode);
  return reorderFromItem(row);
}

async function getItemMaxQty(itemdcode, itemCode = null) {
  const row = findImsItemRow(await fetchFromIMS("item"), itemdcode, itemCode);
  return maxQtyFromItem(row);
}

function imsScheduleRows(records, itemdcode, schmonth, itemCode) {
  const code = Number(itemdcode);
  const month = Number(schmonth);
  const codeText = String(itemCode ?? "").trim().toUpperCase();
  return (records || []).flatMap((row) => {
    const item = Number(row?.itemdcode ?? row?.item_dcode ?? row?.ItemDcode);
    const rowCode = String(row?.item_code ?? row?.Item_Code ?? row?.itemcode ?? "").trim().toUpperCase();
    const m = Number(row?.schmonth ?? row?.Schmonth ?? row?.sch_month);
    const itemMatch = (Number.isFinite(code) && item === code) || (codeText && rowCode === codeText);
    if (!itemMatch || m !== month) return [];
    return [{
      schno: String(row?.schno ?? row?.Schno ?? "").trim(),
      itemdcode: item,
      totalqty: Number(row?.totalqty ?? row?.total_qty ?? row?.Totalqty) || 0,
    }];
  });
}

/** Approved customer out-entry box qty for this item in YYYY-MM. Not schedule_plan, not forwarding-note qty. */
async function getItemMonthDispatchedQty(itemdcode, yearMonth) {
  const code = Number(itemdcode);
  const ym = String(yearMonth || "").slice(0, 7);
  if (!Number.isFinite(code) || !/^\d{4}-\d{2}$/.test(ym)) return 0;

  const [row] = await dbQuery(
    `SELECT COALESCE(SUM(b.qty), 0)::float AS dispatch_qty
     FROM ${T.BOX_TABLE} b
     JOIN ${T.OUT_ENTRY} o
       ON o.out_uid = b.out_uid
      AND o.is_deleted = false
      AND o.approved = true
      AND COALESCE(NULLIF(TRIM(o.entry_type::text), ''), 'forwarding_note') IN ('forwarding_note', 'inventory_out')
     JOIN ${T.DAILYPROD} dp
       ON TRIM(dp.doc_no::text) = TRIM(b.packing_number::text)
     WHERE b.is_deleted = false
       AND dp.item_dcode = $1
       AND to_char(COALESCE(o.approved_at, o.created_at), 'YYYY-MM') = $2`,
    [code, ym]
  );
  return Number(row?.dispatch_qty) || 0;
}

/** IMS schedule for the month. Balance = that qty minus out-entry dispatch. */
async function loadItemMonthSchedulePair(itemdcode, schmonth, itemCode, yearMonth) {
  const code = Number(itemdcode);
  const month = Number(schmonth);
  const codeText = String(itemCode ?? "").trim();
  if ((!Number.isFinite(code) && !codeText) || month < 1 || month > 12) {
    return { scheduleQty: 0, dispatchQty: 0, balanceQty: 0 };
  }

  const [imsRaw, dispatchQty] = await Promise.all([
    fetchImsDataRaw("schdule", null),
    getItemMonthDispatchedQty(code, yearMonth),
  ]);
  const plans = imsScheduleRows(imsRaw?.records, code, month, codeText);
  const scheduleQty = plans.reduce((sum, plan) => sum + (Number(plan.totalqty) || 0), 0);
  return { scheduleQty, dispatchQty, balanceQty: Math.max(0, scheduleQty - dispatchQty) };
}

/**
 * Evaluate monthly packing limit (Packing Entry / Daily Production).
 * withReorder: also loads schedule / FG reorder / item Max (Create Deviation + Auto).
 */
export async function evaluateMonthlyPackingLimit({itemdcode, item_code = null, total_qty, packing_config, doc_no, doc_dt = null, year_month = null, withReorder = false}) {
  const requestedQty = resolveStickerRequestedQty({ total_qty, packing_config });
  const { yearMonth, schmonth: month } = resolveLimitMonth({ doc_dt, year_month });

  const [monthUsedQty, shortagePackedQty, shortage, pct, fgStockQty] = await Promise.all([
    getItemMonthlyPackingUsed(itemdcode, { yearMonth, excludeDocNo: doc_no }),
    withReorder ? getItemMonthlyPackingUsed(itemdcode, { yearMonth }) : 0,
    getApprovedShortageQty(itemdcode, yearMonth),
    getShortageQtyPercentage(),
    getItemSellableQty(itemdcode),
  ]);
  const [schedulePair, reorderQty, itemMaxQty] = withReorder
    ? await Promise.all([
        loadItemMonthSchedulePair(itemdcode, month, item_code, yearMonth),
        getItemReorderQty(itemdcode, item_code),
        getItemMaxQty(itemdcode, item_code),
      ])
    : [null, 0, 0];
  const scheduleQty = schedulePair?.scheduleQty ?? 0;
  const dispatchQty = schedulePair?.dispatchQty ?? 0;
  const scheduleBalanceQty = schedulePair?.balanceQty ?? 0;

  // Packing limit formula:
  //   allowed  = shortage + floor(shortage × tolerance%)
  //   projected = month used + current packing
  //   excess   = max(0, projected − allowed)
  //   ok       = projected ≤ allowed
  const baseQty = shortage.total;
  const toleranceQty = Math.floor(baseQty * (pct / 100));
  const allowedLimit = baseQty + toleranceQty;
  const projectedTotal = monthUsedQty + requestedQty;
  const excessQty = Math.max(0, projectedTotal - allowedLimit);

  return {
    ok: projectedTotal <= allowedLimit,
    skipped: false,
    reason: shortage.hasRows ? "shortage_cap" : "no_shortage",
    requested_qty: requestedQty,
    month_used_qty: monthUsedQty,
    projected_total: projectedTotal,
    monthly_requirement: 0,
    schedule_qty: scheduleQty,
    dispatch_qty: dispatchQty,
    schedule_balance_qty: scheduleBalanceQty,
    shortage_qty: shortage.ppcAdditional, // PPC + Additional only (display)
    shortage_balance_qty: Math.max(0, shortage.ppcAdditional - (withReorder ? shortagePackedQty : monthUsedQty)),
    reorder_qty: reorderQty,
    fg_stock_qty: fgStockQty,
    in_hand_qty: fgStockQty,
    item_max_qty: itemMaxQty,
    base_qty: baseQty,
    base_allowed_limit: baseQty,
    tolerance_qty: toleranceQty,
    shortage_buffer_qty: shortage.total,
    shortage_deviation_qty: shortage.deviation,
    has_shortage_rows: shortage.hasRows,
    allowed_limit: allowedLimit,
    shortage_qty_percentage: pct,
    excess_qty: excessQty,
    schmonth: month,
    year_month: yearMonth,
  };
}

/** Pending packing rows — true when Create Deviation is required before New Sticker. */
export async function rowNeedsPackingDeviation(row = {}) {
  if (row?.sticker_generated === true || row?.sticker_generated === "true") return false;
  const itemdcode = row.item_dcode ?? row.itemdcode;
  if (itemdcode == null || String(itemdcode).trim() === "") return false;

  const check = await evaluateMonthlyPackingLimit({
    itemdcode,
    total_qty: row.total_qty,
    doc_no: row.doc_no != null ? String(row.doc_no).trim() : null,
    doc_dt: row.doc_dt,
  });
  return !check.ok && !check.skipped;
}

/**
 * Month-used qty per item+month (dailyprod and boxes separately) plus the share of each listed doc,
 * so `used excluding doc` matches getItemMonthlyPackingUsed without one query per row.
 */
async function loadMonthlyUsedParts(codes, months, docNos) {
  const monthExpr = `to_char(
    COALESCE(dp.doc_dt, dp.system_generate_date::date, CURRENT_DATE),
    'YYYY-MM'
  )`;
  const docKeyExpr = `CASE WHEN TRIM(dp.doc_no::text) = ANY($3::text[]) THEN TRIM(dp.doc_no::text) END`;
  const grouped = (inner) => `
    SELECT itemdcode, ym, doc_key, GROUPING(doc_key) AS is_total,
           COALESCE(SUM(COALESCE(qty, 0)), 0)::float AS used_qty
    FROM (${inner}) s
    GROUP BY GROUPING SETS ((itemdcode, ym), (itemdcode, ym, doc_key))`;
  const params = [codes, months, docNos];

  const [dpRows, boxRows] = await Promise.all([
    dbQuery(
      grouped(`
        SELECT TRIM(dp.item_dcode::text) AS itemdcode, ${monthExpr} AS ym, ${docKeyExpr} AS doc_key, dp.total_qty AS qty
        FROM ims_dailyprod dp
        WHERE dp.sticker_generated = true
          AND TRIM(dp.item_dcode::text) = ANY($1::text[])
          AND ${monthExpr} = ANY($2::text[])`),
      params
    ),
    dbQuery(
      grouped(`
        SELECT TRIM(dp.item_dcode::text) AS itemdcode, ${monthExpr} AS ym, ${docKeyExpr} AS doc_key, b.qty AS qty
        FROM ims_box_table b
        INNER JOIN ims_dailyprod dp
          ON TRIM(b.packing_number::text) = TRIM(dp.doc_no::text)
        WHERE b.is_deleted = false
          AND b.sa_id IS NULL
          AND dp.sticker_generated = true
          AND TRIM(dp.item_dcode::text) = ANY($1::text[])
          AND ${monthExpr} = ANY($2::text[])`),
      params
    ),
  ]);

  const toMaps = (rows) => {
    const totals = new Map();
    const perDoc = new Map();
    for (const r of rows || []) {
      const key = `${r.itemdcode}|${r.ym}`;
      if (Number(r.is_total) === 1) totals.set(key, Number(r.used_qty) || 0);
      else if (r.doc_key != null) perDoc.set(`${key}|${r.doc_key}`, Number(r.used_qty) || 0);
    }
    return { totals, perDoc };
  };
  return { dp: toMaps(dpRows), box: toMaps(boxRows) };
}

async function loadApprovedShortageTotals(codes, months) {
  const ids = [...new Set(codes.map((c) => parseInt(c, 10)).filter((n) => Number.isFinite(n)))];
  const out = new Map();
  if (!ids.length) return out;
  const rows = await dbQuery(
    `SELECT itemdcode, to_char(month, 'YYYY-MM') AS ym,
            COALESCE(SUM(COALESCE(qty, 0)), 0)::float AS shortage_qty
     FROM ${T.SHORTAGE}
     WHERE is_deleted = false
       AND ${shortageApprovedQtySql()}
       AND itemdcode = ANY($1::int[])
       AND to_char(month, 'YYYY-MM') = ANY($2::text[])
     GROUP BY 1, 2`,
    [ids, months]
  );
  for (const r of rows || []) out.set(`${Number(r.itemdcode)}|${r.ym}`, Number(r.shortage_qty) || 0);
  return out;
}

/**
 * Attach `needs_deviation` for packing-entry pending list (red row hint in UI).
 * Same rule as rowNeedsPackingDeviation, batched: a constant number of queries per page
 * (per-row queries exhaust the DB pool on wide date ranges).
 */
export async function attachNeedsDeviationFlag(rows = []) {
  if (!Array.isArray(rows) || !rows.length) return rows;

  const checks = rows.map((row) => {
    if (row?.sticker_generated === true || row?.sticker_generated === "true") return null;
    const itemdcode = row.item_dcode ?? row.itemdcode;
    if (itemdcode == null || String(itemdcode).trim() === "") return null;
    return {
      code: String(itemdcode).trim(),
      yearMonth: resolveLimitMonth({ doc_dt: row.doc_dt }).yearMonth,
      docNo: row.doc_no != null ? String(row.doc_no).trim() : "",
      requestedQty: resolveStickerRequestedQty({ total_qty: row.total_qty }),
    };
  });

  const active = checks.filter(Boolean);
  if (!active.length) return rows.map((row) => ({ ...row, needs_deviation: false }));

  const codes = [...new Set(active.map((c) => c.code))];
  const months = [...new Set(active.map((c) => c.yearMonth))];
  const docNos = [...new Set(active.map((c) => c.docNo).filter(Boolean))];

  const [used, shortageTotals, pct] = await Promise.all([
    loadMonthlyUsedParts(codes, months, docNos),
    loadApprovedShortageTotals(codes, months),
    getShortageQtyPercentage(),
  ]);

  const usedExcludingDoc = ({ totals, perDoc }, key, docNo) => {
    const total = totals.get(key) || 0;
    const own = docNo ? perDoc.get(`${key}|${docNo}`) || 0 : 0;
    return own ? total - own : total;
  };

  return rows.map((row, idx) => {
    const c = checks[idx];
    if (!c) return { ...row, needs_deviation: false };
    const key = `${c.code}|${c.yearMonth}`;
    const monthUsedQty = Math.max(usedExcludingDoc(used.dp, key, c.docNo), usedExcludingDoc(used.box, key, c.docNo));
    const itemId = parseInt(c.code, 10);
    const baseQty = Number.isFinite(itemId) ? shortageTotals.get(`${itemId}|${c.yearMonth}`) || 0 : 0;
    const allowedLimit = baseQty + Math.floor(baseQty * (pct / 100));
    return { ...row, needs_deviation: monthUsedQty + c.requestedQty > allowedLimit };
  });
}
