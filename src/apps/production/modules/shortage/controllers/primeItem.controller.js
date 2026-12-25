/**
 * Production → Shortage → Prime Item (Accept / Reject → Maintain Job Card stub via docno).
 */
import { withTransaction } from "../../../../../config/db/db.js";
import { IMS_TABLES as T } from "../../../../../config/db/dbTables.js";
import { auditUserName } from "../../../../core/lib/utils/auth/approval.js";
import { logActivity } from "../../../../core/lib/utils/activity/logActivity.js";
import { canonicalCode } from "../../../../ims/lib/utils/erp-api/lookup/imsLookup.js";
import { PRIME_STATUSES, attachRmRequiredAvailable, attachRmWireFromProduction, groupByPrimeItem, loadPrimeItemChildren, loadProductionShortages, primeKeyOf, primeStatusOf, primeStatusSql, shortageMonthRangeSql, shortageOnNumberedJobCardSql, slimPrimeGroup } from "../utils/primeItemShortage.js";
import { applyShortageDecisionToJobCards, findJobCard } from "../../jc/models/jobCard.model.js";
import { buildMergePreview, findMergeTarget, findOpenJobCard, mergeShortageIntoJobCard } from "../../jc/services/shortageMerge.service.js";
import { hasJcCreateDuplicatePermission, hasJcForceNewPermission } from "../../../lib/utils/productionSpecialPermissions.js";
import { SHORTAGE_STATUS, appendRemark, shortageStatusText } from "../../../../ims/modules/shortage/shortageStatus.js";

const ENTITY = "production_shortage";
const JC_ENTITY = "production_job_card";
const MAX_REMARK = 500;
const NO_ROWS = (from) => `No ${from} shortage entries found for the selected prime items. Refresh and try again.`;

function parsePrimeKeys(raw) {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.map((k) => canonicalCode(k)).filter(Boolean))];
}

function shortageIdsByPrime(rows, onlyIds = null) {
  const allow = onlyIds ? new Set(onlyIds) : null;
  const m = new Map();
  for (const r of rows) {
    if (allow && !allow.has(r.id)) continue;
    const k = Number(primeKeyOf(r));
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(r.id);
  }
  return m;
}

export const getPrimeItems = async (req, res) => {
  try {
    // Optional: statuses (e.g. New Shortage = pending+rejected) · wire_list:false skips RM name map.
    const rawStatuses = req.body?.statuses;
    const parsedStatuses =
      Array.isArray(rawStatuses) && rawStatuses.length
        ? [
            ...new Set(
              rawStatuses
                .map((s) => (s === "approved" ? "accepted" : String(s || "").trim()))
                .filter((s) => PRIME_STATUSES.includes(s))
            ),
          ]
        : [];
    const statuses = parsedStatuses.length ? parsedStatuses : PRIME_STATUSES;
    const where =
      statuses.length && statuses.length < PRIME_STATUSES.length
        ? [`(${statuses.map((s) => `(${primeStatusSql(s)})`).join(" OR ")})`]
        : [];
    // Optional range (from_date / to_date); Maintain JC sends none → every month
    const body = req.body || {};
    where.push(...shortageMonthRangeSql(body));
    const rows = await loadProductionShortages(where);
    const data = [];
    for (const status of statuses) {
      for (const group of groupByPrimeItem(rows.filter((r) => primeStatusOf(r) === status))) {
        data.push(slimPrimeGroup(group, { id: `${status}-${group.prime_key}`, status }));
      }
    }
    const wireList = req.body?.wire_list !== false;
    await attachRmWireFromProduction(data, { wireList });
    await attachRmRequiredAvailable(data);
    res.json({ success: true, data, total: data.length, range: { from_date: body.from_date || null, to_date: body.to_date || null } });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message || "Failed to load prime items." });
  }
};

/**
 * Accept drawer:
 *   merge   → mergeable JC + breakdown (or null)
 *   open_jc → any Pending/Planning/Running/Hold JC (blocks 2nd JC for normal users)
 * Plain Accept only when both null. Create Separate = force_new when open_jc / merge + SA/special.
 */
export const getPrimeMergeTarget = async (req, res) => {
  try {
    const primeKey = canonicalCode(req.body?.prime_key);
    if (!primeKey) return res.status(400).json({ success: false, message: "prime_key is required." });
    const pending = (await loadProductionShortages([primeStatusSql("pending"), ...shortageMonthRangeSql(req.body)])).filter((r) => String(primeKeyOf(r)) === String(primeKey));
    const merge = await buildMergePreview(primeKey, pending);
    const open = merge ? null : await findOpenJobCard(primeKey);
    const open_jc = open
      ? { docno: open.docno, pjobcardno: open.pjobcardno, status: open.status, st: open.st }
      : null;
    return res.json({ success: true, data: { merge, open_jc, pending_count: pending.length } });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message || "Failed to load merge target." });
  }
};

export const getPrimeItemEntries = async (req, res) => {
  try {
    const primeKey = canonicalCode(req.body?.prime_key);
    if (!primeKey) return res.status(400).json({ success: false, message: "prime_key is required." });
    const status = String(req.body?.status || "").trim().toLowerCase();
    const data = await loadPrimeItemChildren(primeKey, PRIME_STATUSES.includes(status) ? status : null);
    return res.json({ success: true, data, total: data.length });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message || "Failed to load entries." });
  }
};

