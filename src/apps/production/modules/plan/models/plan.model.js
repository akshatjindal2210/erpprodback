/** prod_plan model — planCols() aliases DB cols to FE keys. */
import dbQuery from "../../../../../config/db/db.js";
import { PRODUCTION_TABLES as T, ENGINEERING_TABLES as E } from "../../../../../config/db/dbTables.js";
import { buildProcessPlanFromPlanRows, parseProcessPlan, PROCESS_STATUS, PROCESS_STATUS_VALUES, rollupJcStatusFromPlanStatuses, statusForPlanRow, stripPlanStatuses } from "../../jc/processPlanStatus.js";
import { updateJobCard } from "../../jc/models/jobCard.model.js";
import { ratesByMac } from "./planManpower.model.js";
import { getImsMapsSafe, canonicalCode } from "../../../../ims/lib/utils/erp-api/lookup/imsLookup.js";
import { issueQtyKg } from "../../jc/jobCard.config.js";
import { calcMachineSetupRunMins } from "../../jc/jobCardProductionTime.js";
import { assertStageCompleteOrder, canStart } from "../utils/schedule/planSchedule.js";
import { nextQueueSeq, pickQueueSeq } from "../utils/live-dates/planLiveDates.js";
import { getProductionCompleteQtyGateEnabled, getProductionCompleteQtyTolerancePct } from "../../../../core/configuration/models/appConfig.model.js";

/**
 * Produced qty for a plan stage = SUM(prod_entry.pqty) for this JC + process
 * (legacy rows with null rproc matched by machine). When the process repeats in another stage of
 * this JC, entries of the other stage are left out (entries without rstage still count).
 */
async function producedQtyForPlanLine(line) {
  const empty = { produced: 0, entry_count: 0 };
  const jc = String(line?.pjobcardno || "").trim();
  if (!jc) return empty;
  const proc = Number(line?.proccode);
  const mac = Number(line?.maccode);
  const hasProc = Number.isFinite(proc) && proc > 0;
  const hasMac = Number.isFinite(mac) && mac > 0;

  let sql = `SELECT COALESCE(SUM(pqty), 0) AS produced_qty, COUNT(*)::int AS entry_count
    FROM ${T.ENTRY}
    WHERE pjobcardno = $1`;
  const params = [jc];

  if (hasProc && hasMac) {
    sql += ` AND (rproc = $2 OR (rproc IS NULL AND machine = $3))`;
    params.push(proc, mac);
  } else if (hasProc) {
    sql += ` AND rproc = $2`;
    params.push(proc);
  } else if (hasMac) {
    sql += ` AND machine = $2`;
    params.push(mac);
  }

  const stageNo = Number(line?.stage_no);
  if (hasProc && stageNo > 0) {
    params.push(stageNo);
    sql += ` AND (rstage IS NULL OR rstage = $${params.length}
      OR (SELECT COUNT(DISTINCT p.stageno) FROM ${T.PLAN} p WHERE p.pjobcardno = $1 AND p.proccode = $2) < 2)`;
  }

  const [row] = await runQuery(sql, params);
  return {
    produced: Math.max(0, Number(row?.produced_qty) || 0),
    entry_count: Math.max(0, Number(row?.entry_count) || 0),
  };
}

/**
 * ±% gate vs JC plan qty — only when config gate is On and PE rows exist.
 * Gate default Off (PE not ready). Turn on later in Settings → Production.
 */
async function assertCompleteQtyWithinTolerance(line) {
  if (!(await getProductionCompleteQtyGateEnabled())) {
    return { ok: true, skipped: true, disabled: true };
  }

  const { produced, entry_count } = await producedQtyForPlanLine(line);
  if (!(entry_count > 0)) return { ok: true, skipped: true, produced: 0, entry_count: 0 };

  const required = Math.max(0, Number(line?.qty) || 0);
  const tolPct = await getProductionCompleteQtyTolerancePct();
  const band = required * (tolPct / 100);
  const lo = required - band;
  const hi = required + band;
  if (produced >= lo && produced <= hi) {
    return { ok: true, produced, required, tolPct, lo, hi, entry_count };
  }

  const fmt = (n) => {
    const v = Number(n);
    if (!Number.isFinite(v)) return "0";
    return Number.isInteger(v) ? String(v) : String(Math.round(v * 100) / 100);
  };
  const err = new Error(
    `Cannot complete — produced qty ${fmt(produced)} is outside ±${fmt(tolPct)}% of required qty ${fmt(required)} (allowed ${fmt(lo)}–${fmt(hi)}).`
  );
  err.statusCode = 400;
  throw err;
}

/** Keep in sync with frontend BOARD_REORDER_MSG (job-card-board/board.js). */
const BOARD_REORDER_MSG = {
  running: "Hold this job first to move it.",
  complete: "Completed jobs cannot be moved.",
  runningMustTop: "Running jobs must stay at the top.",
};

/** RM required KG for the JC (same formula as Maintain Job Card "RM Required"). */
async function rmQtyKgForCard(card) {
  const qty = Number(card?.planqty);
  if (!Number.isFinite(qty) || qty < 0) return null;
  try {
    const { itemMap } = await getImsMapsSafe();
    const w = Number(itemMap.get(canonicalCode(card?.itemdcode))?.gweight);
    return issueQtyKg(Number.isFinite(w) && w > 0 ? w : null, qty);
  } catch {
    return null;
  }
}

