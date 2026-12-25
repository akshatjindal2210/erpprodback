/**
 * Maintain Job Card → New Shortage → Accept / Merge
 * ─────────────────────────────────────────────────
 * When a new shortage for a prime item is accepted, it either:
 *   • MERGES into an existing job card of that prime item (qty is added), or
 *   • creates a NEW job card stub (plain Accept — handled by applyShortageDecisionToJobCards).
 *
 * Which job card can take a merge → MERGE_RULES. Rules are checked in order; the first rule that matches any
 * job card wins, and within that rule the oldest job card is used:
 *   simple  → Pending / Planning AND (no plan yet OR Stage 1 not complete) → qty just adds up
 *   running → Running AND Stage 1 not complete                             → qty adds, plan time / shifts recalculated
 * Stage 1 complete → no merge (even if JC is still Planning because later stages are open) → plain Accept.
 * Also no merge: Hold, Complete, no job card.
 *
 * To add a new merge case later: add one entry to MERGE_RULES. Nothing else needs to change.
 *
 * Used by:
 *   shortage/controllers/primeItem.controller.js
 *     POST /production/shortage/prime-items/merge-target → buildMergePreview   (drawer breakdown)
 *     POST /production/shortage/prime-items/approve      → mergeShortageIntoJobCard (when merge_docno is sent)
 *
 * Every function takes an optional `client` (pg transaction client) so it can run inside a transaction.
 */
import dbQuery from "../../../../../config/db/db.js";
import { IMS_TABLES, PRODUCTION_TABLES as T } from "../../../../../config/db/dbTables.js";
import { findPrimeProcess, insertAcceptRows, updateJobCard } from "../models/jobCard.model.js";
import { loadProcessPlanMapsByJobCards, saveJobCardPlan } from "../../plan/models/plan.model.js";
import { calcJobCardProductionTime } from "../jobCardProductionTime.js";
import { getImsMapsSafe, canonicalCode } from "../../../../ims/lib/utils/erp-api/lookup/imsLookup.js";
import { sqlDocDtText } from "../../../../ims/modules/box/utils/inventory/boxInventorySql.js";
import { primeStatusSql } from "../../shortage/utils/primeItemShortage.js";
import { SHORTAGE_STATUS, appendRemark, shortageNotCancelledSql, shortageStatusText } from "../../../../ims/modules/shortage/shortageStatus.js";

/**
 * Merge only while Stage 1 is not complete:
 *   simple  → Pending/Planning, and (no plan yet OR Stage 1 still open)
 *   running → Running AND Stage 1 still open
 * Stage 1 complete (even if JC is still Planning because Stage 2 is Planning) → no merge → Accept.
 */
export const MERGE_RULES = [
  { mode: "simple", match: (jc) => ["pending", "planning"].includes(jc.st) && (!jc.has_plan || jc.stage1_open) },
  { mode: "running", match: (jc) => jc.st === "running" && jc.stage1_open },
];

/** "simple" | "running" | null for one job card row (coerces pg bools). */
export const mergeModeOf = (jc) =>
  MERGE_RULES.find((r) =>
    r.match({
      st: jc?.st ?? String(jc?.status || "").trim().toLowerCase(),
      has_plan: asBool(jc?.has_plan),
      stage1_open: asBool(jc?.stage1_open),
    })
  )?.mode || null;

const run = (client, sql, params) => (client ? client.query(sql, params).then((r) => r.rows) : dbQuery(sql, params));

const asBool = (v) => v === true || v === "t" || v === "true" || v === 1 || v === "1";

/** Shortage lines of a job card: ims_shortage.docno → prod_jc.docno, prod_jc.mjcdocno = job card. */
const JC_LINES_SQL = (jcDocnoExpr) => `
  SELECT s.itemdcode, s.qty FROM ${IMS_TABLES.SHORTAGE} s
  INNER JOIN ${T.JC} a ON a.docno = s.docno AND a.isdel = false
  WHERE a.mjcdocno = ${jcDocnoExpr} AND COALESCE(s.is_deleted, false) = false AND ${shortageNotCancelledSql("s")}`;

