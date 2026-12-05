/** ERP sync via IMS. Live if NODE_ENV=production; else console. */
import config from "../../../../config/app/config.js";
import dbQuery from "../../../../config/db/db.js";
import logger from "../utils/logging/logger.js";
import { fetchFromIMS, fetchImsDataRaw } from "../../../ims/lib/services/ims.service.js";

const ADD = {
  mstproc: ["eng_process_master", "proccode"],
  mstmac: ["eng_machine_master", "maccode"],
};

/** Align PG sequence to ERP max before local INSERT. */
export async function prepareErpAdd(requestedData) {
  const cfg = ADD[requestedData];
  if (!cfg) return;
  const [table, col] = cfg;
  try {
    const rows = await fetchFromIMS(requestedData);
    let erpMax = 0;
    for (const r of rows) {
      const n = Number(r?.[col]);
      if (n > erpMax) erpMax = n;
    }
    const [seq] = await dbQuery(`SELECT pg_get_serial_sequence($1, $2) AS s`, [table, col]);
    if (seq?.s) await dbQuery(`SELECT setval($1::regclass, $2, true)`, [seq.s, erpMax]);
  } catch (e) {
    logger.error(`[erpSync] prepareErpAdd: ${e?.message || e}`);
  }
}

/** add/update/delete → ERP. */
export async function syncToErp(type, data = {}, requestedData = "mstproc") {
  const filter = { type };
  for (const [k, v] of Object.entries(data)) if (v != null && v !== "") filter[k] = v;

  if (config.node_env === "production") {
    const ok = Boolean((await fetchImsDataRaw(requestedData, filter))?.success);
    if (!ok) logger.error(`[erp] ${requestedData} ${type} fail`);
    return ok;
  } else {
    console.log(`[erp] ${requestedData} ${type}`, filter);
    return true;
  }
}

/** Next eng master PK = ERP last + 1. */
export async function nextErpMasterCode(requestedData) {
  const cfg = ADD[requestedData];
  if (!cfg) return null;
  await prepareErpAdd(requestedData);
  const [table, col] = cfg;
  const [seq] = await dbQuery(`SELECT pg_get_serial_sequence($1, $2) AS s`, [table, col]);
  if (!seq?.s) return null;
  const [row] = await dbQuery(`SELECT nextval($1::regclass)::int AS n`, [seq.s]);
  return Number(row?.n) > 0 ? Number(row.n) : null;
}

/** Fail hard if ERP sync fails (eng masters). */
export async function assertErpSync(type, data, requestedData) {
  const ok = await syncToErp(type, data, requestedData);
  if (!ok) throw Object.assign(new Error("ERP sync failed. Record was not saved."), { statusCode: 502 });
}
