import dbQuery from "../../../../../config/db/db.js";
import { attachPathListRow, attachPathListRows, deactivateModuleDocuments } from "../../../../../lib/documents/index.js";
import { MODULE as IPR_MODULE } from "../routes/inProcessRequest.routes.js";
import { RMSTORE_TABLES as T } from "../../../../../config/db/dbTables.js";
import { buildNaiveTimestampUpdateParts } from "../../../lib/utils/sqlTimestampUpdate.js";
import { findIssueRequestRegisterMetaByCoilUids, findIssueRequestRegisterMetaByPjobcardnos } from "../../issue-request/models/issueRequestJobCard.model.js";
import { findProductionJcMetaByPjobcardnos, mergePendingJcDisplayMeta, productionJcMetaKey } from "../../production/utils/erpItems.js";
import { loadReassignHistoryByCoilUids } from "../../coil/models/coil.model.js";

const TABLE = T.IN_PROCESS_REQUEST;
const REJECTION_TABLE = T.REJECTION;
const COIL_TABLE = T.COIL_TABLE;
const MRN_TABLE = T.MRN;

/** Canonical row purpose (DB `type`). */
export const IPR_TYPE = {
  CONSUME: "consume",
  RETURN: "return",
  REASSIGN: "reassign",
  COIL: "reject_coil",
  LOT: "reject_lot",
};

/** Legacy DB type values before reject_coil / reject_lot rename. */
const LEGACY_TYPE_MAP = {
  coil: IPR_TYPE.COIL,
  lot: IPR_TYPE.LOT,
};

/** Canonical workflow stage (DB `stage`; was `downstream`). */
export const IPR_STAGE = {
  NONE: null,
  PENDING_STORE_OUT: "pending_store_out",
  PENDING_STORE_IN: "pending_store_in",
  CONSUMED: "consumed",
  STORE_IN_DONE: "store_in_done",
  STORE_OUT_DONE: "store_out_done",
};

/**
 * FE / legacy API aliases — map from type.
 * Prefer IPR_TYPE for new code; keep these so Pending/Register payloads stay stable.
 */
export const IPR_REQUEST_TYPE = {
  REJECTION: "rejection",
  STORE_IN: "store_in",
  CONSUME: "consume",
  TRANSFER: "transfer",
};

/** @deprecated use IPR_STAGE — kept as alias for FE/controllers */
export const IPR_DOWNSTREAM = {
  NONE: IPR_STAGE.NONE,
  PENDING_STORE_OUT: IPR_STAGE.PENDING_STORE_OUT,
  PENDING_STORE_IN: IPR_STAGE.PENDING_STORE_IN,
  CONSUMED: IPR_STAGE.CONSUMED,
  TRANSFER_PENDING: "transfer_pending",
  STORE_IN_DONE: IPR_STAGE.STORE_IN_DONE,
  STORE_OUT_DONE: IPR_STAGE.STORE_OUT_DONE,
};

const SELECT_COLS = `r.*,
            r.created_by AS created_by_name,
            r.updated_by AS updated_by_name,
            r.approved_by AS approved_by_name`;

const KNOWN_TYPES = new Set(Object.values(IPR_TYPE));
const KNOWN_REQUEST_TYPES = new Set(Object.values(IPR_REQUEST_TYPE));

export function normalizeType(value) {
  const t = String(value || "").trim().toLowerCase();
  if (KNOWN_TYPES.has(t)) return t;
  return LEGACY_TYPE_MAP[t] || null;
}

export function isIprRejectionType(type) {
  const t = normalizeType(type);
  return t === IPR_TYPE.COIL || t === IPR_TYPE.LOT;
}

export function normalizeRequestType(value) {
  const type = String(value || "").trim();
  return KNOWN_REQUEST_TYPES.has(type) ? type : IPR_REQUEST_TYPE.REJECTION;
}

export function typeToRequestType(type) {
  const t = normalizeType(type);
  if (t === IPR_TYPE.RETURN) return IPR_REQUEST_TYPE.STORE_IN;
  if (t === IPR_TYPE.COIL || t === IPR_TYPE.LOT) return IPR_REQUEST_TYPE.REJECTION;
  if (t === IPR_TYPE.CONSUME || t === IPR_TYPE.REASSIGN) return IPR_REQUEST_TYPE.CONSUME;
  return IPR_REQUEST_TYPE.REJECTION;
}

export function typeToRejectionType(type) {
  const t = normalizeType(type);
  if (t === IPR_TYPE.LOT) return "lot";
  if (t === IPR_TYPE.COIL) return "coil";
  return null;
}

/** Derive canonical type from legacy request_type + rejection_type + coils. */
export function resolveTypeFromLegacy({ request_type, rejection_type, coils } = {}) {
  const raw = String(request_type || "").trim();
  // Empty request_type must NOT default to rejection (legacy col may be dropped).
  if (!raw) {
    const lines = normalizeCoils(coils);
    if (lines.some((c) => c.reassign === true)) return IPR_TYPE.REASSIGN;
    if (
      lines.some(
        (c) =>
          num(c.consumed_qty) > 0 ||
          (c.original_qty != null &&
            c.remaining_qty != null &&
            num(c.remaining_qty) !== num(c.original_qty))
      )
    ) {
      return IPR_TYPE.CONSUME;
    }
    return null;
  }
  const rt = normalizeRequestType(raw);
  if (rt === IPR_REQUEST_TYPE.STORE_IN) return IPR_TYPE.RETURN;
  if (rt === IPR_REQUEST_TYPE.REJECTION) {
    return rejection_type === "lot" ? IPR_TYPE.LOT : IPR_TYPE.COIL;
  }
  if (rt === IPR_REQUEST_TYPE.CONSUME || rt === IPR_REQUEST_TYPE.TRANSFER) {
    if (normalizeCoils(coils).some((c) => c.reassign === true)) return IPR_TYPE.REASSIGN;
    return IPR_TYPE.CONSUME;
  }
  return null;
}

/** Infer type from stage / coils when DB type + request_type are missing. */
function inferTypeFromStageAndCoils(row = {}) {
  const lines = normalizeCoils(row.coils);
  const stage = resolveCanonicalStage(row);
  if (stage === IPR_STAGE.PENDING_STORE_OUT || stage === IPR_STAGE.STORE_OUT_DONE) {
    return IPR_TYPE.COIL;
  }
  if (stage === IPR_STAGE.CONSUMED) return IPR_TYPE.CONSUME;
  if (stage === IPR_STAGE.PENDING_STORE_IN || stage === IPR_STAGE.STORE_IN_DONE) {
    // Update Coil Status leftover still has consumed qty / split original/remaining.
    if (
      lines.some(
        (c) =>
          num(c.consumed_qty) > 0 ||
          (c.original_qty != null &&
            c.remaining_qty != null &&
            num(c.remaining_qty) < num(c.original_qty))
      )
    ) {
      return IPR_TYPE.CONSUME;
    }
    return IPR_TYPE.RETURN;
  }
  if (
    lines.some(
      (c) =>
        num(c.consumed_qty) > 0 ||
        (c.original_qty != null &&
          c.remaining_qty != null &&
          num(c.remaining_qty) < num(c.original_qty))
    )
  ) {
    return IPR_TYPE.CONSUME;
  }
  return null;
}

export function resolveCanonicalType(row = {}) {
  // Reassign wins even when type was incorrectly saved as consume.
  if (reassignJcNo(row.reassign_jc) || normalizeCoils(row.coils).some((c) => c.reassign === true)) {
    return IPR_TYPE.REASSIGN;
  }
  return (
    normalizeType(row.type) ||
    resolveTypeFromLegacy({
      request_type: row.request_type,
      rejection_type: row.rejection_type,
      coils: row.coils,
    }) ||
    inferTypeFromStageAndCoils(row) ||
    IPR_TYPE.COIL
  );
}