/**
 * Job card row (mjcnew) + what the merge rules need:
 *   qty         = planqty (when set and > 0), else sum of its linked shortage qty
 *   has_plan    = numbered JC has at least one prod_plan row
 *   stage1_open = first stage (lowest stageno) still has a plan line that is not "complete"
 */
const JC_SQL = `
  SELECT jc.docno, jc.itemdcode, jc.pjobcardno, jc.status, jc.remarks, ${sqlDocDtText("jc.jobcarddt")} AS jobcarddt,
         LOWER(TRIM(COALESCE(jc.status, ''))) AS st,
         COALESCE(NULLIF(jc.planqty, 0), (SELECT SUM(l.qty) FROM (${JC_LINES_SQL("jc.docno")}) l), 0)::float AS qty,
         EXISTS (
           SELECT 1 FROM ${T.PLAN} p WHERE p.pjobcardno = jc.pjobcardno
         ) AS has_plan,
         EXISTS (SELECT 1 FROM ${T.PLAN} p
           WHERE p.pjobcardno = jc.pjobcardno AND LOWER(COALESCE(p.status, '')) <> 'complete'
             AND COALESCE(p.stageno, 1) = (SELECT MIN(COALESCE(stageno, 1)) FROM ${T.PLAN} WHERE pjobcardno = jc.pjobcardno)
         ) AS stage1_open
  FROM ${T.MJCNEW} jc
  WHERE jc.isdel = false`;

const toTarget = (row) => {
  const has_plan = asBool(row.has_plan);
  const stage1_open = asBool(row.stage1_open);
  const st = row.st;
  const { has_plan: _hp, stage1_open: _s1, st: _st, ...jc } = row;
  return { ...jc, docno: Number(row.docno), st, has_plan, stage1_open, mode: mergeModeOf({ st, has_plan, stage1_open }) };
};
/**
 * Job card the new shortage of this prime item should merge into, or null (→ plain Accept).
 * Returns { docno, pjobcardno, status, remarks, jobcarddt, qty, mode }.
 */
export async function findMergeTarget(primeKey, client = null) {
  const rows = await run(client, `${JC_SQL} AND jc.itemdcode = $1 ORDER BY jc.datec NULLS LAST, jc.docno`, [Number(primeKey)]);
  for (const rule of MERGE_RULES) {
    const hit = rows.find(rule.match);
    if (hit) return toTarget(hit);
  }
  return null;
}

const OPEN_JC_STATUSES = new Set(["pending", "planning", "running", "hold"]);

/**
 * Any open JC for this prime (Pending/Planning/Running/Hold) — blocks a 2nd JC for normal users.
 * Complete-only history does not block. Oldest first.
 */
export async function findOpenJobCard(primeKey, client = null) {
  const rows = await run(
    client,
    `${JC_SQL} AND jc.itemdcode = $1 ORDER BY jc.datec NULLS LAST, jc.docno`,
    [Number(primeKey)]
  );
  const hit = (rows || []).find((r) => OPEN_JC_STATUSES.has(String(r.st || "").trim().toLowerCase()));
  return hit ? toTarget(hit) : null;
}

/** Production estimate on the job card's saved plan for a qty → per "stage:machine" time / shifts + totals. */
function machineTimes(stages, plan, qty) {
  const est = stages?.length && plan.length ? calcJobCardProductionTime({ qty, stages, process_plan: plan }) : null;
  const byKey = new Map();
  for (const st of est?.valid ? est.stages : []) {
    for (const m of st.machines) byKey.set(`${st.stage_no}:${m.machine_id}`, { ...m, stage_no: st.stage_no, process_name: st.process_name });
  }
  return { byKey, seconds: est?.valid ? est.total_seconds : null, shifts: est?.valid ? est.shifts : null };
}