/** Process-plan RM wire → prod_plan.rmitemdcode + rmqty (KG). */
function rmCols(stageRm, rmQty) {
  const r = (stageRm || [])[0];
  const itemdcode = Number(r?.itemdcode ?? r?.rm_item_dcode);
  return {
    itemdcode: Number.isFinite(itemdcode) && itemdcode > 0 ? itemdcode : null,
    qty: rmQty != null && Number.isFinite(Number(rmQty)) ? Number(rmQty) : null,
  };
}

/**
 * Production Planning is planning-only for now.
 * Hold / Done / FIFO use prod_plan_log + manpower — do NOT write prod_entry from Plan.
 * (Entry module stays separate; wire later when shop-floor entry owns qty.)
 */

const JOIN = `
  LEFT JOIN ${E.PROCESS_MASTER} pr ON pr.proccode = p.proccode AND COALESCE(pr.is_deleted, false) = false
  LEFT JOIN ${E.MACHINE_MASTER} m ON m.maccode = p.maccode AND COALESCE(m.is_deleted, false) = false`;

/**
 * DB cols (stageno, rmitemdcode, seq, …) → legacy API keys (pjobcardno, stage_no, …).
 * Pass a table alias ("p") for joins; "" for UPDATE … RETURNING.
 */
function planCols(alias = "") {
  const a = alias ? `${alias}.` : "";
  return `${a}docno, ${a}pjobcardno, ${a}proccode, ${a}maccode, ${a}stageno AS stage_no, ${a}status,
  ${a}rmitemdcode AS rm_itemdcode, ${a}rmqty AS rm_qty,
  ${a}seq AS queue_seq, ${a}actstart AS act_start, ${a}actend AS act_end,
  ${a}setupmin AS setup_min, ${a}runmin AS run_min,
  ${a}usere AS updated_by, ${a}usere AS updated_by_name, ${a}datee AS updated_at`;
}

const LIST_SQL = `SELECT ${planCols("p")},
  pr.procname AS process_name, pr.deptname AS process_deptname, m.macname AS machine_name,
  j.docno AS job_card_docno, j.itemdcode, j.planqty AS qty,
  j.jobcarddt, j.status AS card_status
  FROM ${T.PLAN} p
  INNER JOIN ${T.JC} j ON j.pjobcardno = p.pjobcardno AND j.approved = true AND COALESCE(j.is_deleted, false) = false
  ${JOIN}`;

/** Run query — uses transaction client if given. */
async function runQuery(sql, params, client) {
  if (client) return (await client.query(sql, params)).rows;
  return dbQuery(sql, params);
}

function userName(value) {
  return String(value || "").trim() || "System";
}

/**
 * Backfill queue_seq for lines that never got one (legacy / race).
 * Any finite value is valid (including negatives / fractions from top-insert).
 * Only null / blank → append MAX+1 on that machine.
 */
async function ensurePlanQueueSeq(pjobcardno, client = null) {
  const pjc = String(pjobcardno || "").trim();
  if (!pjc) return;
  const rows = await runQuery(
    `SELECT docno, maccode, seq AS queue_seq FROM ${T.PLAN} WHERE pjobcardno = $1 ORDER BY docno`,
    [pjc],
    client
  );
  for (const row of rows || []) {
    if (row.queue_seq != null && row.queue_seq !== "" && Number.isFinite(Number(row.queue_seq))) {
      continue;
    }
    const seq = await nextQueueSeq(runQuery, T.PLAN, row.maccode, client);
    await runQuery(`UPDATE ${T.PLAN} SET seq = $2 WHERE docno = $1`, [row.docno, seq], client);
  }
}

function getFirstStageNo(plan) {
  const nums = parseProcessPlan(plan)
    .map((s) => Number(s.stage_no))
    .filter((n) => Number.isFinite(n));
  return nums.length ? Math.min(...nums) : 1;
}

/** Attach IMS item_code from prod_plan.rmitemdcode (API key rm_itemdcode). */
export async function withRmItemCodes(rows = []) {
  if (!rows?.length) return rows || [];
  let itemMap;
  try {
    ({ itemMap } = await getImsMapsSafe());
  } catch {
    return rows;
  }
  if (!itemMap?.size) return rows;
  return rows.map((row) => {
    const d = Number(row?.rm_itemdcode);
    if (!(d > 0)) return row;
    const code = itemMap.get(canonicalCode(d))?.item_code;
    return code ? { ...row, rm_item_code: String(code).trim() } : row;
  });
}

