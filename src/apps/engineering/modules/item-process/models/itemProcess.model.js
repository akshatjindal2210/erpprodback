import dbQuery, { withTransaction } from "../../../../../config/db/db.js";
import { ENGINEERING_TABLES as E, RMSTORE_TABLES as R } from "../../../../../config/db/dbTables.js";
import { getImsMapsSafe, canonicalCode } from "../../../../ims/lib/utils/erp-api/lookup/imsLookup.js";
import { resolveProductionSnapshot } from "../../../../rmstore/modules/production/utils/erpItems.js";
import { PROCESS_FLAGS, PROCESS_STAGE, flagsOf } from "../../process-master/models/processMaster.model.js";

/**
 * Item process — Prime / Finish process plans (eng_item_process).
 * Plan RM = column `rm_items` only (not inside process JSON).
 *
 *   HN006   → #1  type 1 (prime), item_dcode HN006
 *   HN006   → #2  type 2 (fg),    item_dcode HN006     ┐
 *   HN006TW → #3  type 2 (fg),    item_dcode HN006TW   ├ same basic steps (HN006 prime), then each its own Finish process
 *   HN006Y  → #4  type 2 (fg),    item_dcode HN006Y    ┘
 * `type` alone says prime / fg. An FG finds its prime by item, live from IMS (primitemdcode → type 1 row of that item).
 *
 * `process` JSON is the same shape for both types (see item_process.table.js), so a prime and its FG read as one.
 */
export const PROCESS_TYPE = { PRIME: 1, FG: 2 };
/** `type` value written in the `process` JSON. */
export const PROCESS_TYPE_KEY = { [PROCESS_TYPE.PRIME]: "prime", [PROCESS_TYPE.FG]: "fg" };

const IP = E.ITEM_PROCESS;

function httpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

const uniqNums = (list) => [...new Set((list || []).map(Number).filter((n) => Number.isFinite(n) && n > 0))];
/** [{ machine_id: 1 }, 2, { id: 3 }] → [1, 2, 3] (order kept, duplicates dropped). */
const idsOf = (list, key) => uniqNums((list || []).map((x) => x?.[key] ?? x?.id ?? x));

/* ─────────── One process in the JSON — change the shape only in these two functions ─────────── */

/** Form All pick (Default MC) → save as `all: true`, no machine ids. */
function wantsAllMc(p, proc) {
  if (!proc?.default_mc || !proc?.inhouse) return false;
  if (p?.all_mc === true || p?.all === true) return true;
  return (p?.machines || []).some((x) => String(x?.machine_id ?? x?.id ?? x).toLowerCase() === "all");
}

/** Read: `all: true` or Default MC + empty machines → All. */
function isStoredAllMc(line, proc) {
  return !!proc?.inhouse && (line?.all === true || (!!(proc?.default_mc) && !(line?.machines || []).length));
}

function mapMachine(mac) {
  return {
    machine_id: Number(mac.maccode),
    machine_label: `${mac.macno} — ${mac.macname}`,
    macname: mac.macname,
    macno: mac.macno,
    cavity: mac.cavity ?? null,
    maccycletime: Number(mac.maccycletime) || 0,
    setup_time: Number(mac.setup_time) || 0,
    day_min: mac.day_min != null && Number(mac.day_min) > 0 ? Number(mac.day_min) : null,
    plan_pct: mac.plan_pct != null ? Number(mac.plan_pct) : null,
  };
}

/** Normalize RM list → [{ rm_item_dcode, rm_item_code, rm_item_desc }] (legacy `rm: [id]` ok). */
function rmObjectsFrom(src) {
  const raw = Array.isArray(src?.rm_items)
    ? src.rm_items
    : Array.isArray(src?.rm)
      ? src.rm.map((d) => ({ rm_item_dcode: d }))
      : Array.isArray(src)
        ? src
        : [];
  return raw
    .map((r) => {
      const d = Number(r?.rm_item_dcode ?? r?.itemdcode ?? r);
      if (!(d > 0)) return null;
      return {
        rm_item_dcode: d,
        rm_item_code: r?.rm_item_code || r?.item_code || "",
        rm_item_desc: r?.rm_item_desc ?? r?.item_desc ?? null,
      };
    })
    .filter(Boolean);
}