/** Item-wise qty: already on the job card (before) + this new shortage (adding) → after. */
async function itemRows(docno, pendingRows, client) {
  const { itemMap } = await getImsMapsSafe();
  const linked = await run(client, JC_LINES_SQL("$1"), [docno]);
  const byItem = new Map();
  const add = (rows, key) =>
    rows.forEach(({ itemdcode, qty }) => {
      const d = Number(itemdcode);
      const it = byItem.get(d) || { itemdcode: d, item_code: itemMap?.get(canonicalCode(d))?.item_code || String(d), before: 0, adding: 0 };
      it[key] += Number(qty) || 0;
      byItem.set(d, it);
    });
  add(linked, "before");
  add(pendingRows, "adding");
  return [...byItem.values()].map((it) => ({ ...it, after: it.before + it.adding })).sort((a, b) => a.item_code.localeCompare(b.item_code));
}

/**
 * Merge drawer data (null when there is nothing to merge into).
 * `pendingRows` = the not-yet-accepted shortage rows of this prime item ({ itemdcode, qty }).
 * Returns target + { adding_qty, after_qty, items[], lines[] (machine time/shifts before → after), totals }.
 */
export async function buildMergePreview(primeKey, pendingRows = [], client = null) {
  const target = await findMergeTarget(primeKey, client);
  if (!target) return null;

  const adding_qty = pendingRows.reduce((s, r) => s + (Number(r.qty) || 0), 0);
  const after_qty = target.qty + adding_qty;
  const plan = target.pjobcardno ? (await loadProcessPlanMapsByJobCards([target.pjobcardno], client)).get(target.pjobcardno) || [] : [];
  const stages = plan.length ? await findPrimeProcess(Number(primeKey)) : null;
  const before = machineTimes(stages, plan, target.qty);
  const after = machineTimes(stages, plan, after_qty);

  const statusOf = (stageNo, machineId) => {
    const step = plan.find((p) => Number(p.stage_no) === Number(stageNo));
    const machine = step?.machines?.find((m) => Number(m.machine_id) === Number(machineId));
    return String(machine?.status || step?.status || "pending").toLowerCase();
  };
  const lines = [...after.byKey].map(([key, m]) => ({
    stage_no: m.stage_no,
    process_name: m.process_name,
    machine_name: m.machine_name,
    status: statusOf(m.stage_no, m.machine_id),
    seconds_before: before.byKey.get(key)?.seconds ?? null,
    seconds_after: m.seconds,
    shifts_before: before.byKey.get(key)?.shifts ?? null,
    shifts_after: m.shifts,
  }));

  return {
    ...target,
    adding_qty,
    after_qty,
    items: await itemRows(target.docno, pendingRows, client),
    lines,
    seconds_before: before.seconds,
    seconds_after: after.seconds,
    shifts_before: before.shifts,
    shifts_after: after.shifts,
  };
}

/**
 * Pending shortage rows that can be merged: pending (same rule as the shortage list — primeStatusSql), not deleted,
 * and not on a live job card. A docno pointing to a deleted / missing job card counts as free.
 * Each row is locked, then updated only while it still matches this filter, so a row can never be
 * merged twice or taken from another job card — and the caller does not have to accept the rows first.
 */
const FREE_PENDING_SQL = `
  s.id = ANY($1::int[]) AND ${primeStatusSql("pending", "s")} AND COALESCE(s.is_deleted, false) = false
  AND (s.docno IS NULL OR NOT EXISTS (
    SELECT 1 FROM ${T.JC} a WHERE a.docno = s.docno AND a.isdel = false))`;

const mergeError = (message, statusCode = 409) => Object.assign(new Error(message), { statusCode });

/**
 * Save a merge — all or nothing (must run inside a transaction, `client` is required):
 *   1. lock the job card → missing: 404; other prime item or fails MERGE_RULES: 409
 *   2. accept the given pending shortage rows (FREE_PENDING_SQL), then link them through new accept rows
 *      (prod_jc, one per shortage month, mjcdocno = this job card)
 *   3. every requested row must be updated, and every row must be of `primeKey` → else 409
 *      (the caller's transaction rolls back, so nothing changes)
 *   4. planqty += addingQty (optional override) or sum of those rows' qty
 *   5. numbered job card → re-sync plan lines so machine time follows the new qty (plan statuses are kept)
 * Returns { card, ids }.
 */