/**
 * Accept rules:
 *   Merge (merge_docno sent) → one prime item only, and merge_docno must be that prime item's current merge target.
 *   Plain Accept             → blocked while any open JC exists for the item (Pending/Planning/Running/Hold),
 *                              unless forceNew (SA / JC Force New + Duplicate perm).
 */
async function assertMergeChoice(primeKeys, mergeDocno, { forceNew = false } = {}) {
  const fail = (statusCode, message, code) => Object.assign(new Error(message), { statusCode, code });
  if (mergeDocno) {
    if (primeKeys.length !== 1) throw fail(400, "Merge can be done for one prime item at a time.");
    const target = await findMergeTarget(primeKeys[0]);
    if (target?.docno !== mergeDocno) throw fail(409, "This job card can no longer accept the merge. Please refresh and try again.");
    return;
  }
  if (forceNew) return;
  for (const key of primeKeys) {
    const mergeable = await findMergeTarget(key);
    if (mergeable) {
      throw fail(
        409,
        `Job card ${mergeable.pjobcardno || `#${mergeable.docno}`} (${mergeable.status}) already exists for this item. Please use Merge.`,
        "MERGE_REQUIRED"
      );
    }
    const open = await findOpenJobCard(key);
    if (open) {
      throw fail(
        409,
        `Job card ${open.pjobcardno || `#${open.docno}`} (${open.status}) already exists for this item. Only Super Admin / special permission can Create Separate.`,
        "DUPLICATE_REQUIRES_PERMISSION"
      );
    }
  }
}

