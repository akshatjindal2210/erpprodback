/**
 * Maintain Job Card — one job card per PRIME ITEM (key = docno).
 * Pending Shortage → New → create (Pending) → Register → Approve (Authorized).
 */
import { withTransaction } from "../../../../../config/db/db.js";
import { IMS_TABLES } from "../../../../../config/db/dbTables.js";
import { auditUserName } from "../../../../core/lib/utils/auth/approval.js";
import { logActivity } from "../../../../core/lib/utils/activity/logActivity.js";
import { getImsMapsSafe, canonicalCode } from "../../../../ims/lib/utils/erp-api/lookup/imsLookup.js";
import { loadJobCardActivity } from "../services/jobCardActivity.service.js";
import { assignErpNumbersToJobCard, checkPrimeAndFinish, findJobCard, findJobCardByShortageIds, findPrimeProcess, hardDeleteJobCard, listShortageLog, updateJobCard } from "../models/jobCard.model.js";
import { holdAllPlanLines, jobCardHasPlan, saveJobCardPlan } from "../../plan/models/plan.model.js";
import { listPlanningTableRows } from "../../plan/services/plan.service.js";
import { calcJobCardProductionTime, estimateProductionForItem } from "../jobCardProductionTime.js";
import { machineLiveLoadByIds } from "../services/machineLiveLoad.service.js";
import { findPlans, PROCESS_TYPE, resolvePrimeItemDcode } from "../../../../engineering/modules/item-process/models/itemProcess.model.js";
import { attachOpenJobCardNo, attachRmRequiredAvailable, attachRmWireFromPrimeProcess, attachRmWireFromProduction, groupByPrimeItem, loadProductionShortages, primeStatusSql, shortageMonthRangeSql, shortageOnAuthorizedJobCardSql, shortageOnNumberedJobCardSql, slimJobCardPendingGroup } from "../../shortage/utils/primeItemShortage.js";
import { attachTooling, toolingOf } from "../../shortage/models/primeTooling.model.js";
import { formatPJobCardNo, statusCodeFromLabel } from "../jobCard.config.js";
import { ERP_ACC_CODE, JC_SERIES_CODE, nextJobcardno, resolveFyidForJobCard, syncJobCardErpAdd, syncJobCardErpDelete, syncJobCardErpUpdate } from "../jobCardErp.js";
import { statusMapFromPicks, stripPlanStatuses } from "../processPlanStatus.js";
import { assertApproveRequiresProcessPlan, assertMaintainJobcardToolingIfRequired, assertNoErpRunningJobCard, assertSuperAdminStatusOverrides, assertUsable, buildProcessPlan, buildUpdateResponseMessage, enrichJobCardDrawerRow, httpError, idList, isSuperAdminUser, loadRegisterList, loadRegisterPickerList, parseApprovedFilter, parseIdList, parseJobcardnoOverride, prepareJobCardUpdate, toCardRows, toDocno } from "./jobCard.controller.helpers.js";

const ENTITY = "production_job_card";
const MAX_IDS = 1000;
const ERP_SAVE_FAIL = "ERP sync failed. Job card was not saved.";

/** Save error → { status, message }. Duplicate (23505) becomes a plain message instead of the DB text. */
function jobCardSaveError(err, fallback) {
  if (err?.code === "23505") {
    const key = String(err.constraint || err.message || "");
    if (key.includes("prod_plan_stage_uq") || key.includes("prod_plan_uq")) return { status: 409, message: "Already on this machine for the same process in this stage. Remove the duplicate and try again." };
    if (key.includes("pjobcardno") || key.includes("mjcnew_erp_no_uq")) return { status: 409, message: "This job card number already exists. Use a different number." };
    return { status: 409, message: "This record already exists." };
  }
  return { status: err?.statusCode || 500, message: err?.message || fallback };
}

export const getJobCardRegister = async (req, res) => {
  try {
    const approved = parseApprovedFilter(req.body?.approved);
    const simple = req.body?.simple === true || req.body?.simple === "true" || req.body?.picker === true;
    const data = simple
      ? await loadRegisterPickerList(approved)
      : await loadRegisterList(approved, {
          dateFilter: true,
          from_date: req.body?.from_date || req.body?.fromDate,
          to_date: req.body?.to_date || req.body?.toDate,
          status: req.body?.status, // e.g. "Running" → all of that status, no date range
          view_days: isSuperAdminUser(req) ? 0 : Number(req.permission?.can_view_days) || 0,
        });
    res.json({ success: true, data, total: data.length });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message || "Failed to load job card register." });
  }
};