/** eng plan RM. Form: `{ storeFallback: true }` → else Item RM Master. JC: default eng only. */
export async function planRmByPrimeItems(itemDcodes = [], _rmMap = null, { storeFallback = false } = {}) {
  const dcodes = uniqNums(itemDcodes);
  if (!dcodes.length) return new Map();
  const eng = await dbQuery(
    `SELECT item_dcode, rm_items FROM ${IP} WHERE type = ${PROCESS_TYPE.PRIME} AND item_dcode = ANY($1::int[]) AND is_deleted = false`,
    [dcodes]
  );
  const out = new Map((eng || []).map((r) => [Number(r.item_dcode), rmObjectsFrom({ rm_items: r.rm_items })]));
  if (!storeFallback) return out;
  const store = await dbQuery(
    `SELECT item_dcode, rm_items FROM ${R.MASTER_PRODUCTION} WHERE item_dcode = ANY($1::int[]) AND is_deleted = false`,
    [dcodes]
  );
  for (const r of store || []) {
    const d = Number(r.item_dcode);
    if (!(out.get(d) || []).length) out.set(d, rmObjectsFrom({ rm_items: r.rm_items }));
  }
  return out;
}

/** SAVE: process + machines only (RM = column `rm_items`). */
function toLine(p, proc) {
  const allMc = wantsAllMc(p, proc);
  const machines = !proc.inhouse || allMc ? [] : idsOf(p.machines, "machine_id");
  const line = { process: Number(p.process_id), machines };
  if (allMc) line.all = true;
  return line;
}

/** READ: JSON line → form/API process (RM stamped in loadStages). */
function fromLine(line, index, m) {
  const proc = m.procById.get(Number(line.process));
  const flags = flagsOf(proc);
  const allMc = isStoredAllMc(line, proc);
  const machines = allMc
    ? (m.macByProc.get(Number(line.process)) || []).map(mapMachine)
    : (line.machines || []).map((id) => {
        const mid = Number(id);
        const mac = m.macById.get(mid);
        return mac ? mapMachine(mac) : { machine_id: mid, machine_label: `Machine ${mid}` };
      });
  return {
    process_id: Number(line.process),
    process_name: proc?.procname || `Process ${line.process}`,
    process_order: index + 1,
    stage: Number(proc?.stage) || null,
    flags,
    ...flags,
    all_mc: allMc,
    machines,
    rm_items: [],
  };
}

/** Process + Machine Master for lines. `activeOnly` on save. */
async function loadMasters(lines, { activeOnly = false } = {}) {
  const active = activeOnly ? " AND is_deleted = false AND is_active = true" : "";
  const processIds = uniqNums(lines.map((l) => l.process));
  const machineIds = uniqNums(lines.flatMap((l) => l.machines || []));
  const procs = processIds.length
    ? await dbQuery(
        `SELECT proccode, procname, stage, ${PROCESS_FLAGS.join(", ")} FROM ${E.PROCESS_MASTER} WHERE proccode = ANY($1::int[])${active}`,
        [processIds]
      )
    : [];
  const procById = new Map(procs.map((p) => [Number(p.proccode), p]));
  const allProcessIds = uniqNums(lines.filter((l) => isStoredAllMc(l, procById.get(Number(l.process)))).map((l) => l.process));
  const [machines, allMachines] = await Promise.all([
    machineIds.length
      ? dbQuery(
          `SELECT maccode, macname, macno, macproccode, cavity, maccycletime, setup_time, day_min, plan_pct FROM ${E.MACHINE_MASTER} WHERE maccode = ANY($1::int[])${active}`,
          [machineIds]
        )
      : Promise.resolve([]),
    allProcessIds.length
      ? dbQuery(
          `SELECT maccode, macname, macno, macproccode, cavity, maccycletime, setup_time, day_min, plan_pct FROM ${E.MACHINE_MASTER}
           WHERE macproccode = ANY($1::int[])${active} ORDER BY macno, maccode`,
          [allProcessIds]
        )
      : Promise.resolve([]),
  ]);
  const macByProc = new Map();
  for (const mac of allMachines) {
    const pid = Number(mac.macproccode);
    if (!macByProc.has(pid)) macByProc.set(pid, []);
    macByProc.get(pid).push(mac);
  }
  const macById = new Map();
  for (const mac of [...machines, ...allMachines]) macById.set(Number(mac.maccode), mac);
  return { procById, macById, macByProc };
}