export function resolveCanonicalStage(row = {}) {
  const stage = row.stage != null && String(row.stage).trim() !== "" ? String(row.stage).trim() : null;
  if (stage) return stage;
  const down = row.downstream != null && String(row.downstream).trim() !== "" ? String(row.downstream).trim() : null;
  return down;
}

/** Store-in approval queues for receive; coil update happens on complete (same UID, return qty). */
export function resolveDownstream(requestType, approved) {
  if (!approved) return IPR_STAGE.NONE;
  const type = normalizeRequestType(requestType);
  if (type === IPR_REQUEST_TYPE.STORE_IN) return IPR_STAGE.PENDING_STORE_IN;
  if (type === IPR_REQUEST_TYPE.CONSUME) return IPR_STAGE.CONSUMED;
  if (type === IPR_REQUEST_TYPE.TRANSFER) return IPR_DOWNSTREAM.TRANSFER_PENDING;
  return IPR_STAGE.PENDING_STORE_OUT;
}

export function resolveStageForType(type, approved) {
  if (!approved) return IPR_STAGE.NONE;
  const t = normalizeType(type);
  if (t === IPR_TYPE.RETURN) return IPR_STAGE.PENDING_STORE_IN;
  if (t === IPR_TYPE.CONSUME || t === IPR_TYPE.REASSIGN) return IPR_STAGE.CONSUMED;
  if (t === IPR_TYPE.COIL || t === IPR_TYPE.LOT) return IPR_STAGE.PENDING_STORE_OUT;
  return IPR_STAGE.NONE;
}

/** Reassign partial consume — balance moves to another job card on shop floor (not Store In). */
export function hasReassignShopFloorBalance(coils = [], type = null) {
  const lines = normalizeCoils(coils);
  if (normalizeType(type) === IPR_TYPE.REASSIGN) {
    return lines.some((c) => num(c.remaining_qty) > 0);
  }
  return lines.some((c) => c.reassign === true && num(c.remaining_qty) > 0);
}

/** After consume is applied — leftover return queues Store In; reassign balance stays on shop floor. */
export function resolveConsumeDownstream(coils = [], type = null) {
  const lines = normalizeCoils(coils);
  const balance = lines.reduce((s, c) => s + num(c.remaining_qty), 0);
  if (balance <= 0) return IPR_STAGE.CONSUMED;
  if (hasReassignShopFloorBalance(lines, type)) return IPR_STAGE.CONSUMED;
  return IPR_STAGE.PENDING_STORE_IN;
}

/** Links an auto-queued store-in row back to its source consume IPR. */
export const AUTO_STORE_IN_FROM_CONSUME_PREFIX = "AUTO_FROM_CONSUME:";

export const AUTO_CONSUME_FROM_STORE_IN_PREFIX = "AUTO_FROM_STORE_IN:";

export function autoConsumeFromStoreInRemarks(storeInIprUid) {
  return `${AUTO_CONSUME_FROM_STORE_IN_PREFIX}${Number(storeInIprUid)}`;
}

export function autoStoreInFromConsumeRemarks(consumeIprUid) {
  return `${AUTO_STORE_IN_FROM_CONSUME_PREFIX}${Number(consumeIprUid)}`;
}

/** Links an auto-queued store-in row (shop-floor coils of a rejection) back to its rejection IPR. */
export const AUTO_STORE_IN_FROM_REJECTION_PREFIX = "AUTO_FROM_REJECTION:";

export function autoStoreInFromRejectionRemarks(rejectionIprUid) {
  return `${AUTO_STORE_IN_FROM_REJECTION_PREFIX}${Number(rejectionIprUid)}`;
}

export function parseRejectionIprUidFromAutoStoreInRemarks(remarks) {
  const s = String(remarks || "");
  if (!s.startsWith(AUTO_STORE_IN_FROM_REJECTION_PREFIX)) return null;
  const id = Number(s.slice(AUTO_STORE_IN_FROM_REJECTION_PREFIX.length));
  return Number.isFinite(id) && id > 0 ? id : null;
}

/** Auto store-in rows queued for a rejection's shop-floor coils (pending or received). */
export const findAutoStoreInsForRejection = async (rejectionIprUid) => {
  const id = Number(rejectionIprUid);
  if (!Number.isFinite(id)) return [];
  const rows = await dbQuery(
    `SELECT ${SELECT_COLS} FROM ${TABLE} r
     WHERE r.is_deleted = false AND r.type = '${IPR_TYPE.RETURN}' AND r.remarks = $1
     ORDER BY r.ipr_uid DESC`,
    [autoStoreInFromRejectionRemarks(id)]
  );
  return summarizeRowsAsync(rows || []);
};

/** Another open (not store-out done) in-process rejection that already has this coil. */
export const findOpenRejectionForCoil = async (coilUid, excludeIprUid = null) => {
  const uid = String(coilUid || "").trim().toLowerCase();
  if (!uid) return null;
  const exclude = Number(excludeIprUid);
  const [row] = await dbQuery(
    `SELECT r.ipr_uid FROM ${TABLE} r
     WHERE r.is_deleted = false
       AND r.type IN ('${IPR_TYPE.COIL}', '${IPR_TYPE.LOT}')
       AND COALESCE(r.stage, '') <> '${IPR_STAGE.STORE_OUT_DONE}'
       AND r.ipr_uid <> $2
       AND EXISTS (
         SELECT 1
         FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r.coils) = 'array' THEN r.coils ELSE '[]'::jsonb END) elem
         WHERE lower(elem->>'coil_no_uid') = $1
       )
     ORDER BY r.ipr_uid DESC LIMIT 1`,
    [uid, Number.isFinite(exclude) ? exclude : 0]
  );
  return row ?? null;
};

/** Parse source consume IPR id from auto-queued store-in remarks. */
export function parseConsumeIprUidFromAutoStoreInRemarks(remarks) {
  const s = String(remarks || "");
  if (!s.startsWith(AUTO_STORE_IN_FROM_CONSUME_PREFIX)) return null;
  const id = Number(s.slice(AUTO_STORE_IN_FROM_CONSUME_PREFIX.length));
  return Number.isFinite(id) && id > 0 ? id : null;
}

/** Pending store-in auto-created after partial consume (not yet received). */
export const findPendingAutoStoreInForConsume = async (consumeIprUid) => {
  const id = Number(consumeIprUid);
  if (!Number.isFinite(id)) return null;
  const [row] = await dbQuery(
    `SELECT ${SELECT_COLS} FROM ${TABLE} r
     WHERE r.is_deleted = false AND r.type = '${IPR_TYPE.RETURN}' AND r.approved = true
       AND r.stage = '${IPR_STAGE.PENDING_STORE_IN}' AND r.remarks = $1
     ORDER BY r.ipr_uid DESC LIMIT 1`,
    [autoStoreInFromConsumeRemarks(id)]
  );
  return row ? await summarizeRowAsync(row) : null;
};

const PENDING_STORE_IN_COIL_EXISTS = `EXISTS (
  SELECT 1 FROM jsonb_array_elements(r.coils) elem
  WHERE lower(elem->>'coil_no_uid') = $1
)`;

/**
 * Rejection rows wait in Store In Pending on the same row (no auto store-in child).
 * Only coils still out on the shop floor are pending — store / received coils are already held.
 */
export const REJECTION_STORE_IN_PENDING_SQL = `(r.type IN ('${IPR_TYPE.COIL}', '${IPR_TYPE.LOT}') AND r.stage = '${IPR_STAGE.PENDING_STORE_IN}')`;

