/**
 * Production Entry service — business logic (controller is HTTP-only).
 */
import fetch from "node-fetch";
import config from "../../../../../config/app/config.js";
import dbQuery, { withTransaction } from "../../../../../config/db/db.js";
import { ENGINEERING_TABLES as E, PRODUCTION_TABLES as T } from "../../../../../config/db/dbTables.js";
import { findPrimeIdsByItems, loadStages, PROCESS_TYPE, resolveFinishPlanItemDcode, resolvePrimeItemDcode } from "../../../../engineering/modules/item-process/models/itemProcess.model.js";
import { listLinkedSetupBins } from "../../bin-manage/models/binRegister.model.js";
import { scanBin } from "../../bin-manage/models/binTrayLive.model.js";
import { applyProdEntryLiveBins, assertTrayEligibleForPe, listEntryBinLines, listEntryBinOptions, loadTrayForPePick, reverseProdEntryLiveBins, syncProdEntryLiveBins, verifyTrayLiveBalance } from "../../bin-manage/models/entryBinLive.model.js";
import { assertEntryCoilsAllowed, clearPeConsumeFlags, consumePeCoilsViaIpr, listEntryCoilOptions, scanEntryCoil } from "./entryCoil.service.js";
import { hasPeCompletedJcPermission } from "../../../lib/utils/productionSpecialPermissions.js";
import { getProductionEnableDropdownSelect, getProductionPeLockI4Qty } from "../../../../core/configuration/models/appConfig.model.js";
import { approveEntry, createEntry, deleteEntry, getEntry, isDocdtWithinDays, listEntries, parseCoilLines, updateEntry } from "../models/entry.model.js";
import { buildEntryActivityDetail, entryToActivitySnap, ENTRY_ACTIVITY_TYPES } from "../models/entryActivityDetail.js";

export { verifyTrayLiveBalance };

/** App-wide input methods (dropdown flag from ims_app_config). */
export async function inputSettings() {
  return {
    data: {
      enable_dropdown_select: await getProductionEnableDropdownSelect(),
    },
  };
}

function httpErr(status, message) {
  return Object.assign(new Error(message), { status });
}

function daysDenied(kind, days) {
  const msg =
    kind === "view"
      ? `View period exceeded. Entries from the last ${days} day(s) only.`
      : kind === "add"
        ? `Date outside allowed range. Entries may be added for the last ${days} day(s) only.`
        : `Edit period exceeded. Entries from the last ${days} day(s) only.`;
  return httpErr(403, msg);
}

/** @param {object|null} permission — null skips day limits (super admin) */
function assertDocdt(permission, docdt, kind) {
  const days =
    kind === "edit"
      ? Number(permission?.can_edit_days) || 0
      : Number(permission?.can_view_days) || 0;
  if (days > 0 && !isDocdtWithinDays(docdt, days)) throw daysDenied(kind, days);
}

function jcOf(row = {}) {
  return String(row.pjobcardno || row.jc || "").trim() || null;
}

/**
 * Entry route = JC plan picks (by stageno) → Prime Connecting → Finish stages/End.
 * Each step has a stage_no: plan steps keep the JC stageno; later steps continue the numbering.
 * A process may repeat in another stage, so a step = stage + process (machines of one stage = one step).
 * Last step → at_end (UI shows "End", no next_proc).
 */