/** The `process` JSON stored on a row. Item is the row's item_dcode column. */
function buildProcessJson({ type, stages, connecting }) {
  const out = { type: PROCESS_TYPE_KEY[type], stages };
  const id = Number(connecting);
  if (id > 0) out.connecting = id;
  return out;
}

/**
 * SAVE: form `{ stages: [{ processes: [{ process_id, machines }] }] }` → JSON stages
 *   [{ stage: 1, processes: [toLine(…), …] }, …]   (RM not stored here — column `rm_items`)
 */
async function buildStages(processJson, type) {
  const formStages = (processJson?.stages || [])
    .map((st) => (st?.processes || []).filter((p) => Number(p?.process_id) > 0))
    .filter((list) => list.length);
  const formProcesses = formStages.flat();
  if (!formProcesses.length) throw httpError(400, "Add at least one process.");

  const m = await loadMasters(
    formProcesses.map((p) => ({
      process: Number(p.process_id),
      machines: idsOf(p.machines, "machine_id"),
      all: p.all_mc === true || p.all === true || (p.machines || []).some((x) => String(x?.machine_id ?? x?.id ?? x).toLowerCase() === "all"),
    })),
    { activeOnly: true }
  );

  const processIds = formProcesses.map((p) => Number(p.process_id));
  const dup = processIds.find((id, i) => processIds.indexOf(id) !== i);
  if (dup) throw httpError(400, `${m.procById.get(dup)?.procname || `Process ${dup}`} is added more than once.`);

  // Prime plan → only processes with "prime" ON; finish plan → only "fg" ON (Process Master)
  const isPrime = type === PROCESS_TYPE.PRIME;
  const needFlag = isPrime ? "prime" : "fg";

  return formStages.map((list, sIdx) => ({
    stage: sIdx + 1,
    processes: list.map((p) => {
      const proc = m.procById.get(Number(p.process_id));
      if (!proc) throw httpError(400, `Process ${p.process_id} not found in Process Master.`);
      if (!proc[needFlag]) throw httpError(400, `${proc.procname} is not a ${isPrime ? "Prime" : "finish"} process.`);
      // CONNECTIVITY only via Prime Connecting Stage — not inside stages
      if (Number(proc.stage) === PROCESS_STAGE.CONNECTIVITY) {
        throw httpError(400, `${proc.procname} is a connecting stage — pick it under Connecting Stage.`);
      }

      const line = toLine(p, proc);
      const where = `(Stage ${sIdx + 1})`;
      // Inhouse ON → All or ≥1 machine required.
      if (proc.inhouse) {
        if (line.all) {
          if (!(m.macByProc.get(Number(proc.proccode)) || []).length) {
            throw httpError(400, `No machines mapped to ${proc.procname} ${where}.`);
          }
        } else {
          if (!line.machines.length) throw httpError(400, `Select at least one machine for ${proc.procname} ${where}.`);
          for (const id of line.machines) {
            const mac = m.macById.get(id);
            if (!mac) throw httpError(400, `Machine ${id} not found in Machine Master.`);
            if (Number(mac.macproccode) !== Number(proc.proccode)) {
              throw httpError(400, `Machine ${mac.macname} is not a ${proc.procname} machine ${where}.`);
            }
          }
        }
      }
      return line;
    }),
  }));
}

/* ───────────────────────── Read ───────────────────────── */

/** IMS item master for a save / delete — refused when IMS is not reachable (prime / finish would be guessed wrong). */
async function imsItemMap() {
  const { itemMap } = await getImsMapsSafe();
  if (!itemMap?.size) throw httpError(503, "IMS item master is not available right now. Please try again.");
  return itemMap;
}

/** Prime item of an item from IMS (`primitemdcode`); an item without one is its own prime item. */
export async function resolvePrimeItemDcode(itemDcode) {
  const itemMap = await imsItemMap();
  return Number(itemMap.get(canonicalCode(itemDcode))?.primitemdcode) || Number(itemDcode);
}