export const getJobCardPending = async (req, res) => {
  try {
    const data = await loadRegisterList(false);
    res.json({ success: true, data, total: data.length });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message || "Failed to load pending job cards." });
  }
};

/** POST /jc/activity { docno } — job card history from mst_activity_logs (all users; see jobCardActivity.service). */
export const getJobCardActivity = async (req, res) => {
  try {
    const docno = toDocno(req.body?.docno);
    if (!docno) return res.status(400).json({ success: false, message: "docno is required." });
    const data = await loadJobCardActivity(docno);
    return res.json({ success: true, data, total: data.length });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message || "Failed to load activity log." });
  }
};

export const getJobCardById = async (req, res) => {
  try {
    const docno = toDocno(req.body?.docno);
    if (!docno) return res.status(400).json({ success: false, message: "docno is required." });
    const row = await findJobCard(docno);
    if (!row) return res.status(404).json({ success: false, message: "Job card not found." });
    const { itemMap } = await getImsMapsSafe();
    const [base] = await toCardRows([row]);
    const data = enrichJobCardDrawerRow(base, itemMap);
    const rmGroup = { prime_key: row.itemdcode };
    await attachRmWireFromPrimeProcess([rmGroup], { wireList: false });
    data.rm = rmGroup.rm;
    data.process_tooling = rmGroup.process_tooling;
    data.tooling = toolingOf(row.tooling_approved);
    data.production_time = await estimateProductionForItem(row.itemdcode, data.qty, data.process_plan || []);
    const planPack = await listPlanningTableRows(docno);
    const plans = planPack.process_plans || {};
    data.plan_rows = (planPack.data || []).map((r) => ({
      ...r,
      process_plan: plans[String(r.pjobcardno || "").trim()] || [],
    }));
    return res.json({ success: true, data });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message || "Failed to load job card." });
  }
};