async function buildEntryProcessRoute(planRows = [], itemdcode = null) {
  const route = [];
  const seen = new Set();
  const planProcs = new Set();
  let lastStage = 0;
  const push = (proccode, procname, kind, stageNo = null) => {
    const id = Number(proccode);
    if (!(id > 0)) return;
    if (kind === "plan") {
      // Old plan rows without a stage: one step per process (as before).
      if (!(Number(stageNo) > 0) && planProcs.has(id)) return;
      planProcs.add(id);
    } else if (planProcs.has(id)) {
      return; // Connecting / finish / end never repeat a JC plan process (same as before).
    }
    const stage = Number(stageNo) > 0 ? Number(stageNo) : lastStage + 1;
    const key = `${stage}:${id}`;
    if (seen.has(key)) return;
    seen.add(key);
    lastStage = Math.max(lastStage, stage);
    route.push({ proccode: id, procname: procname || null, kind, stage_no: stage });
  };

  const byStage = [...(planRows || [])].sort(
    (a, b) => (Number(a.stage_no) || 0) - (Number(b.stage_no) || 0) || (Number(a.proccode) || 0) - (Number(b.proccode) || 0)
  );
  for (const r of byStage) push(r.proccode, null, "plan", r.stage_no);

  const dcode = Number(itemdcode);
  if (dcode > 0) {
    try {
      const primeDcode = await resolvePrimeItemDcode(dcode);
      const [primeIdByItem, fgIdResolved] = await Promise.all([
        findPrimeIdsByItems([primeDcode], { approvedOnly: false }),
        resolveFinishPlanItemDcode(dcode),
      ]);
      const primeId = primeIdByItem.get(Number(primeDcode)) || null;
      const fgId = Number(fgIdResolved) || null;
      const [primeMap, fgMap] = await Promise.all([
        primeId ? loadStages([primeId], PROCESS_TYPE.PRIME) : Promise.resolve(new Map()),
        fgId ? loadStages([fgId], PROCESS_TYPE.FG) : Promise.resolve(new Map()),
      ]);

      const prime = primeId ? primeMap.get(Number(primeId)) : null;
      if (Number(prime?.connecting_process_id) > 0) {
        push(prime.connecting_process_id, prime.connecting_process_name, "connecting");
      }

      const fg = fgId ? fgMap.get(Number(fgId)) : null;
      if (fg) {
        for (const st of fg.stages || []) {
          for (const p of st.processes || []) {
            push(p.process_id, p.process_name, "finish");
          }
        }
        if (Number(fg.connecting_process_id) > 0) {
          push(fg.connecting_process_id, fg.connecting_process_name, "end");
        }
      }
    } catch {
      /* plan-only route */
    }
  }

  const missing = route.filter((r) => !r.procname).map((r) => r.proccode);
  if (missing.length) {
    const names = await dbQuery(
      `SELECT proccode, procname FROM ${E.PROCESS_MASTER} WHERE proccode = ANY($1::int[])`,
      [missing]
    );
    const byId = new Map((names || []).map((r) => [Number(r.proccode), String(r.procname || "").trim() || null]));
    for (const r of route) {
      if (!r.procname) r.procname = byId.get(r.proccode) || null;
    }
  }
  return route;
}

/** Route step of the run process: its stage when known (process may repeat), else the first one. */
function routeIndexOf(route = [], runProc = null, runStage = null) {
  const run = Number(runProc);
  if (!(run > 0)) return -1;
  const stage = Number(runStage);
  if (stage > 0) {
    const exact = route.findIndex((r) => Number(r.proccode) === run && Number(r.stage_no) === stage);
    if (exact >= 0) return exact;
  }
  return route.findIndex((r) => Number(r.proccode) === run);
}

function resolveNextOnRoute(route = [], runProc = null, runStage = null) {
  const empty = { run_stage: null, next_proc: null, next_stage: null, next_name: null, at_end: false };
  if (!route.length) return empty;
  const idx = routeIndexOf(route, runProc, runStage);
  if (idx < 0) return empty;
  const run_stage = Number(route[idx].stage_no) || null;
  if (idx >= route.length - 1) return { ...empty, run_stage, at_end: true };
  const next = route[idx + 1];
  return {
    run_stage,
    next_proc: Number(next.proccode) || null,
    next_stage: Number(next.stage_no) || null,
    next_name: next.procname || null,
    at_end: false,
  };
}

/**
 * Bin stage check — only when the run process repeats in this JC's plan; else none (process only, as before).
 * prev_stage = route step before run_stage (input bins come from there): plan stages from prod_plan;
 * connecting / finish steps continue +1 after the last plan stage.
 */
async function binStageCheck(jc, runProc, runStage) {
  const none = { run_stage: null, prev_stage: null };
  const pjc = String(jc || "").trim();
  const proc = Number(runProc);
  const stage = Number(runStage);
  if (!pjc || !(proc > 0) || !(stage > 0)) return none;
  const [row] = await dbQuery(
    `SELECT COUNT(DISTINCT stageno) FILTER (WHERE proccode = $3) AS uses,
            MAX(stageno) FILTER (WHERE stageno < $2) AS below,
            MAX(stageno) AS last
     FROM ${T.PLAN}
     WHERE pjobcardno = $1 AND stageno IS NOT NULL`,
    [pjc, stage, proc]
  );
  if (!(Number(row?.uses) > 1)) return none;
  const last = Number(row?.last) || 0;
  return { run_stage: stage, prev_stage: stage > last ? stage - 1 : Number(row?.below) || null };
}