/** Active primes of these items → Map item_dcode → id. `approvedOnly` false = master UI / FG prime block. */
export async function findPrimeIdsByItems(itemDcodes = [], { approvedOnly = true } = {}) {
  const dcodes = uniqNums(itemDcodes);
  if (!dcodes.length) return new Map();
  const approvedSql = approvedOnly ? " AND is_approved = true" : "";
  const rows = await dbQuery(
    `SELECT id, item_dcode FROM ${IP} WHERE type = ${PROCESS_TYPE.PRIME} AND item_dcode = ANY($1::int[]) AND is_deleted = false${approvedSql}`,
    [dcodes]
  );
  return new Map(rows.map((r) => [Number(r.item_dcode), Number(r.id)]));
}

/** Active rows of one type → [{ id, type, item_dcode, process, created_by, ... }]. */
export async function findPlans({ type, id = null, item_dcode = null, approvedOnly = false } = {}) {
  const conds = [`type = $1`, `is_deleted = false`];
  const values = [type];
  if (id != null) conds.push(`id = $${values.push(Number(id))}`);
  if (item_dcode != null) conds.push(`item_dcode = $${values.push(Number(item_dcode))}`);
  if (approvedOnly) conds.push(`is_approved = true`);
  return dbQuery(
    `SELECT id, type, item_dcode, process, rm_items, is_approved, approved_by, approved_at,
            created_by, created_at, updated_by, updated_at
     FROM ${IP} WHERE ${conds.join(" AND ")} ORDER BY id DESC`,
    values
  );
}

/** READ: plan id → stages. RM-wire processes get column `rm_items` (else legacy JSON RM). */
export async function loadStages(ids = []) {
  const result = new Map();
  const planIds = uniqNums(ids);
  if (!planIds.length) return result;

  const rows = await dbQuery(
    `SELECT id, process, rm_items, created_by, created_at, updated_by, updated_at FROM ${IP} WHERE id = ANY($1::int[])`,
    [planIds]
  );
  const m = await loadMasters(rows.flatMap((r) => [
    ...(r.process?.stages || []).flatMap((st) => st.processes || []),
    ...(Number(r.process?.connecting) > 0 ? [{ process: Number(r.process.connecting), machines: [] }] : []),
  ]));

  for (const r of rows) {
    const planRm = rmObjectsFrom({ rm_items: r.rm_items });
    const stages = (r.process?.stages || []).map((st) => ({
      stage_no: Number(st.stage),
      processes: (st.processes || []).map((line, i) => {
        const p = fromLine(line, i, m);
        if (!p.rm_wire) return p;
        return { ...p, rm_items: planRm.length ? planRm : rmObjectsFrom(line) };
      }),
    }));
    const connecting = Number(r.process?.connecting) || null;
    result.set(Number(r.id), {
      stages,
      connecting_process_id: connecting,
      connecting_process_name: connecting ? (m.procById.get(connecting)?.procname || null) : null,
      created_by: r.created_by,
      created_at: r.created_at,
      updated_by: r.updated_by,
      updated_at: r.updated_at,
    });
  }
  return result;
}

const softDelete = (client, id, user) =>
  client.query(`UPDATE ${IP} SET is_deleted = true, deleted_by = $2, deleted_at = NOW() WHERE id = $1 AND is_deleted = false`, [id, user]);

/**
 * Insert or update the active row of (type, item_dcode).
 * `allowUpdate: false` → create only (Add). Existing row → 409 (do not edit via /create).
 */
