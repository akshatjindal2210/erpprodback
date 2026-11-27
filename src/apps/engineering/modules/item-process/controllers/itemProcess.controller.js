import {
  PROCESS_TYPE, PROCESS_TYPE_KEY, findPlans, loadStages, findPrimeIdsByItems, planRmByPrimeItems,
  savePrime, deletePrime, saveFg, deleteFg, setPlanApproval,
} from "../models/itemProcess.model.js";
import { rmItemMap, labelStageRm } from "../../../../rmstore/modules/production/utils/erpItems.js";
import { getImsMapsSafe, canonicalCode } from "../../../../ims/lib/utils/erp-api/lookup/imsLookup.js";
import { logActivity } from "../../../../core/lib/utils/activity/logActivity.js";
import { extractListParams } from "../../../../core/lib/utils/query/queryHelper.js";
import { auditUserName, normalizeApprovedInput } from "../../../../core/lib/utils/auth/approval.js";

const send = (res, err) => res.status(err.statusCode || 500).json({ success: false, message: err.message });

async function toViews(rows, type) {
  if (!rows.length) return [];
  const [{ itemMap }, rmMap] = await Promise.all([getImsMapsSafe(), rmItemMap()]);
  const item = (dcode) => itemMap.get(canonicalCode(dcode)) || {};
  const primeItems = rows.map((r) =>
    type === PROCESS_TYPE.PRIME ? Number(r.item_dcode) : Number(item(r.item_dcode).primitemdcode) || Number(r.item_dcode)
  );
  const [primeIdByItem, rmMapByPrime] = await Promise.all([
    findPrimeIdsByItems(primeItems, { approvedOnly: false }),
    planRmByPrimeItems(primeItems, rmMap, { storeFallback: true }),
  ]);
  const primeIdOf = (r, i) => (type === PROCESS_TYPE.PRIME ? r.id : primeIdByItem.get(primeItems[i])) || null;
  const stageMap = await loadStages(rows.flatMap((r, i) => [r.id, primeIdOf(r, i)]));
  const plan = async (id) => {
    const p = id && stageMap.get(Number(id));
    return p?.stages.length ? { id: Number(id), ...p, stages: await labelStageRm(p.stages, rmMap) } : null;
  };

  return Promise.all(
    rows.map(async (r, i) => {
      const primeItem = primeItems[i];
      const primeId = primeIdOf(r, i);
      return {
        id: r.id ? Number(r.id) : null,
        type: PROCESS_TYPE_KEY[type],
        item_dcode: Number(r.item_dcode),
        item_code: item(r.item_dcode).item_code || null,
        item_desc: item(r.item_dcode).item_desc || null,
        prime_item_code: item(primeItem).item_code || null,
        prime_item_desc: item(primeItem).item_desc || null,
        rm_items: rmMapByPrime.get(primeItem) || [],
        process: r.process || null,
        prime_process: await plan(primeId),
        fg_process: type === PROCESS_TYPE.FG && r.id ? await plan(r.id) : null,
        is_approved: r.is_approved === true,
        approved_by_name: r.approved_by || null,
        approved_at: r.approved_at || null,
        created_by_name: r.created_by || null,
        created_at: r.created_at || null,
        updated_by_name: r.updated_by || null,
        updated_at: r.updated_at || null,
      };
    })
  );
}