/** Plan lines for JC autofill (running first) + Eng route for Next Process. */
export async function jcPlan(body = {}) {
  const jc = String(body.jc || body.pjobcardno || "").trim();
  if (!jc) throw httpErr(400, "Job card is required.");
  const data = await dbQuery(
    `SELECT proccode, maccode, stageno AS stage_no, status
     FROM ${T.PLAN}
     WHERE pjobcardno = $1
     ORDER BY
       CASE WHEN LOWER(TRIM(COALESCE(status, ''))) = 'running' THEN 0 ELSE 1 END,
       stageno NULLS LAST, proccode, maccode`,
    [jc]
  );
  const rows = data || [];

  let itemdcode = Number(body.itemdcode ?? body.item_dcode);
  if (!(itemdcode > 0)) {
    const [jcRow] = await dbQuery(
      `SELECT itemdcode FROM ${T.JC} WHERE pjobcardno = $1 AND COALESCE(is_deleted, false) = false LIMIT 1`,
      [jc]
    );
    itemdcode = Number(jcRow?.itemdcode) || null;
  }

  const route = await buildEntryProcessRoute(rows, itemdcode);

  let run = Number(body.run_proc ?? body.proccode);
  let runStage = Number(body.run_stage ?? body.rstage) || null;
  const mac = Number(body.maccode ?? body.machine);
  // No stage sent: the plan line of this machine / process (rows are running-first) gives the process and its stage.
  if (!(runStage > 0) && (mac > 0 || run > 0)) {
    const line = rows.find(
      (r) => (!(mac > 0) || Number(r.maccode) === mac) && (!(run > 0) || Number(r.proccode) === run)
    );
    if (!(run > 0)) run = Number(line?.proccode) || null;
    runStage = Number(line?.stage_no) || null;
  }

  const next = resolveNextOnRoute(route, run, runStage);
  return {
    data: rows,
    total: rows.length,
    itemdcode: itemdcode || null,
    route,
    run_proc: run > 0 ? run : null,
    ...next,
  };
}

/**
 * Last completed plan JC on machine (or latest overall).
 * SA / pe_completed_jc → green option on PE.
 */
async function lastCompletedJc(maccode = null) {
  const mac = Number(maccode);
  const vals = [];
  let i = 1;
  let where = `
    j.approved = true
    AND COALESCE(j.is_deleted, false) = false
    AND NULLIF(TRIM(p.pjobcardno), '') IS NOT NULL
    AND LOWER(TRIM(COALESCE(p.status, ''))) = 'complete'
  `;
  if (mac > 0) {
    vals.push(mac);
    where += ` AND p.maccode = $${i++}::int`;
  }
  const [row] = await dbQuery(
    `SELECT p.pjobcardno, p.maccode, j.itemdcode,
            COALESCE(p.actend, p.datee) AS completed_at
     FROM ${T.PLAN} p
     INNER JOIN ${T.JC} j ON j.pjobcardno = p.pjobcardno
     WHERE ${where}
     ORDER BY p.actend DESC NULLS LAST, p.datee DESC NULLS LAST, p.docno DESC
     LIMIT 1`,
    vals
  );
  if (!row?.pjobcardno) return null;
  const itemdcode = Number(row.itemdcode);
  return {
    pjobcardno: String(row.pjobcardno).trim(),
    maccode: Number(row.maccode) || null,
    itemdcode: Number.isFinite(itemdcode) && itemdcode > 0 ? itemdcode : null,
    status: "complete",
    is_last_completed: true,
    completed_at: row.completed_at || null,
  };
}

/**
 * PE JC list (phone + desktop same):
 *  · running only (optional machine scope)
 *  · pe_completed_jc / SA → also last completed (green)
 */