/** Build process_plan[] map for many job cards (for list / JC helpers). */
export async function loadProcessPlanMapsByJobCards(pjobcardnos = [], client = null) {
  const nos = [...new Set((pjobcardnos || []).map((n) => String(n || "").trim()).filter(Boolean))];
  const result = new Map(nos.map((n) => [n, []]));
  if (!nos.length) return result;

  const rows = await runQuery(
    `SELECT p.pjobcardno, p.proccode, p.maccode, p.stageno AS stage_no, p.status,
            p.rmitemdcode AS rm_itemdcode, p.rmqty AS rm_qty,
            pr.procname AS process_name, m.macname AS machine_name
     FROM ${T.PLAN} p ${JOIN}
     WHERE p.pjobcardno = ANY($1::text[])
     ORDER BY p.stageno NULLS LAST, p.proccode, p.maccode`,
    [nos],
    client
  );

  const labeled = await withRmItemCodes(rows || []);
  const byJc = new Map();
  for (const row of labeled) {
    const pjc = String(row.pjobcardno);
    if (!byJc.has(pjc)) byJc.set(pjc, []);
    byJc.get(pjc).push(row);
  }
  for (const [pjc, jcRows] of byJc) {
    result.set(pjc, buildProcessPlanFromPlanRows(jcRows));
  }
  return result;
}

export async function jobCardHasPlan(pjobcardno, client = null) {
  const pjc = String(pjobcardno || "").trim();
  if (!pjc) return false;
  const [row] = await runQuery(
    `SELECT 1 AS ok FROM ${T.PLAN} WHERE pjobcardno = $1 LIMIT 1`,
    [pjc],
    client
  );
  return Boolean(row);
}

/** Attach process_plan array on each plan row. */
async function attachProcessPlan(rows = []) {
  const plans = await loadProcessPlanMapsByJobCards(rows.map((r) => r.pjobcardno));
  return rows.map((r) => ({
    ...r,
    process_plan: plans.get(String(r.pjobcardno || "").trim()) || [],
  }));
}

/** Board / table list. */
export async function listPlanRows(jcDocno, filters = {}) {
  const where = [];
  const params = [];

  const jcId = Number(jcDocno);
  if (jcId) {
    params.push(jcId);
    where.push(`j.docno = $${params.length}`);
  }

  // from_date / to_date filtered after live dates in listPlanningTableRows.
  const whereSql = where.length ? ` WHERE ${where.join(" AND ")}` : "";
  const orderSql = `ORDER BY p.maccode NULLS LAST, p.seq ASC NULLS LAST, p.pjobcardno ASC, p.stageno, p.proccode`;

  // Pending → Planning only.
  await runQuery(
    `UPDATE ${T.PLAN} SET status = $1
     WHERE LOWER(COALESCE(status, '')) = $2`,
    [PROCESS_STATUS.PLANNING, PROCESS_STATUS.PENDING]
  );
  const rows = await runQuery(`${LIST_SQL}${whereSql} ${orderSql}`, params);
  return attachProcessPlan(rows);
}

/**
 * Board drag → POST /plan/reorder
 *
 * Body from FE: { maccode, ordered_docnos (open cards top→bottom), moved_docno }
 *
 * Happy path (normal drag):
 *   Look at the card above and below the moved one.
 *   Set moved.queue_seq = (above + below) / 2.
 *   Neighbors are NOT updated. Example: 1,2,3,4 → drop between 2 and 3 → only that row becomes 2.5.
 *
 * Fallback (rare):
 *   If mid cannot fit (same seq, bad/minus neighbor, etc.) → rewrite this open list as 1,2,3…
 *
 * Guards:
 *   Complete in list → 400 (Complete stays at queue_seq 0)
 *   Running always top — cannot move a Running row; Hold first
 *   Other open cards may reorder freely below Running
 */
