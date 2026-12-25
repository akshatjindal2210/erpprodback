/**
 * IPR Pending tab — reads the live `rmstore_in_process_shop_floor` table (kept current by DB triggers).
 * Returns the stored row (jc / machine / rjc / rmachine / out_uid) + item / heat / vendor from MRN and FG from the
 * displayed job card (`rjc` when reassigned, else `jc`). No computed reassign flags.
 */
import dbQuery from "../../../../../config/db/db.js";
import { RMSTORE_TABLES as T } from "../../../../../config/db/dbTables.js";
import { findIssueRequestRegisterMetaByPjobcardnos } from "../../issue-request/models/issueRequestJobCard.model.js";
import { findProductionJcMetaByPjobcardnos, mergePendingJcDisplayMeta, productionJcMetaKey } from "../../production/utils/erpItems.js";

const SF = T.IN_PROCESS_SHOP_FLOOR;
const COIL = T.COIL_TABLE;
const MRN = T.MRN;
const IPR = T.IN_PROCESS_REQUEST;

const str = (v) => (v == null || String(v).trim() === "" ? null : String(v).trim());

/**
 * Reassigned rows with no `rmachine` (the trigger only sees issue-request job cards) — take the production job card's
 * machine and store it. Sets `r.rmachine` on the given rows. Best effort: a failed lookup / update leaves them empty.
 */
export async function fillShopFloorReassignMachines(rows, prodByJc = null) {
  const missing = rows.filter((r) => str(r.rjc) && !str(r.rmachine));
  if (!missing.length) return;
  const byJc = prodByJc ?? (await findProductionJcMetaByPjobcardnos(missing.map((r) => r.rjc)));
  for (const r of missing) r.rmachine = str(byJc.get(productionJcMetaKey(r.rjc))?.macname);
  const fill = missing.filter((r) => r.rmachine);
  if (!fill.length) return;
  await dbQuery(
    `UPDATE ${SF} sf SET rmachine = v.mac
     FROM unnest($1::text[], $2::text[], $3::text[]) v(coilno, rjc, mac)
     WHERE sf.coilno = v.coilno AND sf.rjc = v.rjc AND NULLIF(TRIM(COALESCE(sf.rmachine, '')), '') IS NULL`,
    [fill.map((r) => r.coilno), fill.map((r) => r.rjc), fill.map((r) => r.rmachine)]
  ).catch(() => {});
}

export async function findPendingShopFloor({ search = "", page = 1, limit = 100 } = {}) {
  const values = [];
  // Coil still out but already queued in Store In Pending by an approved request — not pending work anymore.
  const conditions = [`NOT EXISTS (
    SELECT 1 FROM ${IPR} r
    WHERE r.isdel = false AND COALESCE(r.isapp, false) = true AND r.stage = 'pending_store_in'
      AND (r.coilno = sf.coilno OR r.coils @> jsonb_build_array(jsonb_build_object('coil_no_uid', sf.coilno)))
  )`];
  if (search) {
    values.push(`%${search}%`);
    conditions.push(`(
      sf.coilno ILIKE $1 OR COALESCE(sf.mrn_uid, '') ILIKE $1 OR COALESCE(m.mrn_no::text, '') ILIKE $1 OR
      COALESCE(m.item_code, '') ILIKE $1 OR COALESCE(m.item_desc, '') ILIKE $1 OR COALESCE(m.heat_no, '') ILIKE $1 OR
      COALESCE(sf.jc, '') ILIKE $1 OR COALESCE(sf.machine, '') ILIKE $1 OR
      COALESCE(sf.rjc, '') ILIKE $1 OR COALESCE(sf.rmachine, '') ILIKE $1
    )`);
  }
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const from = `FROM ${SF} sf LEFT JOIN ${MRN} m ON m.uid = sf.mrn_uid`;

  const [{ count }] = await dbQuery(`SELECT COUNT(*)::int AS count ${from} ${where}`, values);
  const total = Number(count || 0);
  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.min(1000, Math.max(1, Number(limit) || 100));

  const rows = await dbQuery(
    `SELECT sf.*, c.coil_uid, c.location_id, c.status,
            m.mrn_no, m.item_code, m.item_desc, m.acc_code, m.acc_name,
            COALESCE(NULLIF(TRIM(m.heat_no), ''), NULLIF(TRIM(m.coil_no), '')) AS heat_no
     ${from}
     LEFT JOIN LATERAL (
       SELECT c.coil_uid, c.location_id, c.status FROM ${COIL} c WHERE c.coil_no_uid = sf.coilno LIMIT 1
     ) c ON true
     ${where}
     ORDER BY sf.coilno ASC
     LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
    [...values, safeLimit, (safePage - 1) * safeLimit]
  );

  const displayJcs = [...new Set((rows || []).map((r) => str(r.rjc) || str(r.jc)).filter(Boolean))];
  const [irByJc, prodByJc] = displayJcs.length
    ? await Promise.all([
        findIssueRequestRegisterMetaByPjobcardnos(displayJcs),
        findProductionJcMetaByPjobcardnos(displayJcs),
      ])
    : [new Map(), new Map()];

  await fillShopFloorReassignMachines(rows || [], prodByJc);

  const data = (rows || []).map((r) => {
    const displayJc = str(r.rjc) || str(r.jc);
    const key = displayJc ? productionJcMetaKey(displayJc) : "";
    const meta = key ? mergePendingJcDisplayMeta(prodByJc.get(key), irByJc.get(key)) : null;
    const displayMac = (str(r.rjc) ? str(r.rmachine) : str(r.machine)) || str(meta?.macname);

    return {
      coil_uid: r.coil_uid ?? null,
      coil_no_uid: r.coilno,
      mrn_uid: r.mrn_uid ?? null,
      mrn_no: r.mrn_no ?? null,
      item_code: r.item_code ?? null,
      item_desc: r.item_desc ?? null,
      acc_code: r.acc_code ?? null,
      acc_name: r.acc_name ?? null,
      qty: r.qty != null ? Number(r.qty) : null,
      heat_no: r.heat_no ?? null,
      out_uid: r.out_uid ?? null,
      shop_floor_at: r.datec ?? null,
      status: r.status ?? "out",
      location_id: r.location_id ?? null,
      fg_item_code: meta?.fg_item_code ?? null,
      fg_item_desc: meta?.fg_item_desc ?? null,
      jc: str(r.jc),
      machine: str(r.machine),
      rjc: str(r.rjc),
      rmachine: str(r.rmachine),
      pjobcardno: displayJc,
      macname: displayMac,
    };
  });

  return { data, total, page: safePage, limit: safeLimit, totalPages: Math.ceil(total / safeLimit) };
}