export async function runningJcs(body = {}, user = null) {
  const mac = Number(body.maccode ?? body.machine);
  const vals = [];
  let i = 1;
  let where = `
    j.approved = true
    AND COALESCE(j.is_deleted, false) = false
    AND NULLIF(TRIM(p.pjobcardno), '') IS NOT NULL
    AND LOWER(TRIM(COALESCE(p.status, ''))) = 'running'
  `;
  if (mac > 0) {
    vals.push(mac);
    where += ` AND p.maccode = $${i++}::int`;
  }

  const rows = await dbQuery(
    `SELECT DISTINCT p.pjobcardno
     FROM ${T.PLAN} p
     INNER JOIN ${T.JC} j ON j.pjobcardno = p.pjobcardno
     WHERE ${where}
     ORDER BY p.pjobcardno`,
    vals
  );
  const data = (rows || []).map((r) => ({
    pjobcardno: String(r.pjobcardno || "").trim(),
    status: "running",
    is_last_completed: false,
  }));

  if (hasPeCompletedJcPermission(user)) {
    const last = await lastCompletedJc(mac > 0 ? mac : null);
    if (last?.pjobcardno && !data.some((r) => r.pjobcardno === last.pjobcardno)) {
      data.push(last);
    }
  }

  return { data, total: data.length };
}

/** Running (+ last completed when permitted) job cards on a machine — same as runningJcs. */
export async function jcsByMachine(body = {}, user = null) {
  const mac = Number(body.maccode ?? body.machine);
  if (!(mac > 0)) throw httpErr(400, "Machine is required.");
  return runningJcs({ maccode: mac }, user);
}

/**
 * Create PE (phone + desktop same): running, or last completed when pe_completed_jc / SA.
 */
export async function assertEntryJcAllowed(body = {}, user = null) {
  const jc = jcOf(body);
  if (!jc) throw httpErr(400, "Job card is required.");
  const mac = Number(body.maccode ?? body.machine);

  const vals = [jc];
  let i = 2;
  let sql = `
    SELECT LOWER(TRIM(COALESCE(p.status, ''))) AS status
    FROM ${T.PLAN} p
    INNER JOIN ${T.JC} j ON j.pjobcardno = p.pjobcardno
    WHERE j.approved = true
      AND COALESCE(j.is_deleted, false) = false
      AND p.pjobcardno = $1
      AND LOWER(TRIM(COALESCE(p.status, ''))) = 'running'`;
  if (mac > 0) {
    vals.push(mac);
    sql += ` AND p.maccode = $${i++}::int`;
  }
  const lines = await dbQuery(sql, vals);
  if ((lines || []).length) {
    return { ok: true, mode: "running" };
  }

  if (!hasPeCompletedJcPermission(user)) {
    throw httpErr(400, "Only running job cards are allowed.");
  }
  const last = await lastCompletedJc(mac > 0 ? mac : null);
  if (!last?.pjobcardno || last.pjobcardno !== jc) {
    throw httpErr(400, "Only running or last completed JC allowed.");
  }
  return { ok: true, mode: "completed" };
}

export async function scanEntryBin(body = {}) {
  const code = body.code ?? body.end_bin ?? body.raw;
  const base = await scanBin(code);
  const enriched = (await loadTrayForPePick(base.id)) || base;
  const jc = body.jc ?? body.pjobcardno;
  const role = body.role || body.target || "output";
  const run_proc = Number(body.run_proc ?? body.rproc);
  const stages = await binStageCheck(jc, run_proc, body.run_stage ?? body.rstage);
  try {
    assertTrayEligibleForPe(enriched, {
      jc,
      role,
      run_proc: run_proc > 0 ? run_proc : null,
      ...stages,
    });
  } catch (err) {
    throw httpErr(err.statusCode || err.status || 409, err.message || "Bin does not match job card / process.");
  }
  return { data: enriched };
}

export async function linkedBins(body = {}) {
  const data = await listLinkedSetupBins({
    pjobcardno: body.jc ?? body.pjobcardno,
    machine: body.machine ?? body.maccode,
    stage: body.stage,
  });
  return { data };
}

export async function binOptions(body = {}) {
  const run = Number(body.run_proc ?? body.rproc);
  const jc = body.jc ?? body.pjobcardno;
  return listEntryBinOptions({
    pjobcardno: jc,
    machine: body.machine ?? body.maccode,
    role: body.role || body.target || "output",
    run_proc: run > 0 ? run : null,
    ...(await binStageCheck(jc, run, body.run_stage ?? body.rstage)),
    search: body.search,
    limit: body.limit,
  });
}

export async function coilOptions(body = {}, user = null) {
  return listEntryCoilOptions(body, user);
}