async function upsertPlan(client, { type, item_dcode, process, rm_items = [], user, allowUpdate = true }) {
  const { rows: found } = await client.query(
    `SELECT id FROM ${IP} WHERE type = $1 AND item_dcode = $2 AND is_deleted = false FOR UPDATE`,
    [type, item_dcode]
  );
  const json = JSON.stringify(process);
  const rmJson = JSON.stringify(Array.isArray(rm_items) ? rm_items : []);
  const insertRace = (err) => {
    if (err?.code === "23505") throw httpError(409, "This item was just saved by another request. Refresh and try again.");
    throw err;
  };
  if (found.length) {
    if (!allowUpdate) {
      throw httpError(409, "This item already has a process. Open Edit to change it.");
    }
    await client.query(
      `UPDATE ${IP}
       SET process = $2, rm_items = $3::jsonb, updated_by = $4, updated_at = NOW(),
           is_approved = false, approved_by = NULL, approved_at = NULL
       WHERE id = $1`,
      [found[0].id, json, rmJson, user]
    );
    return { id: Number(found[0].id), created: false };
  }
  if (allowUpdate) {
    throw httpError(404, "Process not found. Use Add to create it.");
  }
  const { rows } = await client.query(
    `INSERT INTO ${IP} (type, item_dcode, process, rm_items, created_by)
     VALUES ($1, $2, $3, $4::jsonb, $5) RETURNING id`,
    [type, item_dcode, json, rmJson, user]
  ).catch(insertRace);
  return { id: Number(rows[0].id), created: true };
}

/* ───────────────────────── Prime ───────────────────────── */

/** Insert / update the prime of a PRIME item. Plan `rm_items` required (Item RM Master shape). */
export async function savePrime({ item_dcode, processJson, rm_items, user, allowUpdate = true }) {
  const itemDcode = Number(item_dcode);
  if (!itemDcode) throw httpError(400, "Select a prime item.");
  if ((await resolvePrimeItemDcode(itemDcode)) !== itemDcode) {
    throw httpError(400, "This is a finish item — save its process in Finish Process Master.");
  }
  const snap = await resolveProductionSnapshot(itemDcode, rm_items ?? processJson?.rm_items ?? []);
  const stages = await buildStages(processJson, PROCESS_TYPE.PRIME);
  const connecting = Number(processJson?.connecting_process_id);
  if (!connecting) throw httpError(400, "Select a connecting stage.");
  const connectingProc = (await loadMasters([{ process: connecting, machines: [] }], { activeOnly: true })).procById.get(connecting);
  if (Number(connectingProc?.stage) !== PROCESS_STAGE.CONNECTIVITY) {
    throw httpError(400, `${connectingProc?.procname || "Process"} is not a connecting stage (need stage CONNECTIVITY).`);
  }
  if (stages.some((st) => (st.processes || []).some((p) => Number(p.process) === connecting))) {
    throw httpError(400, "Connecting process is already used in a stage.");
  }
  const process = buildProcessJson({ type: PROCESS_TYPE.PRIME, stages, connecting });
  return withTransaction((client) =>
    upsertPlan(client, {
      type: PROCESS_TYPE.PRIME,
      item_dcode: itemDcode,
      process,
      rm_items: snap.rm_items,
      user,
      allowUpdate,
    })
  );
}

/** Remove a prime. Blocked while any FG still stands on it (no prime → no FG). */
export async function deletePrime({ id, user }) {
  return withTransaction(async (client) => {
    const { rows: found } = await client.query(
      `SELECT id, item_dcode FROM ${IP} WHERE id = $1 AND type = ${PROCESS_TYPE.PRIME} AND is_deleted = false FOR UPDATE`,
      [id]
    );
    if (!found.length) throw httpError(404, "Prime process not found.");

    // FG rows whose item's prime item (IMS) is this prime's item
    const primeItem = Number(found[0].item_dcode);
    const { rows: fgRows } = await client.query(`SELECT item_dcode FROM ${IP} WHERE type = ${PROCESS_TYPE.FG} AND is_deleted = false`);
    const itemMap = await imsItemMap();
    const primeItemOf = (dcode) => Number(itemMap.get(canonicalCode(dcode))?.primitemdcode) || Number(dcode);
    const fg = fgRows.filter((r) => primeItemOf(r.item_dcode) === primeItem);
    if (fg.length) {
      const codes = fg.map((r) => itemMap.get(canonicalCode(r.item_dcode))?.item_code || r.item_dcode);
      throw httpError(409, `Finish process of ${codes.join(", ")} uses this prime. Delete their Finish process first.`);
    }
    await softDelete(client, id, user);
    return { id: Number(id) };
  });
}

/* ───────────────────────── FG ───────────────────────── */