export const createJobCard = async (req, res) => {
  try {
    const primeKey = toDocno(req.body?.prime_key);
    const ids = parseIdList(req.body?.shortage_ids);
    if (!primeKey || !ids.length) {
      return res.status(400).json({ success: false, message: "prime_key and shortage_ids are required." });
    }
    if (ids.length > MAX_IDS) {
      return res.status(400).json({ success: false, message: `Too many entries (max ${MAX_IDS}).` });
    }

    const user = auditUserName(req) || "system";
    const processPlan = stripPlanStatuses(buildProcessPlan(await findPrimeProcess(primeKey), req.body?.process_plan));
    const statusOverrides = statusMapFromPicks(req.body?.process_plan);
    assertSuperAdminStatusOverrides(req, statusOverrides);
    const existing = await findJobCardByShortageIds(ids);
    const canAuthorize = isSuperAdminUser(req) || Boolean(req.permission?.can_authorize);
    const approval =
      processPlan.length > 0 && canAuthorize
        ? { approved: true, approved_by: user, approved_at: new Date() }
        : { approved: false, approved_by: null, approved_at: null };

    if (!existing) {
      return res.status(400).json({
        success: false,
        message: "Accept the prime item in Pending Shortage first.",
      });
    }

    const existingStatus = String(existing.status || "").trim().toLowerCase();
    if (["running", "hold", "complete"].includes(existingStatus)) {
      return res.status(409).json({
        success: false,
        message: `Job card ${existing.pjobcardno || existing.docno} is already ${existing.status}. Open Maintain Job Card from the new shortage (new qty only) — do not add onto this started card.`,
        code: "JC_ALREADY_STARTED",
      });
    }

    // ERP already has a Running job card for this item → only admin / super admin may create another.
    await assertNoErpRunningJobCard(req, existing);

    if (processPlan.length > 0) {
      await assertMaintainJobcardToolingIfRequired(existing);
    }

    const cardResult = await withTransaction(async (client) => {
      // --- DB: shortage check (read) ---
      const { rows } = await client.query(
        `SELECT s.id, s.itemdcode, s.grpname, s.type, s.qty, s.statuscode, s.is_deleted, s.docno
         FROM ${IMS_TABLES.SHORTAGE} s WHERE s.id = ANY($1::int[]) ORDER BY s.id FOR UPDATE`,
        [ids]
      );
      const usedRes = await client.query(
        `SELECT s.id FROM ${IMS_TABLES.SHORTAGE} s WHERE s.id = ANY($1::int[]) AND ${shortageOnAuthorizedJobCardSql("s")}`,
        [ids]
      );
      const usedIds = new Set(usedRes.rows.map((r) => r.id));
      const ownAcc = new Set((existing.acc_docnos || []).map(Number));
      for (const r of rows) {
        if (ownAcc.has(Number(r.docno))) usedIds.delete(Number(r.id));
      }
      assertUsable(ids, rows, usedIds);

      const { itemMap } = await getImsMapsSafe();
      const primeOf = (d) => Number(itemMap.get(canonicalCode(d))?.primitemdcode) || Number(d);
      const otherPrime = rows.filter((r) => primeOf(r.itemdcode) !== primeKey).map((r) => r.id);
      if (otherPrime.length) throw httpError(400, `Not of this prime item: ${idList(otherPrime)}.`);

      const engineeringError = await checkPrimeAndFinish(primeKey, rows.map((r) => r.itemdcode));
      if (engineeringError) throw httpError(400, engineeringError);

      const remarks = String(req.body?.remarks ?? "").trim() || null;
      const status = processPlan?.length ? "Planning" : "Pending";
      const status_code = statusCodeFromLabel(status);
      const shortageTotal = rows.reduce((s, r) => s + (Number(r.qty) || 0), 0);
      const planqtyOverride = req.body?.planqty;
      const planqty = planqtyOverride != null && planqtyOverride !== "" ? Number(planqtyOverride) : shortageTotal;
      if (!Number.isFinite(planqty) || planqty <= 0) throw httpError(400, "planqty must be a number greater than 0.");

      const hadPlan = await jobCardHasPlan(existing.pjobcardno, client);
      const hasPlan = processPlan.length > 0;
      const prevQty = Number(existing.planqty);

      let cardRow = existing;
      if (existing.jobcardno == null && hasPlan) {
        const jobcarddt =
          String(req.body?.jobcarddt ?? req.body?.job_date ?? "").trim().slice(0, 10) ||
          new Date().toISOString().slice(0, 10);
        const fyid = await resolveFyidForJobCard(jobcarddt, req.body?.fyid);
        // Draft → job card (mjcnew, same docno) with ERP number; pending accepts get linked.
        const assigned = await assignErpNumbersToJobCard(
          existing.docno,
          { jobcarddt, fyid, jobcardnoOverride: parseJobcardnoOverride(req), user, planqty, remarks },
          client
        );
        if (assigned) cardRow = assigned;
      }

      const erpPayload = {
        ...cardRow,
        process_plan: processPlan,
        planqty,
        status,
        remarks,
        itemdcode: existing.itemdcode,
      };

      let erpSynced = false;
      const accCode = req.body?.acc_code ?? ERP_ACC_CODE;

      if (hasPlan && !hadPlan) {
        const ok = await syncJobCardErpAdd(erpPayload, { acc_code: accCode });
        if (!ok) throw httpError(502, ERP_SAVE_FAIL);
        erpSynced = true;
      } else if (hadPlan && Number.isFinite(planqty) && planqty !== prevQty) {
        const ok = await syncJobCardErpUpdate(erpPayload);
        if (!ok) throw httpError(502, ERP_SAVE_FAIL);
        erpSynced = true;
    }

      // --- DB: mjcnew meta + prod_plan structure/status (same TX) ---
      const saved = await updateJobCard(
        existing.docno,
        {
          status,
          status_code,
          remarks,
          planqty,
          updated_by: user,
          updated_at: new Date(),
          ...approval,
        },
        client
      );
      if (String(saved?.pjobcardno || "").trim()) {
        await saveJobCardPlan(saved, { client, planStages: processPlan, statusOverrides, by: user });
      }

      return { saved, erpSynced };
    });

    const { saved: created, erpSynced } = cardResult;
    // After commit — plan rollup may have changed status / status_code.
    const card = (await findJobCard(created.docno)) || created;
    await logActivity(req, { action: "create", entity: ENTITY, entity_id: card.docno, appType: "production", record: card });
    const [data] = await toCardRows([card]);
    const primeStages = await findPrimeProcess(primeKey);
    if (primeStages?.length) {
      data.production_time = calcJobCardProductionTime({ qty: data.qty, stages: primeStages, process_plan: processPlan });
    }
    const message = card.pjobcardno
      ? `Job card ${card.pjobcardno} saved.`
      : "Job card saved.";
    return res.json({ success: true, message, data, erpSynced });
  } catch (err) {
    const { status, message } = jobCardSaveError(err, "Failed to create job card.");
    return res.status(status).json({ success: false, message });
  }
};

