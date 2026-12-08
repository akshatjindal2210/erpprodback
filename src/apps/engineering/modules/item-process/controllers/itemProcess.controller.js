import {
  PROCESS_TYPE, PROCESS_TYPE_KEY, findPlans, listMasterRows, getEngRow, loadStages, findPrimeIdsByItems, planRmByPrimeItems, savePrime, deletePrime, saveFg, deleteFg, setPlanApproval,
} from "../models/itemProcess.model.js";
import { rmItemMap, labelStageRm } from "../../../../rmstore/modules/production/utils/erpItems.js";
import { getImsMapsSafe, canonicalCode } from "../../../../ims/lib/utils/erp-api/lookup/imsLookup.js";
import { logActivity } from "../../../../core/lib/utils/activity/logActivity.js";
import { extractListParams } from "../../../../core/lib/utils/query/queryHelper.js";
import { auditUserName, normalizeApprovedInput } from "../../../../core/lib/utils/auth/approval.js";
import { assertSplitEditAuthorize } from "../../../../core/lib/utils/auth/permissionDays.js";

const send = (res, err) => res.status(err.statusCode || 500).json({ success: false, message: err.message });

async function toViews(rows, type) {
  if (!rows.length) return [];
  const [{ itemMap }, rmMap] = await Promise.all([getImsMapsSafe(), rmItemMap()]);
  const item = (dcode) => itemMap.get(canonicalCode(dcode)) || {};
  const primeItems = rows.map((r) => type === PROCESS_TYPE.PRIME ? Number(r.item_dcode) : Number(item(r.item_dcode).primitemdcode) || Number(r.item_dcode));
  const rowDcodes = [...new Set(rows.map((r) => Number(r.item_dcode)).filter((d) => d > 0))];
  const primeDcodes = [...new Set(primeItems.filter((d) => d > 0))];

  const [primeIdByItem, rmMapByPrime, primeStageMap, fgStageMap] = await Promise.all([
    findPrimeIdsByItems(primeItems, { approvedOnly: false }),
    planRmByPrimeItems(primeItems),
    loadStages(type === PROCESS_TYPE.PRIME ? rowDcodes : primeDcodes, PROCESS_TYPE.PRIME),
    type === PROCESS_TYPE.FG ? loadStages(rowDcodes, PROCESS_TYPE.FG) : Promise.resolve(new Map()),
  ]);

  const plan = async (itemDcode, kind) => {
    const d = Number(itemDcode);
    if (!(d > 0)) return null;
    const p = (kind === PROCESS_TYPE.PRIME ? primeStageMap : fgStageMap).get(d);
    return p?.stages?.length ? { id: d, ...p, stages: await labelStageRm(p.stages, rmMap) } : null;
  };

  return Promise.all(
    rows.map(async (r, i) => {
      const primeItem = primeItems[i];
      const primeId = type === PROCESS_TYPE.PRIME ? Number(r.item_dcode) : primeIdByItem.get(primeItem) || null;
      const rm_items = (rmMapByPrime.get(primeItem) || []).map((rm) => {
        const live = rmMap.get(canonicalCode(rm.rm_item_dcode));
        return {
          rm_item_dcode: Number(rm.rm_item_dcode) || null,
          rm_item_code: live?.item_code || rm.rm_item_code || "",
          rm_item_desc: live?.item_desc ?? rm.rm_item_desc ?? null,
        };
      });
      const rmCodes = rm_items.map((x) => x.rm_item_code).filter((v) => String(v || "").trim());
      const rmDescs = rm_items.map((x) => x.rm_item_desc).filter((v) => v != null && String(v).trim());
      const rowId = r.id != null && Number(r.id) > 0 ? Number(r.id) : null;
      return {
        id: rowId,
        type: PROCESS_TYPE_KEY[type],
        item_dcode: Number(r.item_dcode),
        item_code: item(r.item_dcode).item_code || null,
        item_desc: item(r.item_dcode).item_desc || null,
        prime_item_code: item(primeItem).item_code || null,
        prime_item_desc: item(primeItem).item_desc || null,
        rm_items,
        rm_item_code: rmCodes.join(", ") || "",
        rm_item_desc: rmDescs.join(", ") || "",
        process: r.process || null,
        prime_process: await plan(primeId, PROCESS_TYPE.PRIME),
        fg_process: type === PROCESS_TYPE.FG && rowId ? await plan(rowId, PROCESS_TYPE.FG) : null,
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
      const data = await toViews(await listMasterRows(type), type);
      const start = (page - 1) * limit;
      return res.json({ success: true, data: data.slice(start, start + limit), total: data.length, page, limit });
    } catch (err) {
      return send(res, err);
    }
  };

  const get = async (req, res) => {
    try {
      const { id, item_dcode } = req.body || {};
      if (!id && !item_dcode) return res.status(400).json({ success: false, message: "id or item_dcode is required." });
      let [row] = await findPlans(id ? { type, id } : { type, item_dcode });
      if (!row) {
        const d = Number(id || item_dcode);
        const eng = await getEngRow(d);
        if (eng && isPrime) {
          row = {
            id: Number(eng.item_dcode),
            item_dcode: Number(eng.item_dcode),
            process: null,
            rm_items: eng.rm_items,
            is_approved: eng.is_approved === true,
            approved_by: eng.approved_by,
            approved_at: eng.approved_at,
            created_by: eng.created_by,
            created_at: eng.created_at,
            updated_by: eng.updated_by,
            updated_at: eng.updated_at,
          };
        } else if (id) {
          return res.status(404).json({ success: false, message: `${label} not found.` });
        } else {
          row = { id: null, item_dcode: d, process: null };
        }
      }
      const [data] = await toViews([row], type);
      return res.json({ success: true, data });
    } catch (err) {
      return send(res, err);
    }
  };

  const save = (allowUpdate) => async (req, res) => {
    try {
      if (allowUpdate) {
        const denied = assertSplitEditAuthorize(req, { business: true });
        if (denied) return res.status(denied.status).json({ success: false, message: denied.message });
      }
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
        let [existing] = await findPlans({ type, id: planId });
        if (!existing && isPrime) {
          const eng = await getEngRow(planId);
          if (eng) existing = { item_dcode: Number(eng.item_dcode) };
        }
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
      let [existing] = await findPlans({ type, id });
      if (!existing && isPrime) {
        const eng = await getEngRow(id);
        if (eng) existing = { item_dcode: Number(eng.item_dcode), rm_items: eng.rm_items, process: null };
      }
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