/** Pending store-in queue row that already includes this coil. */
export const findPendingStoreInForCoil = async (coilUid) => {
  const uid = String(coilUid || "").trim().toLowerCase();
  if (!uid) return null;

  const [row] = await dbQuery(
    `SELECT ${SELECT_COLS} FROM ${TABLE} r
     WHERE r.is_deleted = false AND r.approved = true
       AND r.stage = '${IPR_STAGE.PENDING_STORE_IN}'
       AND (
         r.type IN ('${IPR_TYPE.CONSUME}', '${IPR_TYPE.RETURN}')
         OR (
           ${REJECTION_STORE_IN_PENDING_SQL}
           AND EXISTS (
             SELECT 1 FROM ${COIL_TABLE} cx
             WHERE LOWER(cx.coil_no_uid) = $1
               AND LOWER(COALESCE(cx.status, 'active')) = 'out'
               AND cx.out_uid IS NOT NULL
           )
         )
       )
       AND ${PENDING_STORE_IN_COIL_EXISTS}
     ORDER BY r.ipr_uid DESC LIMIT 1`,
    [uid]
  );
  return row ? summarizeRowAsync(row) : null;
};

function jsonArray(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const str = (v) => (v == null || v === "" ? null : String(v));

/**
 * DB coils JSON — minimum only:
 *   full / rejection: { coil_no_uid, qty }
 *   partial consume/return/reassign: { coil_no_uid, original_qty, remaining_qty }
 * consumed_qty / extras derived on read.
 */
export function slimCoilForStorage(c = {}) {
  if (!c?.coil_no_uid) return null;
  const original = c.original_qty != null ? num(c.original_qty) : num(c.qty);
  const remaining =
    c.remaining_qty != null
      ? num(c.remaining_qty)
      : c.consumed_qty != null
        ? Math.max(0, original - num(c.consumed_qty))
        : original;
  const out = { coil_no_uid: String(c.coil_no_uid) };
  // Keep JC/machine + out_uid snapshot — delete/unapprove must put coils back on shop floor.
  const pjobcardno = str(c.pjobcardno);
  const macname = str(c.macname);
  if (pjobcardno) out.pjobcardno = pjobcardno;
  if (macname) out.macname = macname;
  if (c.reassign === true) out.reassign = true;
  const outUid = c.out_uid != null && c.out_uid !== "" ? Number(c.out_uid) : null;
  if (Number.isFinite(outUid) && outUid > 0) out.out_uid = outUid;
  // No split — one qty is enough
  if (remaining === original) {
    if (original !== 0) out.qty = original;
    return out;
  }
  out.original_qty = original;
  out.remaining_qty = remaining;
  return out;
}

export function slimCoilsForStorage(coils) {
  return jsonArray(coils).map(slimCoilForStorage).filter(Boolean);
}

/** Target JC snapshot on reassign save — only macname, item_code, itemdcode, pjobcardno. */
export function slimReassignTargetForStorage(raw) {
  if (!raw || typeof raw !== "object") return null;
  const itemdcodeRaw = raw.itemdcode ?? raw.item_dcode;
  const itemdcode =
    itemdcodeRaw != null && itemdcodeRaw !== "" && Number.isFinite(Number(itemdcodeRaw))
      ? Number(itemdcodeRaw)
      : null;
  const out = {
    pjobcardno: str(raw.pjobcardno),
    macname: str(raw.macname),
    item_code: str(raw.item_code),
    itemdcode,
  };
  if (!out.pjobcardno && !out.item_code) return null;
  return out;
}

export function parseReassignTarget(raw) {
  if (!raw) return null;
  let obj = raw;
  if (typeof raw === "string") {
    try {
      obj = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  return slimReassignTargetForStorage(obj);
}

/** Reassign target — DB column `reassign_jc` (JSONB). */
export function parseReassignJc(raw) {
  if (raw != null && typeof raw === "object" && !Array.isArray(raw)) {
    return slimReassignTargetForStorage(raw);
  }
  if (typeof raw === "string") {
    const t = raw.trim();
    if (!t) return null;
    if (t.startsWith("{")) return parseReassignTarget(t);
    return slimReassignTargetForStorage({ pjobcardno: t });
  }
  return null;
}

export function reassignJcNo(raw) {
  return str(parseReassignJc(raw)?.pjobcardno);
}

/** Build target JC JSON on create/update when FE omitted FG/mac fields. */
export async function resolveReassignJcForWrite({ type, reassign_jc }) {
  if (normalizeType(type) !== IPR_TYPE.REASSIGN) return null;
  const fromFe = parseReassignJc(reassign_jc);
  if (fromFe?.pjobcardno && (fromFe.item_code || fromFe.macname)) return fromFe;

  const jc = reassignJcNo(reassign_jc);
  if (!jc) return null;
  const prod = await findProductionJcMetaByPjobcardnos([jc]);
  const hit = prod.get(productionJcMetaKey(jc));

  return slimReassignTargetForStorage({
    ...(fromFe || {}),
    pjobcardno: jc,
    macname: fromFe?.macname || hit?.macname,
    item_code: fromFe?.item_code || hit?.fg_item_code,
    itemdcode: fromFe?.itemdcode ?? hit?.itemdcode,
  });
}

function applyRegisterReassignRow(summarized, row) {
  if (summarized?.type !== IPR_TYPE.REASSIGN) return summarized;
  const tgt = parseReassignJc(row?.reassign_jc);
  if (!tgt) return summarized;

  return {
    ...summarized,
    reassign_jc: tgt,
    ...(tgt.item_code
      ? {
          fg_item_code: tgt.item_code ?? summarized.fg_item_code,
        }
      : {}),
  };
}

/** @deprecated proposed_coils column dropped — kept for FE payload fold-in only. */
export function slimProposedCoilsForStorage(coils) {
  return jsonArray(coils)
    .filter((c) => c && (c.coil_no_uid || c.from_coil_uid || c.temp_id) && num(c.qty) > 0)
    .map((c) => slimCoilForStorage({
      coil_no_uid: c.coil_no_uid || c.from_coil_uid,
      qty: c.qty,
      original_qty: c.qty,
      remaining_qty: c.qty,
    }))
    .filter(Boolean);
}

/** Attachments DB shape: string paths only. */
export function slimAttachmentsForStorage(attachments) {
  return jsonArray(attachments)
    .map((a) => {
      if (typeof a === "string") return a.trim();
      if (a && typeof a === "object") {
        return String(a.path || a.url || a.filename || a.name || "").trim();
      }
      return "";
    })
    .filter(Boolean);
}

export function normalizeCoils(coils) {
  return jsonArray(coils)
    .filter((c) => c?.coil_no_uid)
    .map((c) => {
      const original =
        c.original_qty != null ? num(c.original_qty) : c.qty != null ? num(c.qty) : 0;
      const remaining =
        c.remaining_qty != null
          ? num(c.remaining_qty)
          : c.consumed_qty != null
            ? Math.max(0, original - num(c.consumed_qty))
            : original;
      const consumed =
        c.consumed_qty != null ? num(c.consumed_qty) : Math.max(0, original - remaining);
      return {
        coil_no_uid: String(c.coil_no_uid),
        qty: original,
        original_qty: original,
        remaining_qty: remaining,
        consumed_qty: consumed,
        item_code: str(c.item_code),
        item_desc: str(c.item_desc),
        heat_no: str(c.heat_no),
        mrn_uid: str(c.mrn_uid),
        mrn_no: c.mrn_no ?? null,
        location_id: c.location_id ?? null,
        location_no: str(c.location_no),
        out_uid: c.out_uid ?? null,
        pjobcardno: str(c.pjobcardno),
        macname: str(c.macname),
        reassign: c.reassign === true,
        reassign_rm_item_code: str(c.reassign_rm_item_code),
        status: str(c.status),
        source: str(c.source),
        is_seed_scan: Boolean(c.is_seed_scan),
        store_in_qty: c.store_in_qty != null ? num(c.store_in_qty) : null,
        balance_in_store_in: c.balance_in_store_in === true,
        acc_code: str(c.acc_code),
        acc_name: str(c.acc_name),
        bill_no: str(c.bill_no),
        bill_dt: c.bill_dt ?? null,
      };
    });
}

export function normalizeProposedCoils(coils) {
  return jsonArray(coils)
    .filter((c) => c && (c.coil_no_uid || c.temp_id) && num(c.qty) > 0)
    .map((c, i) => ({
      temp_id: str(c.temp_id) || `proposed-${i + 1}`,
      coil_no_uid: str(c.coil_no_uid),
      qty: num(c.qty),
      item_code: str(c.item_code),
      item_desc: str(c.item_desc),
      heat_no: str(c.heat_no),
      mrn_uid: str(c.mrn_uid),
      mrn_no: c.mrn_no ?? null,
      from_coil_uid: str(c.from_coil_uid) || str(c.coil_no_uid),
    }));
}

async function loadCoilMetaByUids(uids = []) {
  const list = [...new Set(uids.map((u) => String(u || "").trim()).filter(Boolean))];
  if (!list.length) return new Map();
  const placeholders = list.map((_, i) => `$${i + 1}`).join(", ");
  const rows = await dbQuery(
    `SELECT
       c.coil_no_uid,
       c.mrn_uid,
       c.qty,
       c.location_id,
       c.out_uid,
       c.status,
       m.mrn_no,
       m.heat_no,
       m.item_code,
       m.item_desc,
       m.acc_code,
       m.acc_name,
       m.bill_no,
       m.bill_dt
     FROM ${COIL_TABLE} c
     LEFT JOIN ${MRN_TABLE} m ON m.uid = c.mrn_uid
     WHERE c.coil_no_uid IN (${placeholders})`,
    list
  );
  const map = new Map();
  for (const row of rows || []) {
    map.set(String(row.coil_no_uid).toLowerCase(), row);
  }
  return map;
}

function enrichCoilLine(line, meta) {
  if (!line) return line;
  if (!meta) return line;
  return {
    ...line,
    item_code: line.item_code || str(meta.item_code),
    item_desc: line.item_desc || str(meta.item_desc),
    heat_no: line.heat_no || str(meta.heat_no),
    mrn_uid: line.mrn_uid || str(meta.mrn_uid),
    mrn_no: line.mrn_no ?? meta.mrn_no ?? null,
    location_id: line.location_id ?? meta.location_id ?? null,
    out_uid: line.out_uid ?? meta.out_uid ?? null,
    status: line.status || str(meta.status),
    acc_code: line.acc_code ?? str(meta.acc_code),
    acc_name: line.acc_name || str(meta.acc_name),
    bill_no: line.bill_no || str(meta.bill_no),
    bill_dt: line.bill_dt ?? meta.bill_dt ?? null,
  };
}

async function enrichCoilsArrays(coils, proposed) {
  const uids = [
    ...normalizeCoils(coils).map((c) => c.coil_no_uid),
    ...normalizeProposedCoils(proposed).map((c) => c.coil_no_uid || c.from_coil_uid),
  ];
  const meta = await loadCoilMetaByUids(uids);
  const coilsOut = normalizeCoils(coils).map((c) =>
    enrichCoilLine(c, meta.get(String(c.coil_no_uid).toLowerCase()))
  );
  const proposedOut = normalizeProposedCoils(proposed).map((c) => {
    const key = String(c.coil_no_uid || c.from_coil_uid || "").toLowerCase();
    return enrichCoilLine(c, meta.get(key));
  });
  return { coils: coilsOut, proposed_coils: proposedOut };
}

const jcMetaKey = (jc) => String(jc || "").replace(/^JC[\s\-]*/i, "").trim().toUpperCase();

/** FG job card — reassign balance → target JC; else source / store-out JC. */
function iprFgJobCard(row, lines = [], reassignTargetByUid = null) {
  const coilLines = Array.isArray(lines) ? lines : [];
  const first = coilLines[0] || {};
  const type = resolveCanonicalType(row);
  const reassignNo = reassignJcNo(row.reassign_jc);
  const fromCoil = str(first.pjobcardno);
  const sourceJc =
    fromCoil && !(reassignNo && fromCoil.toUpperCase() === reassignNo.toUpperCase()) ? fromCoil : null;
  const useTargetFg =
    type === IPR_TYPE.REASSIGN ||
    hasReassignShopFloorBalance(coilLines, type) ||
    coilLines.some((c) => c.reassign === true);
  if (useTargetFg) {
    const uidKey = String(first.coil_no_uid || "").trim().toLowerCase();
    const target =
      reassignNo ||
      str(first.reassign_target_pjobcardno) ||
      (uidKey && reassignTargetByUid?.get(uidKey)) ||
      null;
    if (target) return target;
  }
  return sourceJc || fromCoil || null;
}

function mergeCoilLineJobCard(line, jcByUid) {
  if (!line?.coil_no_uid) return line;
  const hit = jcByUid?.get(String(line.coil_no_uid).trim().toLowerCase());
  if (!hit) return line;
  return {
    ...line,
    pjobcardno: str(line.pjobcardno) || hit.pjobcardno || null,
    macname: str(line.macname) || hit.macname || null,
  };
}

function reassignTargetByCoilUid(historyByUid) {
  const map = new Map();
  for (const [uid, hops] of historyByUid?.entries() || []) {
    const last = hops?.[hops.length - 1];
    const target = str(last?.target_jc);
    if (target) map.set(uid, target);
  }
  return map;
}

/** Prior approved reassign target for this coil (hops with ipr_uid < current). */
function priorReassignTargetJc(historyByUid, coilUid, iprUid) {
  const id = Number(iprUid);
  let target = null;
  for (const hop of historyByUid?.get(String(coilUid || "").trim().toLowerCase()) || []) {
    if (Number.isFinite(id) && Number(hop?.ipr_uid) >= id) continue;
    if (str(hop?.target_jc)) target = str(hop.target_jc);
  }
  return target;
}

/** Register list — JC, machine, FG, RM from Store Out Issue Request for the coil. */
function resolveIprRegisterFromIssue(lines, coilIssueByUid) {
  // Lot rejection: first coil may be a store coil never issued — use first line with Issue history.
  let first = lines[0] || {};
  let issue = null;
  for (const line of lines) {
    const uidKey = String(line?.coil_no_uid || "").trim().toLowerCase();
    const hit = uidKey ? coilIssueByUid?.get(uidKey) : null;
    if (hit) {
      first = line;
      issue = hit;
      break;
    }
  }
  if (!issue) return null;
  const reassignWire = str(first.reassign_rm_item_code);
  const out = {
    pjobcardno: str(issue.pjobcardno),
    macname: str(issue.macname),
    fg_item_code: issue.fg_item_code ?? null,
    fg_item_desc: issue.fg_item_desc ?? null,
  };
  if (reassignWire) {
    out.item_code = reassignWire;
    out.item_desc = str(first.item_desc) || issue.rm_item_desc || null;
  } else if (issue.rm_item_code) {
    out.item_code = issue.rm_item_code;
    out.item_desc = issue.rm_item_desc ?? null;
  }
  return out;
}

function slimCoilLineForApi(c, { detail = false } = {}) {
  if (!c?.coil_no_uid) return null;
  if (!detail) return { coil_no_uid: String(c.coil_no_uid) };
  return {
    coil_no_uid: String(c.coil_no_uid),
    qty: num(c.qty),
    original_qty: num(c.original_qty),
    remaining_qty: num(c.remaining_qty),
    consumed_qty: num(c.consumed_qty),
    item_code: c.item_code || null,
    item_desc: c.item_desc || null,
    heat_no: c.heat_no || null,
    mrn_uid: c.mrn_uid || null,
    mrn_no: c.mrn_no ?? null,
    location_id: c.location_id ?? null,
    location_no: c.location_no || null,
    out_uid: c.out_uid ?? null,
    pjobcardno: c.pjobcardno || null,
    macname: c.macname || null,
    reassign: c.reassign === true,
    status: c.status || null,
    source: c.source || null,
    is_seed_scan: Boolean(c.is_seed_scan),
  };
}

/**
 * API row — FE-ready.
 * mode "list"  = Register/Pending table (minimal).
 * mode "detail" = modal / receive / helper (full working fields, still trimmed).
 */
export function summarizeRow(row, { coils, mode = "detail" } = {}) {
  if (!row) return null;
  const type = resolveCanonicalType(row);
  const stage = resolveCanonicalStage(row);
  const request_type = typeToRequestType(type);
  const rejection_type = typeToRejectionType(type);
  const isReturn = type === IPR_TYPE.RETURN;
  const isConsume = type === IPR_TYPE.CONSUME || type === IPR_TYPE.REASSIGN;
  const isReject = isIprRejectionType(type);
  const reassignJcObj = parseReassignJc(row.reassign_jc);
  const isList = mode === "list";

  let lines = normalizeCoils(coils ?? row.coils);
  if (type === IPR_TYPE.REASSIGN) {
    lines = lines.map((c) => ({ ...c, reassign: true }));
  }

  const originalSum = lines.reduce((s, c) => s + num(c.original_qty), 0);
  const remainingSum = lines.reduce((s, c) => s + num(c.remaining_qty), 0);
  const consumedSum = lines.reduce((s, c) => s + num(c.consumed_qty), 0);
  const lineQtySum = lines.reduce((s, c) => s + num(c.qty), 0);
  const first = lines[0] || {};
  // Header mrn_uid may be null on older PE-created consumes; prefer stored header, else coil meta.
  const mrnFromCoils = [
    ...new Set(lines.map((c) => str(c.mrn_uid)).filter(Boolean)),
  ];
  const resolvedMrnUid = str(row.mrn_uid) || (mrnFromCoils.length ? mrnFromCoils.join(" | ") : null);
  // Auto store-in of a rejection's shop-floor coils — received coils stay held for that rejection.
  const sourceRejectionIprUid = isReturn ? parseRejectionIprUidFromAutoStoreInRemarks(row.remarks) : null;
  const balance_status = isReject || sourceRejectionIprUid
    ? "Rejected"
    : !isConsume
      ? null
      : remainingSum <= 0
        ? "Full"
        : type === IPR_TYPE.REASSIGN || hasReassignShopFloorBalance(lines, type)
          ? "Reassign"
          : "Balance";

  const reassignNo = reassignJcNo(reassignJcObj);
  // Lot rejection: store coil (no JC) can be first — take JC / machine from the first shop-floor line.
  const jcLine = lines.find((c) => str(c.pjobcardno) || str(c.source_pjobcardno)) || first;
  const fromCoil = str(jcLine.pjobcardno) || str(jcLine.source_pjobcardno);
  const sourceJc =
    fromCoil && !(reassignNo && fromCoil.toUpperCase() === reassignNo.toUpperCase())
      ? fromCoil
      : null;
  const sourceMac = str(jcLine.macname) || str(jcLine.source_macname) || null;

  const total_qty = isConsume
    ? originalSum
    : isReturn
      ? remainingSum
      : lineQtySum;
  // Rejected coils are not consumed — show their weight under Balance (same as leftover Balance rows).
  const balance_qty = isConsume || isReturn
    ? remainingSum
    : isReject
      ? total_qty
      : 0;
  const consumed_qty = isReturn
    ? Math.max(0, originalSum - remainingSum)
    : isConsume
      ? consumedSum
      : 0;

  const base = {
    ipr_uid: row.ipr_uid,
    type,
    reassign_jc: reassignJcObj,
    reason: row.reason ?? null,
    remarks: row.remarks ?? null,
    mrn_uid: resolvedMrnUid,
    coils: lines.map((c) => slimCoilLineForApi(c, { detail: !isList })).filter(Boolean),
    approved: row.approved === true,
    created_by: row.created_by ?? null,
    created_at: row.created_at ?? null,
    updated_by: row.updated_by ?? null,
    updated_at: row.updated_at ?? null,
    created_by_name: row.created_by_name || row.created_by || null,
    updated_by_name: row.updated_by_name || row.updated_by || null,
    approved_by: row.approved_by ?? null,
    approved_at: row.approved_at ?? null,
    approved_by_name: row.approved_by_name || row.approved_by || null,
    request_type,
    rejection_type,
    downstream: stage,
    seed_coil_uid: first.coil_no_uid || null,
    coil_count: lines.length,
    total_qty,
    consumed_qty,
    balance_qty,
    balance_status,
    source_rejection_ipr_uid: sourceRejectionIprUid,
    item_code: first.item_code || null,
    item_desc: first.item_desc || null,
    mrn_no: first.mrn_no ?? null,
    heat_no: first.heat_no || null,
    mrn_label: resolvedMrnUid,
    heat_label: first.heat_no || null,
    lot_label: type === IPR_TYPE.LOT ? resolvedMrnUid : null,
    pjobcardno: sourceJc,
    macname: sourceMac,
    source_out_uid: first.out_uid ?? null,
    acc_code: first.acc_code ?? null,
    acc_name: first.acc_name || null,
    bill_no: first.bill_no || null,
    bill_dt: first.bill_dt ?? null,
    fg_item_code: null,
    fg_item_desc: null,
    coil_label:
      lines.length === 1 ? first.coil_no_uid : lines.length > 1 ? `${lines.length} coils` : null,
  };

  if (isList) return base;

  // Detail — modal / receive / helper only
  return {
    ...base,
    previous_coils: lines.map((c) => slimCoilLineForApi(c, { detail: true })).filter(Boolean),
    attachments: [], // filled from `documents` (attachPathListRow)
    proposed_coils: lines
      .filter((c) => num(c.remaining_qty) > 0)
      .map((c) => ({
        coil_no_uid: c.coil_no_uid,
        from_coil_uid: c.coil_no_uid,
        qty: num(c.remaining_qty),
        item_code: c.item_code || null,
        item_desc: c.item_desc || null,
        heat_no: c.heat_no || null,
        mrn_uid: c.mrn_uid || null,
        mrn_no: c.mrn_no ?? null,
      })),
  };
}

export async function summarizeRowAsync(row, { mode = "detail" } = {}) {
  if (!row) return null;
  const { coils } = await enrichCoilsArrays(row.coils, []);
  const summarized = summarizeRow(row, { coils, mode });
  return attachPathListRow(IPR_MODULE, summarized, summarized.ipr_uid);
}

async function summarizeRowsAsync(rows = [], { mode = "detail" } = {}) {
  if (!rows?.length) return [];
  const base = await Promise.all(
    rows.map(async (raw) => {
      const { coils } = await enrichCoilsArrays(raw.coils, []);
      return summarizeRow(raw, { coils, mode });
    })
  );
  return attachPathListRows(IPR_MODULE, base, "ipr_uid");
}

function sqlRequestTypeFilter(filterValue) {
  const rt = normalizeRequestType(filterValue);
  if (rt === IPR_REQUEST_TYPE.STORE_IN) return `r.type = '${IPR_TYPE.RETURN}'`;
  if (rt === IPR_REQUEST_TYPE.CONSUME) {
    return `r.type IN ('${IPR_TYPE.CONSUME}', '${IPR_TYPE.REASSIGN}')`;
  }
  return `r.type IN ('${IPR_TYPE.COIL}', '${IPR_TYPE.LOT}')`;
}

export const findInProcessRequests = async (options = {}) => {
  const {
    filters = {},
    search,
    page = 1,
    limit = 100,
    includeAutoStoreInFromConsume = false,
    pendingStoreInQueue = false,
    listSurface = null,
    permission = {},
  } = options;
  const values = [];
  let i = 1;
  const conditions = ["r.is_deleted = false"];

  if (permission?.can_view_days > 0) {
    conditions.push(`r.created_at >= CURRENT_DATE - INTERVAL '${permission.can_view_days - 1} days'`);
  }

  if (pendingStoreInQueue) {
    conditions.push(
      `r.approved = true AND r.stage = '${IPR_STAGE.PENDING_STORE_IN}' AND (r.type IN ('${IPR_TYPE.CONSUME}', '${IPR_TYPE.RETURN}') OR ${REJECTION_STORE_IN_PENDING_SQL})`
    );
  } else if (!includeAutoStoreInFromConsume) {
    conditions.push(
      `NOT (r.type = '${IPR_TYPE.RETURN}' AND COALESCE(r.remarks, '') LIKE '${AUTO_STORE_IN_FROM_CONSUME_PREFIX}%')`
    );
  }

  if (filters.request_type && filters.request_type !== "all") {
    conditions.push(sqlRequestTypeFilter(filters.request_type));
  }
  if (filters.type && filters.type !== "all") {
    const t = String(filters.type).trim().toLowerCase();
    if (t === IPR_TYPE.RETURN || t === IPR_REQUEST_TYPE.STORE_IN) {
      // Pure store-in OR Update Coil Status leftover (consume + store-in balance).
      conditions.push(
        `(r.type = '${IPR_TYPE.RETURN}' OR (r.type = '${IPR_TYPE.CONSUME}' AND r.stage IN ('${IPR_STAGE.PENDING_STORE_IN}', '${IPR_STAGE.STORE_IN_DONE}')))`
      );
    } else if (t === IPR_TYPE.CONSUME) {
      // Full consume only — exclude leftover-return rows shown as Return in UI.
      conditions.push(
        `r.type = '${IPR_TYPE.CONSUME}' AND COALESCE(r.stage, '') NOT IN ('${IPR_STAGE.PENDING_STORE_IN}', '${IPR_STAGE.STORE_IN_DONE}')`
      );
    } else if (t === IPR_TYPE.REASSIGN) {
      conditions.push(
        `(r.type = '${IPR_TYPE.REASSIGN}' OR NULLIF(TRIM(COALESCE(r.reassign_jc->>'pjobcardno', '')), '') IS NOT NULL)`
      );
    } else {
      values.push(t);
      conditions.push(`r.type = $${i++}`);
    }
  }
  if (filters.approved !== undefined && filters.approved !== null && filters.approved !== "") {
    values.push(filters.approved === true || filters.approved === "true");
    conditions.push(`r.approved = $${i++}`);
  }
  if (filters.downstream || filters.stage) {
    values.push(String(filters.downstream || filters.stage));
    conditions.push(`r.stage = $${i++}`);
  }
  if (filters.from_date) {
    values.push(filters.from_date);
    conditions.push(`r.created_at >= $${i++}`);
  }
  if (filters.to_date) {
    values.push(filters.to_date);
    conditions.push(`r.created_at <= $${i++}`);
  }

  if (search) {
    values.push(`%${search}%`);
    const idx = i++;
    conditions.push(`(
      COALESCE(r.reason,'') ILIKE $${idx} OR
      COALESCE(r.remarks,'') ILIKE $${idx} OR
      COALESCE(r.mrn_uid,'') ILIKE $${idx} OR
      COALESCE(r.reassign_jc->>'pjobcardno','') ILIKE $${idx} OR
      COALESCE(r.reassign_jc->>'item_code','') ILIKE $${idx} OR
      COALESCE(r.reassign_jc::text,'') ILIKE $${idx} OR
      COALESCE(r.type,'') ILIKE $${idx} OR
      COALESCE(r.stage,'') ILIKE $${idx} OR
      COALESCE(r.created_by,'') ILIKE $${idx} OR
      COALESCE(r.coils::text,'') ILIKE $${idx} OR
      r.ipr_uid::text ILIKE $${idx}
    )`);
  }

  const where = `WHERE ${conditions.join(" AND ")}`;
  const countRes = await dbQuery(`SELECT COUNT(*) AS count FROM ${TABLE} r ${where}`, values);
  const total = Number(countRes[0]?.count || 0);
  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.min(1000, Math.max(1, Number(limit) || 100));
  const offset = (safePage - 1) * safeLimit;

  const rows = await dbQuery(
    `SELECT ${SELECT_COLS}
     FROM ${TABLE} r
     ${where}
     ORDER BY r.ipr_uid DESC
     LIMIT $${i++} OFFSET $${i}`,
    [...values, safeLimit, offset]
  );

  // One batched coil-meta load for the page (avoids N+1 per row).
  const pageRows = rows || [];
  const allUids = [];
  for (const r of pageRows) {
    for (const c of normalizeCoils(r.coils)) {
      if (c.coil_no_uid) allUids.push(c.coil_no_uid);
    }
  }
  const meta = await loadCoilMetaByUids(allUids);
  const mode = pendingStoreInQueue ? "detail" : "list";
  const isRegisterList = mode === "list";
  /** Pending tab queue — list rows only; skip Register FG/RM batch enrich. */
  const applyRegisterEnrich = isRegisterList && listSurface !== "pending";

  let irByCoil = new Map();
  let historyByUid = new Map();
  if (applyRegisterEnrich && allUids.length) {
    [irByCoil, historyByUid] = await Promise.all([
      findIssueRequestRegisterMetaByCoilUids(allUids),
      loadReassignHistoryByCoilUids(allUids),
    ]);
  }

  const enrichedRows = pageRows.map((r) => {
    const lines = normalizeCoils(r.coils).map((c) => {
      const key = String(c.coil_no_uid).toLowerCase();
      const mrnMeta = meta.get(key);
      return enrichCoilLine(c, mrnMeta);
    });
    return { row: r, lines, mrnMeta: meta.get(String(lines[0]?.coil_no_uid || "").toLowerCase()) };
  });

  let data = enrichedRows.map(({ row, lines }) => {
    const summarized = summarizeRow(row, { coils: lines, mode });
    if (!applyRegisterEnrich) return summarized;

    let merged = applyRegisterReassignRow(summarized, row);
    const fromIssue = resolveIprRegisterFromIssue(lines, irByCoil);
    if (fromIssue) {
      const prior =
        merged.type !== IPR_TYPE.REASSIGN
          ? priorReassignTargetJc(historyByUid, lines[0]?.coil_no_uid, row.ipr_uid)
          : null;
      const jc = prior || (merged.type !== IPR_TYPE.REASSIGN ? fromIssue.pjobcardno : null);
      merged = {
        ...merged,
        ...(jc ? { pjobcardno: jc } : {}),
        // No prior reassign → same as before (IR mac/FG). Prior → JC only; FG/mac from enrich below.
        ...(!prior && merged.type !== IPR_TYPE.REASSIGN && fromIssue.macname
          ? { macname: fromIssue.macname }
          : {}),
        ...(!prior && (fromIssue.fg_item_code || fromIssue.fg_item_desc)
          ? {
              fg_item_code: merged.fg_item_code ?? fromIssue.fg_item_code ?? null,
              fg_item_desc: merged.fg_item_desc ?? fromIssue.fg_item_desc ?? null,
            }
          : {}),
        ...(fromIssue.item_code
          ? {
              item_code: fromIssue.item_code,
              item_desc: fromIssue.item_desc ?? merged.item_desc,
            }
          : {}),
      };
    }
    return merged;
  });

  /** Register list — FG + machine from prdrunjc for the job card shown on the row (IR is fallback). */
  if (applyRegisterEnrich && data.length) {
    const registerDisplayJc = (row) => str(row.pjobcardno);
    const registerJcs = [...new Set(data.map(registerDisplayJc).filter(Boolean))];
    if (registerJcs.length) {
      const [irByJc, prodByJc] = await Promise.all([
        findIssueRequestRegisterMetaByPjobcardnos(registerJcs),
        findProductionJcMetaByPjobcardnos(registerJcs),
      ]);
      data = data.map((row) => {
        const jc = registerDisplayJc(row);
        if (!jc) return row;
        const key = productionJcMetaKey(jc);
        const hit = mergePendingJcDisplayMeta(prodByJc.get(key), irByJc.get(key));
        if (!hit.macname && !hit.fg_item_code && !hit.fg_item_desc) return row;
        return {
          ...row,
          ...(hit.macname ? { macname: hit.macname } : {}),
          ...(hit.fg_item_code || hit.fg_item_desc
            ? {
                fg_item_code: hit.fg_item_code ?? row.fg_item_code ?? null,
                fg_item_desc: hit.fg_item_desc ?? row.fg_item_desc ?? null,
              }
            : {}),
        };
      });
    }
  }

  if (applyRegisterEnrich && data.length) {
    const prodJcs = [
      ...new Set(
        data
          .filter(
            (r) =>
              r.type === IPR_TYPE.REASSIGN &&
              reassignJcNo(r.reassign_jc) &&
              !(r.fg_item_code || parseReassignJc(r.reassign_jc)?.item_code)
          )
          .map((r) => reassignJcNo(r.reassign_jc))
          .filter(Boolean)
      ),
    ];
    if (prodJcs.length) {
      const prodByJc = await findProductionJcMetaByPjobcardnos(prodJcs);
      for (let i = 0; i < data.length; i += 1) {
        const row = data[i];
        if (row.type !== IPR_TYPE.REASSIGN) continue;
        const jc = reassignJcNo(row.reassign_jc);
        if (!jc) continue;
        const hit = prodByJc.get(productionJcMetaKey(jc));
        if (!hit?.fg_item_code && !hit?.fg_item_desc) continue;
        const tgt = parseReassignJc(row.reassign_jc) || slimReassignTargetForStorage({ pjobcardno: jc });
        data[i] = {
          ...row,
          fg_item_code: row.fg_item_code || hit.fg_item_code,
          fg_item_desc: row.fg_item_desc || hit.fg_item_desc,
          reassign_jc: slimReassignTargetForStorage({
            ...(tgt || {}),
            pjobcardno: tgt?.pjobcardno || jc,
            item_code: tgt?.item_code || hit.fg_item_code,
            macname: tgt?.macname || hit.macname,
            itemdcode: tgt?.itemdcode ?? hit.itemdcode,
          }),
        };
      }
    }
  }

  /** Pending tab — FG/mac from JC; keep coil RM (do not overwrite from latest IR). */
  if (listSurface === "pending" && data.length) {
    const pendingDisplayJc = (row) => {
      if (row?.type === IPR_TYPE.REASSIGN && reassignJcNo(row.reassign_jc)) {
        return reassignJcNo(row.reassign_jc);
      }
      return str(row.pjobcardno);
    };
    const jcs = [...new Set(data.map(pendingDisplayJc).filter(Boolean))];
    if (jcs.length) {
      const [irPending, prodPending] = await Promise.all([
        findIssueRequestRegisterMetaByPjobcardnos(jcs),
        findProductionJcMetaByPjobcardnos(jcs),
      ]);
      data = data.map((row) => {
        const jc = pendingDisplayJc(row);
        if (!jc) return row;
        const key = productionJcMetaKey(jc);
        const hit = mergePendingJcDisplayMeta(prodPending.get(key), irPending.get(key));
        if (!hit.macname && !hit.fg_item_code && !hit.fg_item_desc) return row;
        return {
          ...row,
          pjobcardno: jc,
          ...(hit.macname ? { macname: hit.macname } : {}),
          ...(hit.fg_item_code || hit.fg_item_desc
            ? {
                fg_item_code: hit.fg_item_code ?? row.fg_item_code ?? null,
                fg_item_desc: hit.fg_item_desc ?? row.fg_item_desc ?? null,
              }
            : {}),
        };
      });
    }
  }

  return {
    data,
    total,
    page: safePage,
    limit: safeLimit,
    totalPages: Math.ceil(total / safeLimit),
  };
};

/**
 * Rejection hold clears coil.out_uid — fill shop-floor source (JC / machine / FG)
 * from the Issue Request store-out history when the IPR coil JSON lacks it.
 */
async function applyRejectionSourceFallback(rows = []) {
  const needs = rows.filter((r) => r && isIprRejectionType(r.type) && !r.pjobcardno && r.seed_coil_uid);
  if (!needs.length) return rows;
  const irByCoil = await findIssueRequestRegisterMetaByCoilUids(needs.map((r) => r.seed_coil_uid));
  return rows.map((r) => {
    if (!needs.includes(r)) return r;
    const hit = irByCoil.get(String(r.seed_coil_uid).trim().toLowerCase());
    if (!hit) return r;
    return {
      ...r,
      pjobcardno: str(hit.pjobcardno),
      macname: r.macname || str(hit.macname),
      fg_item_code: r.fg_item_code ?? hit.fg_item_code ?? null,
      fg_item_desc: r.fg_item_desc ?? hit.fg_item_desc ?? null,
    };
  });
}

export const findInProcessRequest = async (ipr_uid) => {
  const id = Number(ipr_uid);
  if (!Number.isFinite(id)) return null;
  const [row] = await dbQuery(
    `SELECT ${SELECT_COLS}
     FROM ${TABLE} r
     WHERE r.ipr_uid = $1 AND r.is_deleted = false
     LIMIT 1`,
    [id]
  );
  if (!row) return null;
  const [summarized] = await applyRejectionSourceFallback([await summarizeRowAsync(row)]);
  return summarized;
};

/** Distinct reasons used before, newest first — powers the reason suggest field. */
export const findInProcessReasons = async ({ search, request_type, type } = {}) => {
  const values = [];
  let i = 1;
  const conditions = ["r.is_deleted = false", "COALESCE(TRIM(r.reason), '') <> ''"];

  if (type && type !== "all") {
    values.push(String(type));
    conditions.push(`r.type = $${i++}`);
  } else if (request_type && request_type !== "all") {
    conditions.push(sqlRequestTypeFilter(request_type));
  }
  if (search) {
    values.push(`%${search}%`);
    conditions.push(`r.reason ILIKE $${i++}`);
  }

  return dbQuery(
    `SELECT TRIM(r.reason) AS reason,
            MAX(COALESCE(r.updated_at, r.created_at)) AS last_used_at
     FROM ${TABLE} r
     WHERE ${conditions.join(" AND ")}
     GROUP BY TRIM(r.reason)
     ORDER BY last_used_at DESC NULLS LAST
     LIMIT 100`,
    values
  );
};

const WRITABLE = [
  "type", "reassign_jc", "stage",
  "reason", "remarks", "mrn_uid",
  "coils",
  "approved", "approved_by", "approved_at",
  "created_by", "updated_by", "updated_at",
];
const JSON_COLS = new Set(["coils", "reassign_jc"]);
const STRIP_LEGACY_WRITE = [
  "request_type", "rejection_type", "lot_no", "mrn_no", "heat_no",
  "item_code", "item_desc", "seed_coil_uid", "scanned_coil_uids", "downstream",
  "previous_coils", "proposed_coils",
];

/** Map FE/legacy fields → canonical columns; slim JSON; never write dropped cols. */
function prepareWritablePayload(data = {}) {
  const rawCoils = data.coils;
  const out = { ...data };

  let type = normalizeType(out.type);
  if (!type && (out.request_type !== undefined || rawCoils !== undefined || out.rejection_type !== undefined)) {
    type = resolveTypeFromLegacy({
      request_type: out.request_type,
      rejection_type: out.rejection_type,
      coils: rawCoils,
    });
  }
  if (type) out.type = type;

  if (out.type === IPR_TYPE.REASSIGN) {
    if (out.reassign_jc !== undefined) {
      out.reassign_jc =
        out.reassign_jc === null || out.reassign_jc === ""
          ? null
          : parseReassignJc(out.reassign_jc) || null;
    }
  } else if (out.type && out.reassign_jc === undefined) {
    out.reassign_jc = null;
  }

  if (out.stage === undefined && out.downstream !== undefined) {
    out.stage = out.downstream;
  }

  // Fold proposed return lines into coils when FE still sends proposed_coils.
  if (out.coils === undefined && Array.isArray(data.proposed_coils) && data.proposed_coils.length) {
    out.coils = normalizeProposedCoils(data.proposed_coils).map((p) => ({
      coil_no_uid: p.coil_no_uid || p.from_coil_uid,
      qty: p.qty,
      original_qty: p.qty,
      remaining_qty: p.qty,
      consumed_qty: 0,
    }));
  }

  if (out.coils !== undefined) out.coils = slimCoilsForStorage(out.coils);
  delete out.attachments; // files are saved in `documents` (controller), never on the IPR row

  for (const key of STRIP_LEGACY_WRITE) delete out[key];
  return out;
}

export const insertInProcessRequest = async (data = {}) => {
  const prepared = prepareWritablePayload(data);
  const cols = [];
  const placeholders = [];
  const values = [];
  let i = 1;

  for (const key of WRITABLE) {
    if (prepared[key] === undefined) continue;
    cols.push(key);
    placeholders.push(JSON_COLS.has(key) ? `$${i++}::jsonb` : `$${i++}`);
    values.push(
      JSON_COLS.has(key)
        ? prepared[key] == null
          ? null
          : JSON.stringify(prepared[key])
        : prepared[key]
    );
  }

  const [row] = await dbQuery(
    `INSERT INTO ${TABLE} (${cols.join(", ")})
     VALUES (${placeholders.join(", ")})
     RETURNING *`,
    values
  );
  return row;
};

export const updateInProcessRequest = async (ipr_uid, fields = {}) => {
  const id = Number(ipr_uid);
  if (!Number.isFinite(id)) return null;

  const prepared = prepareWritablePayload(fields);
  const safe = {};
  for (const key of WRITABLE) {
    if (prepared[key] === undefined) continue;
    safe[key] = prepared[key];
  }
  if (!Object.keys(safe).length) return findInProcessRequest(id);

  const { setParts, values, nextIndex } = buildNaiveTimestampUpdateParts(safe, {
    jsonKeys: JSON_COLS,
  });
  values.push(id);
  const [row] = await dbQuery(
    `UPDATE ${TABLE} SET ${setParts.join(", ")}
     WHERE ipr_uid = $${nextIndex} AND is_deleted = false
     RETURNING *`,
    values
  );
  return row ?? null;
};

/**
 * Approved in-process rejections waiting in RM Rejection Pending (before Store Out).
 */
export const findInProcessRejectionsPendingRejection = async (options = {}) => {
  const { search, page = 1, limit = 100 } = options;
  const values = [];
  let i = 1;
  const conditions = [
    "r.is_deleted = false",
    "r.approved = true",
    `r.type IN ('${IPR_TYPE.COIL}', '${IPR_TYPE.LOT}')`,
    `r.stage = '${IPR_STAGE.PENDING_STORE_OUT}'`,
    `NOT EXISTS (
      SELECT 1 FROM ${REJECTION_TABLE} rej
      WHERE rej.is_deleted = false AND rej.ipr_uid = r.ipr_uid
    )`,
  ];

  if (search) {
    const term = `%${search}%`;
    values.push(term);
    const idx = i++;
    conditions.push(`(
      COALESCE(r.reason,'') ILIKE $${idx} OR
      COALESCE(r.remarks,'') ILIKE $${idx} OR
      COALESCE(r.mrn_uid,'') ILIKE $${idx} OR
      COALESCE(r.reassign_jc->>'pjobcardno','') ILIKE $${idx} OR
      COALESCE(r.reassign_jc::text,'') ILIKE $${idx} OR
      COALESCE(r.coils::text,'') ILIKE $${idx} OR
      r.ipr_uid::text ILIKE $${idx}
    )`);
  }

  const where = `WHERE ${conditions.join(" AND ")}`;
  const countRes = await dbQuery(`SELECT COUNT(*) AS count FROM ${TABLE} r ${where}`, values);
  const total = Number(countRes[0]?.count || 0);
  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.min(1000, Math.max(1, Number(limit) || 100));
  const offset = (safePage - 1) * safeLimit;

  const rows = await dbQuery(
    `SELECT r.*
     FROM ${TABLE} r
     ${where}
     ORDER BY r.ipr_uid DESC
     LIMIT $${i++} OFFSET $${i}`,
    [...values, safeLimit, offset]
  );

  const summarized = await applyRejectionSourceFallback(await summarizeRowsAsync(rows || []));
  const data = summarized.map((row) => {
    const coils = row?.coils || [];
    const mrnUidSet = new Set();
    const mrnSet = new Set();
    const heatSet = new Set();
    const itemSet = new Set();
    const itemDescSet = new Set();
    for (const c of coils) {
      if (c.mrn_uid) mrnUidSet.add(String(c.mrn_uid));
      if (c.mrn_no != null) mrnSet.add(String(c.mrn_no));
      if (c.heat_no) heatSet.add(c.heat_no);
      if (c.item_code) itemSet.add(c.item_code);
      if (c.item_desc) itemDescSet.add(c.item_desc);
    }
    const first = coils[0] || {};
    const mrn_uid = [...mrnUidSet].join(" | ") || row.mrn_uid || first.mrn_uid || null;
    const item_descs = [...itemDescSet].join(" | ") || first.item_desc || null;
    return {
      ipr_uid: row.ipr_uid,
      pending_source: "in_process",
      pending_type: row.rejection_type === "lot" ? "lot" : "coil",
      is_virtual_pending: true,
      qc_reject_uid: null,
      qc_check_uid: null,
      coil_no_uid: coils.length === 1 ? first.coil_no_uid : null,
      mrn_uid,
      mrn_uids: mrn_uid,
      mrn_no: first.mrn_no ?? null,
      mrn_refs: [...mrnSet].join(" | ") || null,
      heat_nos: [...heatSet].join(" | ") || first.heat_no || null,
      item_code: first.item_code || null,
      item_codes: [...itemSet].join(" | ") || first.item_code || null,
      item_desc: item_descs,
      item_descs,
      qty: row.total_qty ?? 0,
      total_qty: row.total_qty ?? 0,
      coil_count: row.coil_count ?? coils.length,
      reason: row.reason || null,
      failure_reason: row.reason || null,
      remarks: row.remarks || null,
      rejection_type: row.rejection_type || "coil",
      inspected_by: row.approved_by || row.created_by || null,
      inspected_by_name: row.approved_by || row.created_by || null,
      inspected_at: row.approved_at || row.created_at || null,
      approved: false,
      acc_code: row.acc_code ?? null,
      acc_name: row.acc_name || null,
      vendor_acc_code: row.acc_code ?? null,
      vendor_acc_name: row.acc_name || null,
      bill_no: row.bill_no || first.bill_no || null,
      bill_dt: row.bill_dt ?? first.bill_dt ?? null,
      pjobcardno: row.pjobcardno || null,
      macname: row.macname || null,
      fg_item_code: row.fg_item_code || null,
      source_out_uid: row.source_out_uid ?? null,
      coils,
    };
  });

  return { data, total, page: safePage, limit: safeLimit, totalPages: Math.ceil(total / safeLimit) };
};

export const softDeleteInProcessRequest = async (ipr_uid, deleted_by = null) => {
  const id = Number(ipr_uid);
  if (!Number.isFinite(id)) return;
  // Parent soft-delete must also deactivate linked documents (status = false).
  await deactivateModuleDocuments(IPR_MODULE, id);
  await dbQuery(
    `UPDATE ${TABLE}
     SET is_deleted = true, deleted_at = NOW(), deleted_by = $2
     WHERE ipr_uid = $1 AND is_deleted = false`,
    [id, deleted_by]
  );
};