/** One controller set per type — Prime and Finish Process Master routes. */
function itemProcessController(type) {
  const isPrime = type === PROCESS_TYPE.PRIME;
  const entity = isPrime ? "eng_prime_item_master" : "eng_finish_process_master";
  const label = isPrime ? "Prime process" : "Finish process";
  const log = (req, action, entity_id, details, record = null) =>
    logActivity(req, { action, entity, entity_id: String(entity_id), details, record }).catch(() => {});

  const list = async (req, res) => {
    try {
      const params = extractListParams(req.body || {});
      const page = Math.max(1, Number(params.page) || 1);
      const limit = Math.max(1, Number(params.limit) || 100);
      const data = await toViews(await findPlans({ type }), type);
      const start = (page - 1) * limit;
      return res.json({ success: true, data: data.slice(start, start + limit), total: data.length, page, limit });
    } catch (err) {
      return send(res, err);
    }
  };

  /**
   * `{ id }` → that row. `{ item_dcode }` → the item's row (form picked an item).
   * No row yet → draft (id null) with prime RM (+ FG locked prime block).
   */
  const get = async (req, res) => {
    try {
      const { id, item_dcode } = req.body || {};
      if (!id && !item_dcode) return res.status(400).json({ success: false, message: "id or item_dcode is required." });
      let [row] = await findPlans(id ? { type, id } : { type, item_dcode });
      if (!row && id) return res.status(404).json({ success: false, message: `${label} not found.` });
      if (!row) row = { id: null, item_dcode: Number(item_dcode), process: null };
      const [data] = await toViews([row], type);
      return res.json({ success: true, data });
    } catch (err) {
      return send(res, err);
    }
  };

  const save = (allowUpdate) => async (req, res) => {
    try {
      const { item_dcode } = req.body || {};
      const processJson = req.body?.process;
      const planId = Number(req.body?.id);
      if (!Array.isArray(processJson?.stages) || !processJson.stages.length) {
        return res.status(400).json({ success: false, message: "Add at least one stage." });
      }

      let saveItemDcode = item_dcode;
      if (allowUpdate) {
        if (!(Number.isFinite(planId) && planId > 0)) {
          return res.status(400).json({ success: false, message: "id is required to update." });
        }
        const [existing] = await findPlans({ type, id: planId });
        if (!existing) return res.status(404).json({ success: false, message: `${label} not found.` });
        if (item_dcode != null && Number(item_dcode) !== Number(existing.item_dcode)) {
          return res.status(400).json({ success: false, message: "Item cannot be changed on edit." });
        }
        saveItemDcode = existing.item_dcode;
      }

      const out = isPrime
        ? await savePrime({
            item_dcode: saveItemDcode,
            processJson,
            rm_items: req.body?.rm_items,
            user: auditUserName(req),
            allowUpdate,
          })
        : await saveFg({
            item_dcode: saveItemDcode,
            processJson,
            user: auditUserName(req),
            allowUpdate,
          });
      const [row] = await findPlans({ type, id: out.id });
      log(req, out.created ? "create" : "update", out.id, { item_dcode: row.item_dcode, process: row.process }, row);
      const [data] = await toViews([row], type);
      return res.json({
        success: true,
        data,
        toast_type: "success",
        message: `${label} ${out.created ? "saved" : "updated"}.`,
      });
    } catch (err) {
      return send(res, err);
    }
  };

  const remove = async (req, res) => {
    try {
      const id = Number(req.body?.id);
      if (!id) return res.status(400).json({ success: false, message: "id is required." });
      const [existing] = await findPlans({ type, id });
      const user = auditUserName(req);
      await (isPrime ? deletePrime({ id, user }) : deleteFg({ id, user }));
      log(req, "delete", id, { item_dcode: existing?.item_dcode ?? null }, existing);
      return res.json({ success: true, toast_type: "success", message: `${label} deleted.` });
    } catch (err) {
      return send(res, err);
    }
  };

  const approve = async (req, res) => {
    try {
      const id = Number(req.body?.id);
      if (!id) return res.status(400).json({ success: false, message: "id is required." });
      const approved = normalizeApprovedInput(req.body?.approved);
      if (approved !== true && approved !== false) {
        return res.status(400).json({ success: false, message: "approved must be true or false." });
      }
      const user = auditUserName(req) || "system";
      await setPlanApproval({ type, id, approved, user });
      const [row] = await findPlans({ type, id });
      log(req, approved ? "approve" : "update", id, { is_approved: approved, item_dcode: row?.item_dcode ?? null }, row);
      const [data] = await toViews([row], type);
      return res.json({
        success: true,
        data,
        toast_type: "success",
        message: approved ? `${label} approved.` : `${label} approval revoked — status is Pending.`,
      });
    } catch (err) {
      return send(res, err);
    }
  };

  return { list, get, create: save(false), update: save(true), remove, approve };
}

export const primeProcess = itemProcessController(PROCESS_TYPE.PRIME);
export const fgProcess = itemProcessController(PROCESS_TYPE.FG);