export async function reorderMachinePlanQueue({
  maccode,
  orderedDocnos = [],
  movedDocno = null,
  by = "System",
} = {}) {
  const mac = Number(maccode);
  const ids = [...new Set((orderedDocnos || []).map(Number).filter((n) => n > 0))];
  if (!(mac > 0) || !ids.length) {
    const err = new Error(!(mac > 0) ? "maccode is required." : "ordered_docnos required.");
    err.statusCode = 400;
    throw err;
  }

  const rows = await runQuery(
    `SELECT docno, maccode, status, seq AS queue_seq
     FROM ${T.PLAN}
     WHERE maccode = $1 AND docno = ANY($2::int[])`,
    [mac, ids]
  );
  if (rows.length !== ids.length) {
    const err = new Error("Some plan lines are missing or not on this machine.");
    err.statusCode = 400;
    throw err;
  }

  const st = (r) => String(r.status || "").toLowerCase();
  if (rows.some((r) => st(r) === PROCESS_STATUS.COMPLETE)) {
    const err = new Error(BOARD_REORDER_MSG.complete);
    err.statusCode = 400;
    throw err;
  }

  const now = new Date();
  const user = userName(by);
  const byId = new Map(rows.map((r) => [Number(r.docno), r]));

  // Prefer FE moved_docno; if missing, find the first card whose order changed.
  let moveId = Number(movedDocno) > 0 ? Number(movedDocno) : null;
  if (!moveId || !byId.has(moveId)) {
    const sorted = [...rows].sort(
      (a, b) => Number(a.queue_seq) - Number(b.queue_seq) || Number(a.docno) - Number(b.docno)
    );
    moveId = ids.find((id, i) => Number(sorted[i]?.docno) !== id) || ids[0];
  }

  if (st(byId.get(moveId)) === PROCESS_STATUS.RUNNING) {
    const err = new Error(BOARD_REORDER_MSG.running);
    err.statusCode = 409;
    throw err;
  }

  // Running must stay at the top of ordered_docnos (never below another open card).
  const runningIds = ids.filter((id) => st(byId.get(id)) === PROCESS_STATUS.RUNNING);
  if (runningIds.length) {
    const prefix = ids.slice(0, runningIds.length);
    if (runningIds.some((id, i) => prefix[i] !== id)) {
      const err = new Error(BOARD_REORDER_MSG.runningMustTop);
      err.statusCode = 409;
      throw err;
    }
  }

  const idx = ids.indexOf(moveId);
  if (idx < 0) {
    const err = new Error("moved_docno not in ordered_docnos.");
    err.statusCode = 400;
    throw err;
  }

  const above = idx > 0 ? byId.get(ids[idx - 1])?.queue_seq : null;
  const below = idx < ids.length - 1 ? byId.get(ids[idx + 1])?.queue_seq : null;
  const newSeq = pickQueueSeq(above, below);

  // Normal drag: one UPDATE.
  if (newSeq != null && Number(newSeq) > 0) {
    const [row] = await runQuery(
      `UPDATE ${T.PLAN}
       SET seq = $2::numeric, usere = $3, datee = $4
       WHERE docno = $1 AND maccode = $5
       RETURNING docno, pjobcardno, maccode, status, seq AS queue_seq, setupmin AS setup_min, runmin AS run_min`,
      [moveId, newSeq, user, now, mac]
    );
    return row ? [row] : [];
  }

  // Fallback: clean 1,2,3… for this open ordered list.
  const updated = [];
  for (let i = 0; i < ids.length; i += 1) {
    const [row] = await runQuery(
      `UPDATE ${T.PLAN}
       SET seq = $2::numeric, usere = $3, datee = $4
       WHERE docno = $1 AND maccode = $5
       RETURNING docno, pjobcardno, maccode, status, seq AS queue_seq, setupmin AS setup_min, runmin AS run_min`,
      [ids[i], i + 1, user, now, mac]
    );
    if (row) updated.push(row);
  }
  return updated;
}

/**
 * Called when any JC on a machine becomes Complete.
 *
 *   Complete rows on that machine → queue_seq = 0
 *   Remaining open rows           → 1, 2, 3… (Running first, then current order)
 *
 * Why: after Complete, fractions like 0.5 / 2.5 are no longer needed —
 * reset so the next drag starts from a clean integer queue.
 */
export async function renumberOpenQueueOnMachine(maccode, by = "System", client = null) {
  const mac = Number(maccode);
  if (!(mac > 0)) return [];

  const user = userName(by);
  const now = new Date();
  const updated = [];

  // Step 1: every Complete on this machine → 0
  const doneRows = await runQuery(
    `UPDATE ${T.PLAN}
     SET seq = 0, usere = $2, datee = $3
     WHERE maccode = $1 AND LOWER(COALESCE(status, '')) = $4
       AND COALESCE(seq, -1) <> 0
     RETURNING docno, seq AS queue_seq, status`,
    [mac, user, now, PROCESS_STATUS.COMPLETE],
    client
  );
  if (doneRows?.length) updated.push(...doneRows);

  // Step 2: open rows → 1, 2, 3… (Running pinned top)
  const rows = await runQuery(
    `SELECT docno
     FROM ${T.PLAN}
     WHERE maccode = $1 AND LOWER(COALESCE(status, '')) <> $2
     ORDER BY
       CASE LOWER(COALESCE(status, '')) WHEN 'running' THEN 0 ELSE 1 END,
       seq ASC NULLS LAST,
       docno ASC`,
    [mac, PROCESS_STATUS.COMPLETE],
    client
  );

  for (let i = 0; i < rows.length; i += 1) {
    const [row] = await runQuery(
      `UPDATE ${T.PLAN}
       SET seq = $2::numeric, usere = $3, datee = $4
       WHERE docno = $1 AND maccode = $5
       RETURNING docno, seq AS queue_seq, status`,
      [rows[i].docno, i + 1, user, now, mac],
      client
    );
    if (row) updated.push(row);
  }
  return updated;
}

/** Promote any pending → planning (board never shows Pending as a startable state). */
export async function ensureStage1Planning(pjobcardno, by = "System", client = null) {
  const pjc = String(pjobcardno || "").trim();
  if (!pjc) return;

  await runQuery(
    `UPDATE ${T.PLAN}
     SET status = $2, usere = $3, datee = $4
     WHERE pjobcardno = $1 AND LOWER(COALESCE(status, '')) = $5`,
    [pjc, PROCESS_STATUS.PLANNING, userName(by), new Date(), PROCESS_STATUS.PENDING],
    client
  );
}

/**
 * Unlock next stage only (pending → planning). Does NOT auto-Complete later stages.
 * Trigger: any line of stage N is Running / Hold / Complete.
 * Dates / queue_seq unchanged — dates stay live on read.
 */