export async function mergeShortageIntoJobCard({ docno, primeKey, shortageIds, remark = null, user, client, addingQty = null }) {
  const ids = [...new Set((shortageIds || []).map(Number).filter(Boolean))];
  if (!ids.length) throw mergeError("Select at least one shortage entry to merge.");

  await client.query(`SELECT 1 FROM ${T.MJCNEW} WHERE docno = $1 FOR UPDATE`, [docno]);
  const [jc] = await run(client, `${JC_SQL} AND jc.docno = $1`, [docno]);
  if (!jc) throw mergeError("Job card not found. It may have been deleted. Please refresh and try again.", 404);
  if (Number(jc.itemdcode) !== Number(primeKey)) {
    throw mergeError("This job card does not belong to the selected prime item. Please refresh and try again.");
  }
  if (!mergeModeOf(jc)) {
    throw mergeError("This job card can no longer accept a merge because its status has changed or Stage 1 is complete. Please refresh and try again.");
  }

  // Lock the rows, then update only while they are still free. A reject or another merge
  // that lands first must not be overwritten (WHERE is id-only would do that).
  const pendingRows = await run(
    client,
    `SELECT s.id, s.remarks FROM ${IMS_TABLES.SHORTAGE} s WHERE ${FREE_PENDING_SQL} FOR UPDATE`,
    [ids]
  );
  if ((pendingRows || []).length !== ids.length) {
    throw mergeError("Some shortage entries were already accepted or merged. Please refresh the list and try again.");
  }
  const merged = [];
  for (const row of pendingRows) {
    const nextRemarks = appendRemark(row.remarks, {
      remark: remark || "",
      status: SHORTAGE_STATUS.ACCEPTED,
      by: user,
    });
    const updated = await run(
      client,
      `UPDATE ${IMS_TABLES.SHORTAGE} s
       SET statuscode = $2, status = $6, remarks = $3::jsonb, updated_by = $4, updated_at = NOW()
       WHERE s.id = $5 AND ${FREE_PENDING_SQL}
       RETURNING s.id, s.qty, s.itemdcode, to_char(date_trunc('month', s.month), 'YYYY-MM-DD') AS mon`,
      [ids, SHORTAGE_STATUS.ACCEPTED, JSON.stringify(nextRemarks), user || "system", row.id, shortageStatusText(SHORTAGE_STATUS.ACCEPTED)]
    );
    if (!updated.length) {
      throw mergeError("Some shortage entries were already accepted or merged. Please refresh the list and try again.");
    }
    merged.push(updated[0]);
  }
  // Every merged row must be of this prime item (item → its prime item from IMS; no prime → the item itself).
  const { itemMap } = await getImsMapsSafe();
  const primeOf = (d) => Number(itemMap?.get(canonicalCode(d))?.primitemdcode) || Number(d);
  if (merged.some((r) => primeOf(r.itemdcode) !== Number(primeKey))) {
    throw mergeError("Some shortage entries do not belong to the selected prime item. Please refresh and try again.");
  }

  const fromRows = merged.reduce((sum, r) => sum + (Number(r.qty) || 0), 0);
  const add = Number(addingQty);
  const override = Number.isFinite(add) && add > 0 ? add : null;
  const added = override ?? fromRows;
  // Accept rows for the merged lines, linked straight to this job card.
  await insertAcceptRows({ primeKey, rows: merged, user, mjcdocno: docno, qtyOverride: override, client });
  const planqty = jc.qty + added;
  const card = await updateJobCard(docno, { planqty, updated_by: user, updated_at: new Date() }, client);
  if (card?.pjobcardno) await saveJobCardPlan(card, { client, by: user });
  return { card, ids: merged.map((r) => r.id) };
}