/** Insert / update the finish item's own process on its prime item's prime (IMS PrimItemdcode, else itself). */
export async function saveFg({ item_dcode, processJson, user, allowUpdate = true }) {
  const itemDcode = Number(item_dcode);
  if (!itemDcode) throw httpError(400, "Select a finish item.");
  const primeItem = await resolvePrimeItemDcode(itemDcode);
  const [primePlan] = await findPlans({ type: PROCESS_TYPE.PRIME, item_dcode: primeItem });
  if (!primePlan) throw httpError(400, "Prime process not found for this item's prime item. Save it in Prime Process Master first.");
  if (!primePlan.is_approved) {
    throw httpError(400, "Prime process is pending approval. Approve it in Engineering → Prime Process Master first.");
  }

  // FG: END in Stage 1…n (e.g. Packing) OR separate End Stage (connecting) — not both.
  const stages = await buildStages(processJson, PROCESS_TYPE.FG);
  const stageProcIds = stages.flatMap((st) => (st.processes || []).map((p) => Number(p.process)));
  const stageMasters = await loadMasters(
    stageProcIds.map((id) => ({ process: id, machines: [] })),
    { activeOnly: true }
  );
  const hasEndInStages = stageProcIds.some(
    (id) => Number(stageMasters.procById.get(id)?.stage) === PROCESS_STAGE.END
  );

  let connecting = null;
  if (hasEndInStages) {
    connecting = null;
  } else {
    connecting = Number(processJson?.connecting_process_id);
    if (!connecting) throw httpError(400, "Select an end stage.");
    const connectingProc = (await loadMasters([{ process: connecting, machines: [] }], { activeOnly: true })).procById.get(connecting);
    if (!connectingProc?.fg) throw httpError(400, `${connectingProc?.procname || "Process"} is not a finish process.`);
    if (Number(connectingProc?.stage) !== PROCESS_STAGE.END) {
      throw httpError(400, "Select an end stage.");
    }
    if (stageProcIds.includes(connecting)) {
      throw httpError(400, "End process is already used in a stage.");
    }
  }

  const primeUsed = new Set([
    ...(primePlan.process?.stages || []).flatMap((st) => (st.processes || []).map((p) => Number(p.process))),
    ...(Number(primePlan.process?.connecting) > 0 ? [Number(primePlan.process.connecting)] : []),
  ]);
  if (stages.some((st) => (st.processes || []).some((p) => primeUsed.has(Number(p.process))))) {
    throw httpError(400, "Process already used on the prime plan.");
  }
  if (connecting && primeUsed.has(connecting)) {
    throw httpError(400, "Process already used on the prime plan.");
  }
  const process = buildProcessJson({ type: PROCESS_TYPE.FG, stages, connecting });
  /** FG keeps empty plan RM — inherits prime `rm_items` on read. */
  return withTransaction((client) =>
    upsertPlan(client, { type: PROCESS_TYPE.FG, item_dcode: itemDcode, process, rm_items: [], user, allowUpdate })
  );
}

/** Approve or revoke a plan row (Prime / Finish Process Master). */
export async function setPlanApproval({ type, id, approved, user }) {
  const planId = Number(id);
  if (!planId) throw httpError(400, "id is required.");
  const ok = approved === true;
  const [row] = await dbQuery(
    `UPDATE ${IP}
     SET is_approved = $3, approved_by = $4, approved_at = $5, updated_by = $6, updated_at = NOW()
     WHERE id = $1 AND type = $2 AND is_deleted = false
     RETURNING id`,
    [planId, type, ok, ok ? user : null, ok ? new Date() : null, user]
  );
  if (!row) throw httpError(404, "Process plan not found.");
  return { id: planId, is_approved: ok };
}

/** Delete a finish process. */
export async function deleteFg({ id, user }) {
  return withTransaction(async (client) => {
    const { rowCount } = await client.query(
      `UPDATE ${IP} SET is_deleted = true, deleted_by = $2, deleted_at = NOW()
       WHERE id = $1 AND type = ${PROCESS_TYPE.FG} AND is_deleted = false`,
      [id, user]
    );
    if (!rowCount) throw httpError(404, "Finish process not found.");
    return { id: Number(id) };
  });
}