export async function scanCoil(body = {}, user = null) {
  return scanEntryCoil(body, user);
}

export async function entryBins(body = {}) {
  return { data: await listEntryBinLines(body.docno ?? body.id) };
}

export async function list(body = {}, permission = null) {
  const data = await listEntries({
    from_date: body.from_date || body.fromDate,
    to_date: body.to_date || body.toDate,
    permission,
  });
  return { data, total: data.length };
}

export async function get(body = {}, permission = null) {
  const data = await getEntry(body.docno ?? body.id);
  if (!data) throw httpErr(404, "Entry not found.");
  assertDocdt(permission, data.docdt, "view");
  return { data };
}

/**
 * Create entry + optional bin_flow → live tray + append-only prod_bin_transaction_log.
 */
export async function create(body = {}, ctx = {}) {
  const { actor = "user", permission = null, user = null } = ctx;
  assertDocdt(permission, body.docdt, "add");
  await assertEntryJcAllowed(body, user);
  const coils = await assertEntryCoilsAllowed(body, user);

  if (await getProductionPeLockI4Qty()) {
    const i4 = Number(body.i4qty);
    const prd = Number(body.prd_qty ?? body.pqty);
    if (i4 > 0 && Number.isFinite(prd) && prd !== i4) {
      throw httpErr(400, "Total Production locked to I4 qty.");
    }
  }

  const flow = body.bin_flow && typeof body.bin_flow === "object" ? body.bin_flow : null;

  try {
    const { coils: _bodyCoils, coildocnos: _bodyCoilCsv, ...bodyRest } = body;
    const { data, detail } = await withTransaction(async (client) => {
      const data = await createEntry(
        {
          ...bodyRest,
          coildocnos: coils.coildocnos ?? null,
        },
        actor,
        { client }
      );
      const entrydoc = data?.docno != null ? Number(data.docno) : null;
      if (flow) {
        await applyProdEntryLiveBins(flow, {
          docno: data?.docno,
          actor,
          client,
          writeLedger: true,
        });
      }
      const jc = jcOf(body) || jcOf(data);
      const createSnap = entryToActivitySnap({ ...body, pjobcardno: jc, ...data });
      const detail = buildEntryActivityDetail(ENTRY_ACTIVITY_TYPES.CREATE, createSnap, null, null, entrydoc);
      return { data, detail };
    });

    let ipr = null;
    if (coils?.lines?.some((l) => l.consume)) {
      try {
        ipr = await consumePeCoilsViaIpr(coils.lines, {
          actor,
          jc: jcOf(body) || jcOf(data),
          docno: data?.docno,
        });
      } catch (consumeErr) {
        try {
          await clearPeConsumeFlags(
            data?.docno,
            coils.lines.filter((l) => l.consume).map((l) => l.coil_no_uid)
          );
        } catch {
          /* entry stays; flag clear is best-effort */
        }
        throw httpErr(
          consumeErr.statusCode || consumeErr.status || 400,
          `Entry #${data?.docno} saved, but coil consume failed: ${consumeErr.message || "IPR error"}`
        );
      }
    }

    const autoApproved = Boolean(data?.usera || data?.approved_by);
    return {
      success: true,
      bin_ok: true,
      auto_approved: autoApproved,
      ipr_consume: ipr,
      message: autoApproved
        ? "Entry created and auto-approved (Industry 4.0 qty matches Total Production)."
        : "Entry created successfully." +
          (Number(data?.i4qty) > 0 && Number(data?.prd_qty ?? data?.pqty) !== Number(data?.i4qty)
            ? " Industry 4.0 qty differs — approve required."
            : ""),
      data,
      log_detail: detail,
    };
  } catch (err) {
    throw httpErr(err.statusCode || err.status || 400, err.message || "Unable to create entry.");
  }
}

/**
 * Update entry. Qty/bin change with bin_flow → resync live tray + bin ledger.
 */