async function applyPrimeDecision(req, res, { from, to, action, verb, remarkRequired }) {
  try {
    const primeKeys = parsePrimeKeys(req.body?.prime_items);
    if (!primeKeys.length) return res.status(400).json({ success: false, message: "Select at least one prime item." });

    const remark = String(req.body?.remark ?? "").trim().slice(0, MAX_REMARK) || null;
    if (remarkRequired && !remark) return res.status(400).json({ success: false, message: "Please enter a remark to reject." });

    const wanted = new Set(primeKeys.map((k) => String(canonicalCode(k) || k)));
    const matchPrime = (r) => wanted.has(String(primeKeyOf(r) || ""));
    // from_date / to_date sent → only that month's (range's) entries are accepted / rejected / reset.
    const rows = await loadProductionShortages([primeStatusSql(from), ...shortageMonthRangeSql(req.body)]);
    let ids = rows.filter(matchPrime).map((r) => r.id);
    const user = auditUserName(req) || "system";
    const allowDuplicate = hasJcCreateDuplicatePermission(req.user);
    const forceNew = Boolean(req.body?.force_new) && hasJcForceNewPermission(req.user);
    // Accept: merge_docno → Merge into that JC; none → new stub (only when nothing to merge into).
    const mergeDocno = to === true ? Number(req.body?.merge_docno) || null : null;
    // Optional qty override on Accept (new stub planqty) or Merge (adding qty). Shortage row qty unchanged.
    const planqtyRaw = req.body?.planqty;
    const planqtyOverride =
      to === true && planqtyRaw != null && planqtyRaw !== "" ? Number(planqtyRaw) : null;
    if (planqtyOverride != null && (!Number.isFinite(planqtyOverride) || planqtyOverride <= 0)) {
      return res.status(400).json({ success: false, message: "planqty must be a number greater than 0." });
    }

    // Nothing pending any more (double click / retry):
    //   Merge  → already done, refuse.
    //   Accept → re-sync only rows NOT yet on a numbered job card (never move rows off a Running / numbered card).
    if (!ids.length && to === true && from === "pending") {
      if (mergeDocno) {
        return res.status(409).json({ success: false, message: "These shortage entries are already merged into a job card. Please refresh the list." });
      }
      const accepted = (
        await loadProductionShortages([primeStatusSql("accepted"), `NOT (${shortageOnNumberedJobCardSql("s")})`])
      ).filter(matchPrime);
      if (!accepted.length) return res.status(400).json({ success: false, message: NO_ROWS(from) });
      await applyShortageDecisionToJobCards({
        primeKeys,
        approved: true,
        user,
        shortageIdsByPrime: shortageIdsByPrime(accepted),
        allowDuplicate,
        forceNew,
        planqty: planqtyOverride,
      });
      return res.json({
        success: true,
        message: "Shortage already accepted — maintain job card entry synced.",
        updated: 0,
        skipped: accepted.length,
      });
    }
    if (!ids.length) return res.status(400).json({ success: false, message: NO_ROWS(from) });

    if (to === true) await assertMergeChoice(primeKeys, mergeDocno, { forceNew });

    const txResult = await withTransaction(async (client) => {
      // Merge: the service accepts + links the rows itself (all or nothing).
      if (mergeDocno) {
        const merged = await mergeShortageIntoJobCard({
          docno: mergeDocno,
          primeKey: primeKeys[0],
          shortageIds: ids,
          remark,
          user,
          client,
          addingQty: planqtyOverride,
        });
        return { changed: merged.ids || [], createdDocnos: [] };
      }
      // Reject → 3 · Accept → 2 · Reset → 1 (back to Production queue). Remarks append-only.
      let nextStatus = SHORTAGE_STATUS.APPROVED;
      if (to === true) nextStatus = SHORTAGE_STATUS.ACCEPTED;
      if (to === false) nextStatus = SHORTAGE_STATUS.REJECTED;
      // Reject sends the line back to IMS → clear who approved it
      let approvalReset = "";
      if (to === false) approvalReset = ", approved_by = NULL, approved_at = NULL";
      const current = await client.query(
        `SELECT id, remarks FROM ${T.SHORTAGE}
         WHERE id = ANY($1::int[]) AND is_deleted = false AND ${primeStatusSql(from, "")}`,
        [ids]
      );
      const changed = [];
      for (const row of current.rows || []) {
        const nextRemarks = appendRemark(row.remarks, { remark: remark || "", status: nextStatus, by: user });
        const out = await client.query(
          `UPDATE ${T.SHORTAGE}
           SET statuscode = $1, status = $5, remarks = $2::jsonb,
               updated_by = $3, updated_at = NOW()${approvalReset}
           WHERE id = $4 AND is_deleted = false AND ${primeStatusSql(from, "")}
           RETURNING id`,
          [nextStatus, JSON.stringify(nextRemarks), user, row.id, shortageStatusText(nextStatus)]
        );
        if (out.rows?.[0]?.id) changed.push(out.rows[0].id);
      }
      let createdDocnos = [];
      if (changed.length) {
        const jcOut = await applyShortageDecisionToJobCards({
          primeKeys,
          approved: to,
          user,
          shortageIdsByPrime: shortageIdsByPrime(rows, changed),
          client,
          allowDuplicate,
          forceNew,
          planqty: planqtyOverride,
        });
        createdDocnos = Array.isArray(jcOut?.createdDocnos) ? jcOut.createdDocnos : [];
      }
      return { changed, createdDocnos };
    });

    const updatedIds = Array.isArray(txResult?.changed) ? txResult.changed : [];
    const createdDocnos = Array.isArray(txResult?.createdDocnos) ? txResult.createdDocnos : [];
    const skipped = ids.length - updatedIds.length;
    const decisionStatus =
      to === false ? SHORTAGE_STATUS.REJECTED : to === true ? SHORTAGE_STATUS.ACCEPTED : SHORTAGE_STATUS.APPROVED;

    // One shortage log per prime so Job Card Activity (entity_id = itemdcode) always finds Accept/Reject.
    const byPrime = shortageIdsByPrime(rows, updatedIds);
    const primesForLog = byPrime.size
      ? [...byPrime.keys()]
      : primeKeys.map(Number).filter(Boolean);
    for (const prime of primesForLog) {
      const primeIds = byPrime.get(Number(prime)) || updatedIds;
      await logActivity(req, {
        action,
        entity: ENTITY,
        entity_id: prime,
        appType: "production",
        // merge_docno → Job Card Activity Log shows this decision as "MERGE" into that job card.
        record: {
          prime_items: [prime],
          shortage_ids: primeIds,
          status: decisionStatus,
          remark,
          merge_docno: mergeDocno,
          by: user,
          at: new Date(),
        },
        details: {
          prime_items: [prime],
          shortage_ids: primeIds,
          accepted: to,
          remark,
          merge_docno: mergeDocno,
          skipped,
        },
      });
    }

    // Accept stub create → JC CREATE so Pending Job Work Activity Log is not empty.
    if (to === true && !mergeDocno) {
      for (const docno of createdDocnos) {
        const card = await findJobCard(docno);
        if (!card) continue;
        await logActivity(req, {
          action: "create",
          entity: JC_ENTITY,
          entity_id: card.docno,
          appType: "production",
          record: card,
        });
      }
    }

    return res.json({
      success: true,
      message: `${updatedIds.length} shortage entr${updatedIds.length === 1 ? "y" : "ies"} ${mergeDocno ? "merged into the job card" : verb}`
        + (skipped > 0 ? ` (${skipped} already actioned, skipped).` : "."),
      updated: updatedIds.length,
      skipped,
    });
  } catch (err) {
    const status = Number(err?.statusCode) || 500;
    return res.status(status).json({
      success: false,
      message: err.message || "Action failed.",
      code: err.code || undefined,
      conflicts: err.conflicts || undefined,
    });
  }
}

export const approvePrimeItems = (req, res) =>
  applyPrimeDecision(req, res, { from: "pending", to: true, action: "approve", verb: "accepted", remarkRequired: false });

export const rejectPrimeItems = (req, res) =>
  applyPrimeDecision(req, res, { from: "pending", to: false, action: "reject", verb: "rejected", remarkRequired: true }); // reason is mandatory

export const resetPrimeItems = (req, res) =>
  applyPrimeDecision(req, res, { from: "rejected", to: null, action: "unapprove", verb: "moved back to pending", remarkRequired: false });