async function unlockNextStage(pjobcardno, doneStage, by, client = null) {
  const pjc = String(pjobcardno || "").trim();
  const stage = Number(doneStage);
  if (!pjc || !Number.isFinite(stage)) return;

  const sameStage = await runQuery(
    `SELECT status FROM ${T.PLAN} WHERE pjobcardno = $1 AND stageno = $2`,
    [pjc, stage],
    client
  );
  if (!sameStage?.length) return;
  const unlocked = sameStage.some((r) => {
    const s = String(r.status || "").toLowerCase();
    return s === PROCESS_STATUS.RUNNING || s === PROCESS_STATUS.HOLD || s === PROCESS_STATUS.COMPLETE;
  });
  if (!unlocked) return;

  const [next] = await runQuery(
    `SELECT MIN(stageno)::int AS stage_no FROM ${T.PLAN}
     WHERE pjobcardno = $1 AND stageno > $2`,
    [pjc, stage],
    client
  );
  const nextStage = Number(next?.stage_no);
  if (!Number.isFinite(nextStage)) return;

  await runQuery(
    `UPDATE ${T.PLAN}
     SET status = $3, usere = $5, datee = $6
     WHERE pjobcardno = $1 AND stageno = $2 AND LOWER(COALESCE(status, '')) = $4`,
    [pjc, nextStage, PROCESS_STATUS.PLANNING, PROCESS_STATUS.PENDING, userName(by), new Date()],
    client
  );
}

/**
 * Upsert prod_plan from Maintain Job Card process_plan.
 * New lines get queue_seq = append on machine. Does not write sys_* (live on read).
 */