export async function update(body = {}, ctx = {}) {
  const { actor = "user", permission = null, user = null } = ctx;
  const id = body.docno ?? body.id;
  const existing = await getEntry(id);
  if (!existing) throw httpErr(404, "Entry not found.");

  assertDocdt(permission, existing.docdt, "edit");
  if (body.docdt != null) assertDocdt(permission, body.docdt, "add");

  const coilTouched =
    body.coil_no_uid !== undefined ||
    body.coil !== undefined ||
    body.coil_no_uids !== undefined ||
    body.coildocnos !== undefined ||
    body.coil_uids !== undefined ||
    body.coils !== undefined;
  let coils = null;
  if (coilTouched) {
    coils = await assertEntryCoilsAllowed(
      { ...body, jc: body.jc ?? body.pjobcardno ?? existing.pjobcardno },
      user,
      { excludeDocno: id }
    );
  }

  const flow = body.bin_flow && typeof body.bin_flow === "object" ? body.bin_flow : null;
  const hasPrevBins =
    String(existing.inbin || "").trim() || String(existing.outbin || "").trim();
  const qtyChanging =
    (body.prd_qty != null && Number(body.prd_qty) !== Number(existing.prd_qty ?? existing.pqty)) ||
    (body.ok_qty != null && Number(body.ok_qty) !== Number(existing.ok_qty ?? existing.oqty)) ||
    (body.rej_qty != null && Number(body.rej_qty) !== Number(existing.rej_qty ?? existing.rqty)) ||
    (body.inbin != null && String(body.inbin) !== String(existing.inbin || "")) ||
    (body.outbin != null && String(body.outbin) !== String(existing.outbin || ""));

  if (hasPrevBins && qtyChanging && !flow) {
    throw httpErr(400, "Bin flow is required when changing quantity or bins on this entry.");
  }

  try {
    const { data, detail } = await withTransaction(async (client) => {
      const locked = await getEntry(id, { client, forUpdate: true });
      if (!locked) throw httpErr(404, "Entry not found.");

      if (flow) {
        await syncProdEntryLiveBins({
          prev: locked,
          flow,
          docno: id,
          actor,
          client,
          writeLedger: true,
        });
      }

      const { coils: _c, coildocnos: _cd, coil_no_uids: _cu, coil_no_uid: _cuid, coil: _coil, ...bodyRest } =
        body;
      const patch = { ...bodyRest, bin_flow: flow || undefined };
      if (coilTouched) patch.coildocnos = coils?.coildocnos ?? null;
      const data = await updateEntry(id, patch, actor, { client });
      if (!data) throw httpErr(404, "Entry not found.");

      const prevSnap = entryToActivitySnap(locked);
      const nextSnap = entryToActivitySnap({
        ...locked,
        ...body,
        pjobcardno: jcOf(body) || jcOf(locked),
        prd_qty: body.prd_qty ?? locked.prd_qty,
        ok_qty: body.ok_qty ?? locked.ok_qty,
        rej_qty: body.rej_qty ?? locked.rej_qty,
        lose_qty: body.lose_qty ?? locked.lose_qty,
        inbin: flow ? body.inbin ?? null : body.inbin != null && body.inbin !== "" ? body.inbin : locked.inbin,
        outbin: flow ? body.outbin ?? null : body.outbin != null && body.outbin !== "" ? body.outbin : locked.outbin,
        remark: body.remark !== undefined ? body.remark : locked.remark,
        docdt: body.docdt ?? locked.docdt,
        starttime: body.starttime ?? locked.starttime,
        endtime: body.endtime ?? locked.endtime,
      });
      const detail = buildEntryActivityDetail(ENTRY_ACTIVITY_TYPES.UPDATE, nextSnap, prevSnap, null, Number(id));
      return { data, detail, locked };
    });

    let ipr = null;
    if (coilTouched && coils?.lines?.length) {
      const prevConsumed = new Set(
        parseCoilLines(existing)
          .filter((l) => l.consume)
          .map((l) => l.coil_no_uid.toLowerCase())
      );
      const fresh = coils.lines.filter(
        (l) => l.consume && !prevConsumed.has(l.coil_no_uid.toLowerCase())
      );
      if (fresh.length) {
        try {
          ipr = await consumePeCoilsViaIpr(fresh, {
            actor,
            jc: jcOf(body) || jcOf(existing),
            docno: id,
          });
        } catch (consumeErr) {
          try {
            await clearPeConsumeFlags(
              id,
              fresh.map((l) => l.coil_no_uid)
            );
          } catch {
            /* entry stays; flag clear is best-effort */
          }
          throw httpErr(
            consumeErr.statusCode || consumeErr.status || 400,
            `Entry #${id} updated, but coil consume failed: ${consumeErr.message || "IPR error"}`
          );
        }
      }
    }

    return {
      success: true,
      bin_ok: true,
      ipr_consume: ipr,
      message: "Entry updated successfully.",
      data,
      log_detail: detail,
    };
  } catch (err) {
    throw httpErr(err.statusCode || err.status || 400, err.message || "Unable to update entry.");
  }
}