export const updateJobCardById = async (req, res) => {
  try {
    const docno = toDocno(req.body?.docno);
    if (!docno) return res.status(400).json({ success: false, message: "docno is required." });

    const existing = await findJobCard(docno);
    if (!existing) return res.status(404).json({ success: false, message: "Job card not found." });

    const prepared = await prepareJobCardUpdate(req, existing);
    if (prepared.error) {
      return res.status(prepared.error.status).json({ success: false, message: prepared.error.message });
    }
    const { fields, hasBusinessChanges, softOpsChange, planqtyChanged, processDiffs, statusOverrides, nextPlan, existingPlan } = prepared;

    if (!Object.keys(fields).length && !(statusOverrides?.size) && nextPlan === undefined) {
      const [data] = await toCardRows([existing]);
      return res.json({ success: true, message: "No changes.", data });
    }

    const hadPlan = (existingPlan || []).length > 0 || (await jobCardHasPlan(existing.pjobcardno));
    let erpSynced = false;

    // First save with a plan gives this card its job card number (Pending Shortage → New Job Card → Save):
    // ERP already has a Running job card for this item → only admin / super admin may continue.
    const planOnSave = nextPlan !== undefined ? nextPlan : existingPlan || [];
    if (Array.isArray(planOnSave) && planOnSave.length > 0 && existing.jobcardno == null) {
      await assertNoErpRunningJobCard(req, existing);
    }

    const updated = await withTransaction(async (client) => {
      let draft = Object.keys(fields).length ? { ...existing, ...fields } : existing;
      const planNow = nextPlan !== undefined ? nextPlan : existingPlan || [];
      const hasPlanNow = Array.isArray(planNow) && planNow.length > 0;

      if (hasPlanNow && existing.jobcardno == null) {
        const jobcarddt =
          String(draft.jobcarddt ?? req.body?.jobcarddt ?? req.body?.job_date ?? existing.jobcarddt ?? "")
            .trim()
            .slice(0, 10) || new Date().toISOString().slice(0, 10);
        const fyid = await resolveFyidForJobCard(jobcarddt, req.body?.fyid);
        // Draft → job card (mjcnew, same docno) with ERP number; pending accepts get linked.
        const assigned = await assignErpNumbersToJobCard(
          docno,
          {
            jobcarddt,
            fyid,
            jobcardnoOverride: parseJobcardnoOverride(req),
            user: auditUserName(req) || "system",
            planqty: fields.planqty ?? existing.planqty,
            remarks: fields.remarks !== undefined ? fields.remarks : existing.remarks,
          },
          client
        );
        if (assigned) draft = { ...draft, ...assigned, ...fields };
      }

      const accCode = req.body?.acc_code ?? ERP_ACC_CODE;

      if (hasPlanNow && !hadPlan) {
        const ok = await syncJobCardErpAdd({ ...draft, process_plan: planNow }, { acc_code: accCode });
        if (!ok) throw httpError(502, ERP_SAVE_FAIL);
        erpSynced = true;
      } else if (planqtyChanged) {
        const ok = await syncJobCardErpUpdate({ ...draft, process_plan: planNow });
        if (!ok) throw httpError(502, ERP_SAVE_FAIL);
        erpSynced = true;
      }

      // --- DB: mjcnew meta + prod_plan structure/status ---
      const row = Object.keys(fields).length ? await updateJobCard(docno, fields, client) : draft;
      if (String(row?.pjobcardno || "").trim()) {
        const by = auditUserName(req) || "System";
        const holdJc = fields.status === "Hold" || Number(fields.status_code) === 4;
        await saveJobCardPlan(
          { ...row, updated_by: row.updated_by || by },
          {
            client,
            planStages: nextPlan !== undefined ? nextPlan : null,
            // Hold on JC wins over SA machine picks for this save.
            statusOverrides: holdJc ? null : statusOverrides,
            by,
          }
        );
        if (holdJc) await holdAllPlanLines(row.pjobcardno, client, by);
      }
      return row;
    });

    // After commit — plan rollup / hold may have changed status / status_code.
    const fresh = (await findJobCard(docno)) || updated;
    const [data] = await toCardRows([fresh]);
    // Pass `existing` so approve-on-save logs as APPROVE (not a plain UPDATE with Approved: Yes).
    await logActivity(req, {
      action: "update",
      entity: ENTITY,
      entity_id: docno,
      appType: "production",
      record: data,
      existing,
    });

    const message = buildUpdateResponseMessage({ softOpsChange, hasBusinessChanges, fields, processDiffs });
    return res.json({ success: true, message, data, erpSynced });
  } catch (err) {
    const { status, message } = jobCardSaveError(err, "Failed to update job card.");
    return res.status(status).json({ success: false, message });
  }
};