export async function syncPlanFromJobCard(card, client = null, planStages = null) {
  const pjc = String(card?.pjobcardno || "").trim();
  if (!pjc) return;

  let plan;
  if (planStages != null) {
    plan = stripPlanStatuses(planStages);
  } else {
    const maps = await loadProcessPlanMapsByJobCards([pjc], client);
    plan = stripPlanStatuses(maps.get(pjc) || []);
  }

  if (!plan.length) {
    await runQuery(`DELETE FROM ${T.PLAN} WHERE pjobcardno = $1`, [pjc], client);
    return;
  }

  const stage1 = getFirstStageNo(plan);
  const rmQty = await rmQtyKgForCard(card);
  const stages = parseProcessPlan(plan);
  // Later stages often omit rm_items — reuse first wire on JC.
  const jcRmDcode = stages.map((s) => rmCols(s.rm_items, null).itemdcode).find(Boolean) || null;

  const existing = await runQuery(
    `SELECT docno, proccode, maccode, stageno FROM ${T.PLAN} WHERE pjobcardno = $1`,
    [pjc],
    client
  );
  // A process may repeat in another stage, so a plan line = stage + process + machine.
  // Existing rows are matched in two passes so status / act_* survive like before:
  //   1) exact stage + process + machine, 2) same process + machine (stage renumbered).
  // Each row is used once; rows not matched are deleted first, so no unique-index clash.
  const procMacKey = (proccode, maccode) => `${Number(proccode)}:${Number(maccode) || 0}`;
  const lineKey = (stageNo, proccode, maccode) => `${Number(stageNo) || 0}:${procMacKey(proccode, maccode)}`;
  const qty = Number(card.planqty ?? card.qty) || 0;
  const allMacs = [
    ...new Set(
      stages.flatMap((s) => (s.machines || []).map((m) => Number(m.machine_id)).filter((n) => n > 0))
    ),
  ];
  const rateMap = allMacs.length ? await ratesByMac(allMacs) : new Map();

  const lines = [];
  for (const stage of stages) {
    const proccode = Number(stage.process_id);
    const stageNo = Number.isFinite(Number(stage.stage_no)) ? Number(stage.stage_no) : stage1;
    const { itemdcode: stageRm, qty: rmLineQty } = rmCols(stage.rm_items, rmQty);
    const rmItemdcode = stageRm || jcRmDcode;
    /** Unique index prod_plan_stage_uq = (pjobcardno, stageno, proccode, maccode) — one row per machine in a stage. */
    const rawMacs = (stage.machines || []).length
      ? stage.machines.map((m) => Number(m.machine_id) || null)
      : [null];
    const seenMac = new Set();
    for (const maccode of rawMacs) {
      if (seenMac.has(maccode || 0)) continue;
      seenMac.add(maccode || 0);
      lines.push({ stageNo, proccode, maccode, rmItemdcode, rmLineQty, old: null });
    }
  }

  const claimed = new Set();
  const claim = (line, match) => {
    const row = existing.find((r) => !claimed.has(r.docno) && match(r));
    if (row) {
      claimed.add(row.docno);
      line.old = row;
    }
  };
  for (const line of lines) claim(line, (r) => lineKey(r.stageno, r.proccode, r.maccode) === lineKey(line.stageNo, line.proccode, line.maccode));
  for (const line of lines) {
    if (!line.old) claim(line, (r) => procMacKey(r.proccode, r.maccode) === procMacKey(line.proccode, line.maccode));
  }

  for (const row of existing) {
    if (!claimed.has(row.docno)) {
      await runQuery(`DELETE FROM ${T.PLAN} WHERE docno = $1`, [row.docno], client);
    }
  }

  for (const line of lines) {
    const { stageNo, proccode, maccode, rmItemdcode, rmLineQty, old } = line;
    const mins =
      maccode > 0
        ? calcMachineSetupRunMins(rateMap.get(Number(maccode)), qty)
        : { setup_min: null, run_min: null };

    if (old) {
      // Keep status / act_* / usere·datee — refresh structure (stage), RM, machine mins only.
      await runQuery(
        `UPDATE ${T.PLAN}
         SET stageno = $2, rmitemdcode = $3, rmqty = $4,
             setupmin = $5, runmin = $6
         WHERE docno = $1`,
        [old.docno, stageNo, rmItemdcode, rmLineQty, mins.setup_min, mins.run_min],
        client
      );
    } else {
      const seq = await nextQueueSeq(runQuery, T.PLAN, maccode, client);
      await runQuery(
        `INSERT INTO ${T.PLAN}
           (pjobcardno, proccode, maccode, stageno, status, rmitemdcode, rmqty,
            seq, setupmin, runmin)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [pjc, proccode, maccode, stageNo, PROCESS_STATUS.PLANNING, rmItemdcode, rmLineQty, seq, mins.setup_min, mins.run_min],
        client
      );
    }
  }

  await ensurePlanQueueSeq(pjc, client);
}

/**
 * Super Admin Maintain JC Status — writes plan status directly (skips PE qty gate).
 * Still enforces previous-stage Complete before Stage N → Complete (same Rule 4A as Board).
 * Caller must enforce SA for non-pending statuses (assertSuperAdminStatusOverrides).
 */
export async function applyPlanStatusOverrides(pjobcardno, statusMap, client = null, by = "System") {
  const pjc = String(pjobcardno || "").trim();
  if (!pjc || !(statusMap instanceof Map) || !statusMap.size) return;

  const rows = await runQuery(
    `SELECT docno, proccode, maccode, stageno AS stage_no, status FROM ${T.PLAN} WHERE pjobcardno = $1`,
    [pjc],
    client
  );
  const now = new Date();
  const user = userName(by);

  // Effective statuses after this override batch (Stage1+2 → Complete in one save; also blocks demoting Stage1 while Stage2 stays Complete).
  const effective = new Map((rows || []).map((r) => [Number(r.docno), String(r.status || "").toLowerCase()]));
  for (const row of rows || []) {
    const picked = statusForPlanRow(statusMap, row);
    if (picked === undefined) continue;
    const nextStatus = String(picked || "").toLowerCase();
    if (!PROCESS_STATUS_VALUES.includes(nextStatus)) continue;
    effective.set(Number(row.docno), nextStatus);
  }
  const orderGate = assertStageCompleteOrder(
    (rows || []).map((r) => ({
      stage_no: Number(r.stage_no),
      status: effective.get(Number(r.docno)) || r.status,
    }))
  );
  if (!orderGate.ok) {
    const err = new Error(orderGate.reason || "Stage Complete order invalid.");
    err.statusCode = 400;
    throw err;
  }

  for (const row of rows || []) {
    const picked = statusForPlanRow(statusMap, row);
    if (picked === undefined) continue;

    const nextStatus = String(picked || "").toLowerCase();
    if (!PROCESS_STATUS_VALUES.includes(nextStatus)) continue;
    if (nextStatus === String(row.status || "").toLowerCase()) continue;

    // Cast $2 as text everywhere — status is VARCHAR; bare $2 = 'running' deduces text vs varchar (42P08).
    // Separate $3/$5 for actstart/actend (timestamptz) vs datee.
    await runQuery(
      `UPDATE ${T.PLAN}
       SET status = $2::text,
           actstart = CASE WHEN $2::text = 'running' AND actstart IS NULL THEN $3::timestamptz ELSE actstart END,
           actend   = CASE WHEN $2::text = 'complete' AND actend IS NULL THEN $3::timestamptz ELSE actend END,
           usere = $4,
           datee = $5
       WHERE docno = $1`,
      [row.docno, nextStatus, now, user, now],
      client
    );
  }
}

/** Roll plan line statuses → prod_jc.status + status_code. */
export async function syncJobCardStatusFromPlans(pjobcardno, client = null, by = "System") {
  const pjc = String(pjobcardno || "").trim();
  if (!pjc) return null;

  const [card] = await runQuery(
    `SELECT docno, status, status_code FROM ${T.JC} WHERE pjobcardno = $1 AND is_deleted = false`,
    [pjc],
    client
  );
  if (!card?.docno) return null;

  const rows = await runQuery(`SELECT status FROM ${T.PLAN} WHERE pjobcardno = $1`, [pjc], client);
  const rolled = rollupJcStatusFromPlanStatuses((rows || []).map((r) => r.status));
  if (
    String(card.status || "") === rolled.status &&
    Number(card.status_code) === Number(rolled.status_code)
  ) {
    return rolled;
  }

  await updateJobCard(
    card.docno,
    {
      status: rolled.status,
      status_code: rolled.status_code,
      updated_by: userName(by),
      updated_at: new Date(),
    },
    client
  );
  return rolled;
}

/** Hold on JC → every plan line hold, then rollup main JC. */
export async function holdAllPlanLines(pjobcardno, client = null, by = "System") {
  const pjc = String(pjobcardno || "").trim();
  if (!pjc) return;
  const user = userName(by);
  await runQuery(
    `UPDATE ${T.PLAN}
     SET status = $2::text, usere = $3, datee = $4
     WHERE pjobcardno = $1 AND LOWER(COALESCE(status, '')) <> $2`,
    [pjc, PROCESS_STATUS.HOLD, user, new Date()],
    client
  );
  await syncJobCardStatusFromPlans(pjc, client, user);
}

/**
 * Called from JC create + update.
 * 1) sync plan rows
 * 2) apply any SA status picks (often all "pending" from UI)
 * 3) any pending → planning (no Pending on board)
 * 4) roll main JC status from plan lines
 */
export async function saveJobCardPlan(card, { client = null, planStages = null, statusOverrides = null, by = "System" } = {}) {
  const pjc = String(card?.pjobcardno || "").trim();
  if (!pjc) return;

  const user = userName(by);
  await syncPlanFromJobCard(card, client, planStages);
  await applyPlanStatusOverrides(pjc, statusOverrides, client, user);
  await ensureStage1Planning(pjc, user, client);
  await syncJobCardStatusFromPlans(pjc, client, user);
}

export async function findPlanLine(docno) {
  const id = Number(docno);
  if (!id) return null;
  const [row] = await runQuery(`${LIST_SQL} WHERE p.docno = $1`, [id]);
  if (!row) return null;
  const [withPlan] = await attachProcessPlan([row]);
  return withPlan;
}

/**
 * Board / table: patch status, machine, or manpower dates (mp_*).
 *
 * Stage gates (same as FE board.js):
 *   Start (→ running): previous stage Running | Hold | Complete.
 *   Complete: every previous-stage line must be Complete (Hold blocks).
 *   Completing does NOT auto-complete later stages — only unlockNextStage → planning.
 *
 * Machine change → new append queue_seq on target machine.
 * sys_* never written here.
 */
export async function updatePlanLine(docno, patch = {}) {
  const line = await findPlanLine(docno);
  if (!line) return null;

  const oldStatus = String(line.status || PROCESS_STATUS.PENDING).toLowerCase();
  let status = oldStatus;

  if (patch.status !== undefined) {
    const next = String(patch.status || "").toLowerCase().trim();
    if (!PROCESS_STATUS_VALUES.includes(next)) {
      const err = new Error("Invalid status.");
      err.statusCode = 400;
      throw err;
    }
    // Start gate — parallel OK once previous is Running/Hold/Complete.
    if (next === PROCESS_STATUS.RUNNING) {
      if (oldStatus !== PROCESS_STATUS.PLANNING && oldStatus !== PROCESS_STATUS.HOLD) {
        const err = new Error("Start only when status is Planning (or Hold to resume).");
        err.statusCode = 400;
        throw err;
      }
      const stageNo = Number(line.stage_no);
      if (Number.isFinite(stageNo) && stageNo > 1) {
        const prevRows = await runQuery(
          `SELECT stageno AS stage_no, status
           FROM ${T.PLAN}
           WHERE pjobcardno = $1 AND stageno = $2
           ORDER BY docno LIMIT 1`,
          [String(line.pjobcardno), stageNo - 1]
        );
        const gate = canStart(
          { stage_no: stageNo, status: oldStatus },
          prevRows?.[0] || { stage_no: stageNo - 1, status: PROCESS_STATUS.PENDING }
        );
        if (!gate.ok) {
          const err = new Error(gate.reason || "Cannot start — previous stage not ready.");
          err.statusCode = 400;
          throw err;
        }
      }
    }
    // Complete / demote: full JC stage order (incl. SA). skipCompleteGates = PE qty only.
    if (next !== oldStatus) {
      const allRows = await runQuery(
        `SELECT docno, stageno AS stage_no, status FROM ${T.PLAN} WHERE pjobcardno = $1`,
        [String(line.pjobcardno)]
      );
      const projected = (allRows || []).map((r) => ({
        stage_no: Number(r.stage_no),
        status: Number(r.docno) === Number(docno) ? next : String(r.status || "").toLowerCase(),
      }));
      const orderGate = assertStageCompleteOrder(projected);
      if (!orderGate.ok) {
        const err = new Error(orderGate.reason || "Stage Complete order invalid.");
        err.statusCode = 400;
        throw err;
      }
      if (next === PROCESS_STATUS.COMPLETE && !patch.skipCompleteGates) {
        await assertCompleteQtyWithinTolerance(line);
      }
    }
    status = next;
  }

  let maccode = line.maccode;
  let queueSeq =
    line.queue_seq == null || line.queue_seq === "" ? null : Number(line.queue_seq);
  if (!Number.isFinite(queueSeq)) queueSeq = null;
  if (patch.maccode !== undefined) {
    if (patch.maccode === null || patch.maccode === "") maccode = null;
    else if (Number(patch.maccode) > 0) maccode = Number(patch.maccode);
    // Moving machine → land at end of that machine's queue.
    if (Number(maccode) !== Number(line.maccode)) {
      // prod_plan_stage_uq: same JC + stage + process cannot sit twice on one machine (null→0).
      const clash = await runQuery(
        `SELECT docno FROM ${T.PLAN}
         WHERE pjobcardno = $1 AND proccode = $2
           AND COALESCE(maccode, 0) = COALESCE($3::int, 0)
           AND COALESCE(stageno, 0) = COALESCE($5::int, 0)
           AND docno <> $4
         LIMIT 1`,
        [String(line.pjobcardno), Number(line.proccode), maccode, Number(line.docno), Number(line.stage_no) || null]
      );
      if (clash?.length) {
        const err = new Error(
          "Already on this machine for the same process. Choose another machine."
        );
        err.statusCode = 409;
        throw err;
      }
      queueSeq = await nextQueueSeq(runQuery, T.PLAN, maccode);
    }
  }

  const now = new Date();
  const user = userName(patch.updated_by || patch.by);
  const setActStart = status === PROCESS_STATUS.RUNNING && !line.act_start ? now : null;
  const setActEnd = status === PROCESS_STATUS.COMPLETE && !line.act_end ? now : null;

  /** Machine final → store setup_min / run_min from cavity · cycle · setup.
   *  Extend hours go through prod_plan_log approve flow — not here. */
  let setupMin = line.setup_min != null ? Number(line.setup_min) : null;
  let runMin = line.run_min != null ? Number(line.run_min) : null;
  const macChanged = Number(maccode) !== Number(line.maccode);

  if (maccode > 0 && (macChanged || setupMin == null || runMin == null)) {
    const rates = await ratesByMac([Number(maccode)]);
    const mins = calcMachineSetupRunMins(rates.get(Number(maccode)), Number(line.qty) || 0);
    setupMin = mins.setup_min;
    runMin = mins.run_min;
  }
  if (!(maccode > 0)) {
    setupMin = null;
    runMin = null;
  }

  const [updated] = await runQuery(
    `UPDATE ${T.PLAN}
     SET status = $2,
         maccode = $3,
         seq = COALESCE($4, seq),
         actstart = COALESCE($5, actstart),
         actend = COALESCE($6, actend),
         setupmin = $7,
         runmin = $8,
         usere = $9,
         datee = $10
     WHERE docno = $1
     RETURNING ${planCols()}`,
    [Number(docno), status, maccode, queueSeq, setActStart, setActEnd, setupMin, runMin, user, now]
  );

  if (
    updated &&
    (status === PROCESS_STATUS.RUNNING ||
      status === PROCESS_STATUS.HOLD ||
      status === PROCESS_STATUS.COMPLETE) &&
    oldStatus !== status
  ) {
    await unlockNextStage(updated.pjobcardno, updated.stage_no, user);
  }

  // Same machine: Complete → 0, remaining open → 1,2,3…
  if (updated && status === PROCESS_STATUS.COMPLETE && oldStatus !== PROCESS_STATUS.COMPLETE && Number(updated.maccode) > 0) {
    await renumberOpenQueueOnMachine(updated.maccode, user);
  }

  if (updated?.pjobcardno) {
    await syncJobCardStatusFromPlans(updated.pjobcardno, null, user);
  }

  return updated || null;
}

/** Hard delete one plan line. */
export async function deletePlanLine(docno, by = "System") {
  const line = await findPlanLine(docno);
  if (!line) return null;

  const status = String(line.status || "").toLowerCase();
  if (status === PROCESS_STATUS.RUNNING) {
    const err = new Error("Cannot delete — status is Running. Hold or complete on Job Card Board first.");
    err.statusCode = 400;
    throw err;
  }

  const deletedStage = Number(line.stage_no);
  const siblings = await runQuery(
    `SELECT stageno AS stage_no FROM ${T.PLAN} WHERE pjobcardno = $1 AND docno <> $2`,
    [String(line.pjobcardno), Number(docno)]
  );
  const earlier = (siblings || [])
    .map((s) => Number(s.stage_no))
    .filter((n) => Number.isFinite(n) && n < deletedStage);
  const prevStage = earlier.length ? Math.max(...earlier) : null;

  await runQuery(`DELETE FROM ${T.PLAN} WHERE docno = $1`, [Number(docno)]);

  // If we deleted a complete stage line, reopen previous stage as planning.
  if (status === PROCESS_STATUS.COMPLETE && prevStage != null) {
    await runQuery(
      `UPDATE ${T.PLAN}
       SET status = $2, actend = NULL, usere = $4, datee = $5
       WHERE pjobcardno = $1 AND stageno = $3`,
      [String(line.pjobcardno), PROCESS_STATUS.PLANNING, prevStage, userName(by), new Date()]
    );
  }

  await syncJobCardStatusFromPlans(line.pjobcardno, null, by);

  return { ...line, reopened_stage: prevStage };
}

/** Backfill setup_min / run_min for legacy rows (machine already set). */
export async function persistSetupRunMins(patches = []) {
  for (const p of patches || []) {
    const docno = Number(p?.docno);
    if (!(docno > 0)) continue;
    const setup = p.setup_min == null ? null : Number(p.setup_min);
    const run = p.run_min == null ? null : Number(p.run_min);
    if (setup == null && run == null) continue;
    await runQuery(
      `UPDATE ${T.PLAN}
       SET setupmin = $2, runmin = $3
       WHERE docno = $1 AND (setupmin IS NULL OR runmin IS NULL)`,
      [docno, setup, run]
    );
  }
}