/**
 * Hard-delete: reverse live tray + append reverse bin ledger, then DELETE prod_entry.
 */
export async function remove(body = {}, ctx = {}) {
  const { actor = "user", permission = null } = ctx;
  const id = body.docno ?? body.id;
  const existing = await getEntry(id);
  if (!existing) throw httpErr(404, "Entry not found.");

  assertDocdt(permission, existing.docdt, "edit");

  try {
    const { data, detail } = await withTransaction(async (client) => {
      const locked = await getEntry(id, { client, forUpdate: true });
      if (!locked) throw httpErr(404, "Entry not found.");

      await reverseProdEntryLiveBins(locked, { actor, client, writeLedger: true });

      const delSnap = entryToActivitySnap(locked);
      const detail = buildEntryActivityDetail(ENTRY_ACTIVITY_TYPES.DELETE, delSnap, null, null, Number(id));

      const data = await deleteEntry(id, actor, { client });
      if (!data) throw httpErr(404, "Entry not found.");

      return { data, detail };
    });

    return { success: true, bin_ok: true, message: "Entry deleted successfully.", data, log_detail: detail };
  } catch (err) {
    throw httpErr(
      err.statusCode || err.status || 400,
      err.message || "Cannot delete: tray stock could not be reversed."
    );
  }
}

/** Approve entry (when I4 qty ≠ produce qty). */
export async function approve(body = {}, ctx = {}) {
  const { actor = "user", permission = null } = ctx;
  const id = body.docno ?? body.id;
  const existing = await getEntry(id);
  if (!existing) throw httpErr(404, "Entry not found.");
  assertDocdt(permission, existing.docdt, "edit");
  if (existing.usera || existing.approved_by) {
    return { success: true, message: "Entry already approved.", data: existing };
  }
  const data = await approveEntry(id, actor);
  return { success: true, message: "Entry approved.", data };
}

/** "YYYY-MM-DD HH:mm:ss" → "YYYY-MM-DDTHH:mm:ss+05:30" */
function toI4Iso(ts) {
  const s = String(ts || "").trim();
  if (!s) return "";
  if (/[+-]\d{2}:\d{2}$|[Zz]$/.test(s)) return s;
  const m = s.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::(\d{2}))?/);
  return m ? `${m[1]}T${m[2]}:${m[3] || "00"}+05:30` : s;
}

/** POST /data/40data → records = I4 qty. */
export async function industry40Qty(body = {}) {
  const mac = String(body.mac || body.name || "").trim();
  const sdate = toI4Iso(body.start || body.sdate);
  const edate = toI4Iso(body.end || body.edate);
  if (!mac) throw httpErr(400, "Machine (mac) required.");
  if (!sdate || !edate) throw httpErr(400, "Start and end time required.");

  const url = String(config.industry40Api?.url || "").trim();
  if (!url) throw httpErr(503, "I4 API URL not set (ERP_I4_API_URL).");

  const payload = { requestedData: "maccount", filter: { sdate, edate, mac } };
  // Log our payload before hitting internal I4 API (backend terminal).
  // console.log("[I4 API] payload", JSON.stringify(payload, null, 2));

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Number(config.industry40Api?.timeoutMs) || 60000);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const json = await res.json().catch(() => ({}));
    // console.log("[I4 API] response", res.status, JSON.stringify(json));
    if (!res.ok) throw httpErr(502, json?.message || `I4 API HTTP ${res.status}`);

    const n = Number(json?.records);
    const hasQty = Number.isFinite(n);
    return {
      data: {
        i4qty: hasQty ? Math.max(0, n) : null,
        from_api: hasQty,
        mac,
        start: sdate,
        end: edate,
      },
    };
  } catch (err) {
    // console.log("[I4 API] error", err?.message || err);
    if (err.status) throw err;
    throw httpErr(502, err?.message || "I4 API unreachable.");
  } finally {
    clearTimeout(timer);
  }
}
