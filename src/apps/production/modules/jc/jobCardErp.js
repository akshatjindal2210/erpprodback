/** Local JC numbers + mjcnew ERP helpers. */
import dbQuery from "../../../../config/db/db.js";
import { PRODUCTION_TABLES as T } from "../../../../config/db/dbTables.js";
import { syncToErp } from "../../../core/lib/services/erpSync.js";
import { fetchFromIMS, fetchImsDataRaw, parseIndianFinancialYearBounds } from "../../../ims/lib/services/ims.service.js";
import { formatPJobCardNo } from "./jobCard.config.js";
import { parseProcessPlan } from "./processPlanStatus.js";

export const ERP_REQUESTED_DATA = "mjcnew";
export const JC_SERIES_CODE = 30;
export const ERP_ACC_CODE = 852;

let fyCache = { at: 0, rows: null };

function erpIds(card) {
  const jobcardno = Number(card?.jobcardno);
  const fyid = Number(card?.fyid);
  if (!(jobcardno > 0 && fyid > 0)) return null;
  const jc = Number(card?.jcseriescode);
  return { jobcardno, fyid, jcseriescode: jc > 0 ? jc : JC_SERIES_CODE };
}

export const mjcnewFilter = {
  add(card, acc_code = ERP_ACC_CODE) {
    const k = erpIds(card);
    const planqty = Number(card?.planqty);
    if (!k || !Number.isFinite(planqty)) return null;
    const d = String(card?.jobcarddt ?? "").trim().slice(0, 10);
    let maccode;
    for (const st of parseProcessPlan(card.process_plan)) {
      const n = Number(st?.machines?.[0]?.machine_id);
      if (n > 0) {
        maccode = n;
        break;
      }
    }
    return {
      type: "add",
      jobcardno: k.jobcardno,
      jcseriescode: k.jcseriescode,
      pjobcardno: String(card.pjobcardno ?? "").trim() || formatPJobCardNo(k.jcseriescode, k.jobcardno),
      jobcarddt: /^\d{4}-\d{2}-\d{2}$/.test(d) ? `${d}T00:00:00.000Z` : undefined,
      fyid: k.fyid,
      planqty,
      itemdcode: Number(card.itemdcode),
      maccode,
      acc_code: Number(acc_code ?? ERP_ACC_CODE),
    };
  },

  update(card) {
    const k = erpIds(card);
    const planqty = Number(card?.planqty);
    if (!k || !Number.isFinite(planqty)) return null;
    return { type: "update", jobcardno: k.jobcardno, fyid: k.fyid, jcseriescode: k.jcseriescode, planqty };
  },

  delete(card) {
    const k = erpIds(card);
    const itemdcode = Number(card?.itemdcode);
    if (!k || !(itemdcode > 0)) return null;
    return {
      type: "delete",
      jobcardno: k.jobcardno,
      itemdcode,
      fyid: k.fyid,
      jcseriescode: k.jcseriescode,
    };
  },
};

/**
 * ERP job cards already open for this item (mjcnew, type "duplicate") — ERP internal API (config.erpInternalApi.url).
 * Read-only, so it runs on dev and live. ERP not reachable → 502 (the caller must not guess "none open").
 */
export async function findErpRunningJobCards(itemdcode) {
  const dcode = Number(itemdcode);
  if (!(dcode > 0)) return [];
  const res = await fetchImsDataRaw(ERP_REQUESTED_DATA, { type: "duplicate", itemdcode: dcode });
  if (!res?.success) {
    throw Object.assign(new Error("Could not check running job cards in ERP. Please try again."), { statusCode: 502 });
  }
  return Array.isArray(res.records) ? res.records : [];
}

async function erpSync(filter) {
  if (!filter) return false;
  const { type, ...data } = filter;
  return syncToErp(type, data, ERP_REQUESTED_DATA);
}

export async function syncJobCardErpAdd(card, { acc_code } = {}) {
  return erpSync(mjcnewFilter.add(card, acc_code ?? ERP_ACC_CODE));
}

export async function syncJobCardErpUpdate(card) {
  return erpSync(mjcnewFilter.update(card));
}

export async function syncJobCardErpDelete(card) {
  return erpSync(mjcnewFilter.delete(card));
}

export async function resolveFyidForJobCard(jobcarddt, overrideFyid = null) {
  if (overrideFyid != null && overrideFyid !== "") {
    const n = Number(overrideFyid);
    if (!(n > 0)) throw Object.assign(new Error("fyid must be a positive integer."), { statusCode: 400 });
    return n;
  }
  const s = String(jobcarddt ?? "").trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    throw Object.assign(new Error("jobcarddt must be YYYY-MM-DD for fyid."), { statusCode: 400 });
  }
  const [y, m, d] = s.split("-").map(Number);
  const day = new Date(y, m - 1, d);
  day.setHours(0, 0, 0, 0);
  const now = Date.now();
  if (!fyCache.rows || now - fyCache.at > 300000) {
    const rows = await fetchFromIMS("fyid");
    if (!rows?.length) throw Object.assign(new Error("ERP financial year list empty."), { statusCode: 502 });
    fyCache = { at: now, rows };
  }
  const t = day.getTime();
  for (const row of fyCache.rows) {
    const name = String(row?.fyname ?? row?.name ?? "").trim();
    if (!name) continue;
    try {
      const { from, to } = parseIndianFinancialYearBounds(name);
      if (t >= from.getTime() && t <= to.getTime()) {
        const id = Number(row.fyid ?? row.id);
        if (id > 0) return id;
      }
    } catch { /* next FY */ }
  }
  throw Object.assign(new Error(`No fyid for jobcarddt ${s}.`), { statusCode: 400 });
}

/**
 * Next number = max(ERP lists for series, local mjcnew.jobcardno for series+fyid) + 1.
 * Pass TX `client` so allocate + insert see the same local max (avoids duplicate jobcardno races).
 */
export async function nextJobcardno(jcseriescode, fyid, client = null) {
  const series = Number(jcseriescode) || JC_SERIES_CODE;
  let max = 0;
  for (const key of [ERP_REQUESTED_DATA, "prdrunjc"]) {
    try {
      for (const r of (await fetchFromIMS(key)) || []) {
        const jc = Number(r?.jcseriescode ?? r?.JCSeriesCode);
        if (jc > 0 && jc !== series) continue;
        let n = Number(r?.jobcardno ?? r?.JobCardNo);
        if (!(n > 0)) {
          const m = String(r?.pjobcardno ?? r?.PJobCardNo ?? "").match(/(\d+)$/);
          n = m ? Number(m[1]) : 0;
        }
        if (n > 0) max = Math.max(max, n);
      }
    } catch { /* try other ERP list */ }
  }
  const fy = Number(fyid);
  const localSql =
    fy > 0
      ? `SELECT COALESCE(MAX(jobcardno), 0)::int AS m FROM ${T.MJCNEW}
         WHERE jcseriescode = $1 AND fyid = $2 AND jobcardno IS NOT NULL`
      : `SELECT COALESCE(MAX(jobcardno), 0)::int AS m FROM ${T.MJCNEW}
         WHERE jcseriescode = $1 AND jobcardno IS NOT NULL`;
  const localParams = fy > 0 ? [series, fy] : [series];
  const localRows = client
    ? (await client.query(localSql, localParams)).rows
    : await dbQuery(localSql, localParams);
  max = Math.max(max, Number(localRows?.[0]?.m) || 0);
  return max + 1;
}