export const approveJobCardById = async (req, res) => {
  try {
    const docno = toDocno(req.body?.docno);
    if (!docno) return res.status(400).json({ success: false, message: "docno is required." });
    const existing = await findJobCard(docno);
    if (!existing) return res.status(404).json({ success: false, message: "Job card not found." });
    assertApproveRequiresProcessPlan(await jobCardHasPlan(existing.pjobcardno));
    await assertMaintainJobcardToolingIfRequired(existing);
    req.body = { ...(req.body || {}), approved: true };
    return updateJobCardById(req, res);
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, message: err.message || "Failed to approve job card." });
  }
};

export const deleteJobCardById = async (req, res) => {
  try {
    const docno = toDocno(req.body?.docno);
    if (!docno) return res.status(400).json({ success: false, message: "docno is required." });

    const existing = await findJobCard(docno);
    if (!existing) return res.status(404).json({ success: false, message: "Job card not found." });

    const onErp = Number(existing.jobcardno) > 0 && Number(existing.fyid) > 0;
    let erpSynced = false;

    if (onErp) {
      if (!(Number(existing.itemdcode) > 0)) {
        throw httpError(400, "Job card is on ERP but itemdcode is missing — cannot delete on ERP.");
      }
      erpSynced = await syncJobCardErpDelete(existing);
      if (!erpSynced) {
        throw httpError(502, "ERP delete failed. Job card was not deleted in the app.");
      }
    }

    // --- DB: accepts (prod_jc) + mjcnew hard-deleted (plan cascades), shortages back to New Shortage ---
    const deleted = await withTransaction(async (client) => hardDeleteJobCard(docno, client));
    if (!deleted) return res.status(404).json({ success: false, message: "Job card not found." });

    await logActivity(req, { action: "delete", entity: ENTITY, entity_id: docno, appType: "production", record: deleted });
    let message = `Job card ${deleted.pjobcardno || docno} deleted.`;
    if (deleted.is_draft) message = "Accept deleted. Its entries are back in New Shortage.";
    return res.json({ success: true, message, erpSynced: onErp ? erpSynced : false });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, message: err.message || "Failed to delete job card." });
  }
};

export const getSuggestedErpJobcardno = async (req, res) => {
  try {
    if (!isSuperAdminUser(req)) {
      return res.status(403).json({ success: false, message: "Super Admin only." });
    }
    const jobcarddt =
      String(req.body?.jobcarddt ?? req.body?.job_date ?? "").trim().slice(0, 10) ||
      new Date().toISOString().slice(0, 10);
    const fyid = await resolveFyidForJobCard(jobcarddt, req.body?.fyid);
    const jcseriescode = JC_SERIES_CODE;
    const jobcardno = await nextJobcardno(jcseriescode, fyid);
    const pjobcardno = formatPJobCardNo(jcseriescode, jobcardno);
    return res.json({ success: true, data: { jobcardno, pjobcardno, jcseriescode, fyid, jobcarddt } });
  } catch (err) {
    return res.status(err.statusCode || 500).json({
      success: false,
      message: err.message || "Failed to suggest ERP job card number.",
    });
  }
};

export const getPendingShortageForJobCard = async (req, res) => {
  try {
    // Pending Jobwork: only ACCEPTED shortage NOT already on a numbered JC (Running/Hold/Complete).
    // Not-yet-accepted shortage lives in Maintain Job Card → New Shortage until accepted.
    // New shortage after a Running JC → only the new open-stub qty shows here (not old qty).
    // Optional range (from_date / to_date); Maintain JC sends none → every month
    const body = req.body || {};
    const rows = await loadProductionShortages([
      primeStatusSql("accepted"),
      `NOT (${shortageOnNumberedJobCardSql("s")})`,
      ...shortageMonthRangeSql(body),
    ]);
    const grouped = groupByPrimeItem(rows);
    const data = grouped.map(slimJobCardPendingGroup);
    await attachOpenJobCardNo(data, undefined, body);
    await attachRmWireFromPrimeProcess(data, { wireList: false });
    await attachRmWireFromProduction(data, { wireList: true, setRmFlag: false });
    await attachTooling(data, { withRemark: false });
    await attachRmRequiredAvailable(data);
    res.json({ success: true, data, total: data.length, range: { from_date: body.from_date || null, to_date: body.to_date || null } });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message || "Failed to load pending shortage." });
  }
};

export const estimateJobCardProduction = async (req, res) => {
  try {
    const itemDcode = toDocno(req.body?.item_dcode);
    if (!itemDcode) return res.status(400).json({ success: false, message: "item_dcode is required." });
    const qty = Math.max(0, Number(req.body?.qty) || 0);
    const plan = Array.isArray(req.body?.process_plan) ? req.body.process_plan : [];
    const data = await estimateProductionForItem(itemDcode, qty, plan);
    return res.json({ success: true, data });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message || "Failed to estimate production time." });
  }
};

/** POST /jc/machine-load { machine_ids[] } — Board-style open load per M/C. */
export const getMachineLiveLoad = async (req, res) => {
  try {
    const raw = Array.isArray(req.body?.machine_ids) ? req.body.machine_ids : [];
    const machine_ids = [...new Set(raw.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n > 0))];
    if (!machine_ids.length) return res.json({ success: true, data: {} });
    const data = await machineLiveLoadByIds(machine_ids);
    return res.json({ success: true, data });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message || "Failed to load machine load." });
  }
};

export const getPrimeProcess = async (req, res) => {
  try {
    const itemDcode = toDocno(req.body?.item_dcode);
    if (!itemDcode) return res.status(400).json({ success: false, message: "item_dcode is required." });
    const itemDcodes = parseIdList(req.body?.item_dcodes);
    if (itemDcodes.length) {
      const engineeringError = await checkPrimeAndFinish(itemDcode, itemDcodes);
      if (engineeringError) return res.status(400).json({ success: false, message: engineeringError });
    }
    const primeDcode = await resolvePrimeItemDcode(itemDcode);
    const stages = await findPrimeProcess(primeDcode);
    if (!stages?.length) {
      const [pending] = await findPlans({ type: PROCESS_TYPE.PRIME, item_dcode: primeDcode });
      if (pending && !pending.is_approved) {
        return res.status(400).json({
          success: false,
          message: "Prime process is pending approval. Approve it in Engineering → Prime Process Master first.",
        });
      }
    }
    return res.json({ success: true, data: { item_dcode: primeDcode, stages } });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message || "Failed to load prime process." });
  }
};

/** "2026-12-01 00:00:00" → "2026-12-01" · anything else → null. */
function dayOrNull(value) {
  const text = String(value ?? "").trim().slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  return null;
}

/** Register → Shortage Log: prod_jc accept rows (with prime item code / description from the IMS item master). */
export const getShortageLog = async (req, res) => {
  try {
    const rows = await listShortageLog({ fromDate: dayOrNull(req.body?.from_date), toDate: dayOrNull(req.body?.to_date) });
    const { itemMap } = await getImsMapsSafe();
    const data = rows.map((row) => {
      const item = itemMap.get(canonicalCode(row.itemdcode)) || {};
      return { ...row, prime_item_code: item.item_code || String(row.itemdcode), prime_item_desc: item.item_desc || null };
    });
    res.json({ success: true, data, total: data.length });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message || "Failed to load shortage log." });
  }
};
