import dbQuery, { withTransaction } from "../../../../../config/db/db.js";
import { ENGINEERING_TABLES as E, PRODUCTION_TABLES as P } from "../../../../../config/db/dbTables.js";
import { JOB_CARD_STATUS_CODE } from "../../../../production/modules/jc/jobCard.config.js";
import { getImsMapsSafe, canonicalCode } from "../../../../ims/lib/utils/erp-api/lookup/imsLookup.js";
import { resolveProductionSnapshot } from "../../../../rmstore/modules/production/utils/erpItems.js";
import { PROCESS_FLAGS, PROCESS_STAGE, flagsOf } from "../../process-master/models/processMaster.model.js";
import { getAppConfigValue } from "../../../../core/configuration/models/appConfig.model.js";
import { ENGINEERING_APP_CONFIG_KEYS } from "../../../lib/config/app.config.js";

/** One row / item_dcode. API id = item_dcode. */
export const PROCESS_TYPE = { PRIME: 1, FG: 2 };
export const PROCESS_TYPE_KEY = { [PROCESS_TYPE.PRIME]: "prime", [PROCESS_TYPE.FG]: "fg" };

const IP = E.ITEM_PROCESS;
const processCol = (type) => (type === PROCESS_TYPE.PRIME ? "prime_process" : "finish_process");

/* ── Sections: approval in rm_approved / prime_approved / finish_approved; who did what in `audit` JSONB ── */

export const SECTION = { RM: "rm", PRIME: "prime", FINISH: "finish" };
const sectionOf = (type) => (type === PROCESS_TYPE.PRIME ? SECTION.PRIME : SECTION.FINISH);

/** Column holding this section's approval, e.g. "rm_approved". */
export function sectionApprovedSql(section) {
  if (!Object.values(SECTION).includes(section)) throw new Error(`Unknown section: ${section}`);
  return `${section}_approved`;
}

const HAS_RM_SQL = `(jsonb_typeof(rm_items) = 'array' AND jsonb_array_length(rm_items) > 0)`;
/** Outer status = row has a section and every saved section is approved. */
const OUTER_OK_SQL = `(
  (${HAS_RM_SQL} OR prime_process IS NOT NULL OR finish_process IS NOT NULL)
  AND (NOT ${HAS_RM_SQL} OR ${sectionApprovedSql(SECTION.RM)})
  AND (prime_process IS NULL OR ${sectionApprovedSql(SECTION.PRIME)})
  AND (finish_process IS NULL OR ${sectionApprovedSql(SECTION.FINISH)})
)`;

/** Recompute outer is_approved / approved_by / approved_at from the sections. */
export async function syncOuterApproval(client, item_dcode, user = null) {
  const sql = `UPDATE ${IP} SET
      approved_by = CASE WHEN NOT ${OUTER_OK_SQL} THEN NULL WHEN is_approved THEN approved_by ELSE $2 END,
      approved_at = CASE WHEN NOT ${OUTER_OK_SQL} THEN NULL WHEN is_approved THEN approved_at ELSE NOW() END,
      is_approved = ${OUTER_OK_SQL}
    WHERE item_dcode = $1`;
  return client ? client.query(sql, [Number(item_dcode), user]) : dbQuery(sql, [Number(item_dcode), user]);
}

/**
 * Change one section only (its *_approved column + its `audit` entry), then sync the outer status.
 * edit = true → updated_by/at (created_by/at set once when the section is new).
 * approved / approvedBy / approvedAt → that section's approval (edit without approval = pending).
 * audit.<section> = { created_by, created_at, updated_by, updated_at, approved_by, approved_at }
 */
export async function touchSection(client, item_dcode, section, opts = {}) {
  // Section write + outer sync always together (own transaction when the caller has none).
  if (!client) return withTransaction((c) => touchSection(c, item_dcode, section, opts));
  const { user = null, edit = true, approved = false, approvedBy = null, approvedAt = null } = opts;
  const sql = `UPDATE ${IP} SET ${sectionApprovedSql(section)} = $5::boolean,
    audit = jsonb_set(COALESCE(audit, '{}'::jsonb), ARRAY[$2::text],
      COALESCE(audit->$2::text, jsonb_build_object('created_by', $3::text, 'created_at', NOW()::timestamp))
      || CASE WHEN $4::boolean THEN jsonb_build_object('updated_by', $3::text, 'updated_at', NOW()::timestamp) ELSE '{}'::jsonb END
      || jsonb_build_object(
           'approved_by', CASE WHEN $5::boolean THEN COALESCE($6::text, $3::text) END,
           'approved_at', CASE WHEN $5::boolean THEN COALESCE($7::timestamp, NOW()::timestamp) END))
    WHERE item_dcode = $1`;
  const params = [Number(item_dcode), section, user, edit === true, approved === true, approvedBy, approvedAt];
  await client.query(sql, params);
  await syncOuterApproval(client, item_dcode, approvedBy || user);
}

function httpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

const uniqNums = (list) => [...new Set((list || []).map(Number).filter((n) => Number.isFinite(n) && n > 0))];
const idsOf = (list, key) => uniqNums((list || []).map((x) => x?.[key] ?? x?.id ?? x));

function wantsAllMc(p, proc) {
  if (!proc?.default_mc || !proc?.inhouse) return false;
  if (p?.all_mc === true || p?.all === true) return true;
  return (p?.machines || []).some((x) => String(x?.machine_id ?? x?.id ?? x).toLowerCase() === "all");
}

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

/** Item RM per prime item — `eng_item_process.rm_items` is the only source. */
export async function planRmByPrimeItems(itemDcodes = []) {
  const dcodes = uniqNums(itemDcodes);
  if (!dcodes.length) return new Map();
  const eng = await dbQuery(
    `SELECT item_dcode, rm_items FROM ${IP}
     WHERE item_dcode = ANY($1::int[]) AND is_deleted = false`,
    [dcodes]
  );
  return new Map((eng || []).map((r) => [Number(r.item_dcode), rmObjectsFrom({ rm_items: r.rm_items })]));
}

function toLine(p, proc) {
  const allMc = wantsAllMc(p, proc);
  const machines = !proc.inhouse || allMc ? [] : idsOf(p.machines, "machine_id");
  const line = { process: Number(p.process_id), machines };
  if (allMc) line.all = true;
  return line;
}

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

function buildProcessJson({ stages, connecting }) {
  const out = { stages };
  const id = Number(connecting);
  if (id > 0) out.connecting = id;
  return out;
}

/** Strip any leftover approval keys from process JSON (approval is row columns only). */
function cleanProcessJson(process) {
  if (process == null || typeof process !== "object") return process;
  const { is_approved: _a, approved_by: _b, approved_at: _c, ...rest } = process;
  return rest;
}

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

  // Each process once per plan. Setting `eng_repeat_mid_process` = true: a MID process may repeat in another stage
  // (never twice in the same stage; START / END stay once).
  const repeatMid = (await getAppConfigValue(ENGINEERING_APP_CONFIG_KEYS.REPEAT_MID_PROCESS)) === "true";
  const seen = new Set();
  formStages.forEach((list, sIdx) => {
    const inStage = new Set();
    for (const p of list) {
      const id = Number(p.process_id);
      const proc = m.procById.get(id);
      const name = proc?.procname || `Process ${id}`;
      if (inStage.has(id)) throw httpError(400, `${name} is added twice in Stage ${sIdx + 1}.`);
      const canRepeat = repeatMid && Number(proc?.stage) === PROCESS_STAGE.MID;
      if (seen.has(id) && !canRepeat) throw httpError(400, `${name} is added more than once.`);
      inStage.add(id);
      seen.add(id);
    }
  });

  const isPrime = type === PROCESS_TYPE.PRIME;
  const needFlag = isPrime ? "prime" : "fg";

  return formStages.map((list, sIdx) => ({
    stage: sIdx + 1,
    processes: list.map((p) => {
      const proc = m.procById.get(Number(p.process_id));
      if (!proc) throw httpError(400, `Process ${p.process_id} not found in Process Master.`);
      if (!proc[needFlag]) throw httpError(400, `${proc.procname} is not a ${isPrime ? "Prime" : "finish"} process.`);
      if (Number(proc.stage) === PROCESS_STAGE.CONNECTIVITY) {
        throw httpError(400, `${proc.procname} is a connecting stage — pick it under Connecting Stage.`);
      }

      const line = toLine(p, proc);
      const where = `(Stage ${sIdx + 1})`;
      if (proc.inhouse) {
        if (line.all) {
          if (!(m.macByProc.get(Number(proc.proccode)) || []).length) {
            throw httpError(400, `No machines mapped to ${proc.procname} ${where}.`);
          }
        } else {
          if (!line.machines.length) throw httpError(400, `Select at least one machine for ${proc.procname} ${where}.`);
          for (const mid of line.machines) {
            const mac = m.macById.get(mid);
            if (!mac) throw httpError(400, `Machine ${mid} not found in Machine Master.`);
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

async function imsItemMap() {
  const { itemMap } = await getImsMapsSafe();
  if (!itemMap?.size) throw httpError(503, "IMS item master is not available right now. Please try again.");
  return itemMap;
}

export async function resolvePrimeItemDcode(itemDcode) {
  const itemMap = await imsItemMap();
  return Number(itemMap.get(canonicalCode(itemDcode))?.primitemdcode) || Number(itemDcode);
}

/** Resolve finish plan item_dcode for entry route (direct item, else first FG under same prime). */
export async function resolveFinishPlanItemDcode(itemDcode) {
  const d = Number(itemDcode);
  if (!(d > 0)) return null;
  const [direct] = await findPlans({ type: PROCESS_TYPE.FG, item_dcode: d });
  if (direct) return d;

  const prime = await resolvePrimeItemDcode(d);
  const { itemMap } = await getImsMapsSafe();
  const candidates = new Set([Number(prime), d]);
  for (const [key, item] of itemMap || []) {
    const id = Number(key) || Number(item?.itemdcode);
    if (!(id > 0)) continue;
    const prim = Number(item?.primitemdcode) || id;
    if (prim === Number(prime)) candidates.add(id);
  }
  const rows = await dbQuery(
    `SELECT item_dcode FROM ${IP}
     WHERE is_deleted = false AND finish_process IS NOT NULL AND item_dcode = ANY($1::int[])
     ORDER BY CASE WHEN item_dcode = $2 THEN 0 ELSE 1 END, item_dcode`,
    [[...candidates], d]
  );
  return Number(rows?.[0]?.item_dcode) || null;
}

/** Map input item_dcode → prime item_dcode (IMS primitemdcode) when that prime has a plan. */
export async function findPrimeIdsByItems(itemDcodes = [], { approvedOnly = true } = {}) {
  const inputs = uniqNums(itemDcodes);
  if (!inputs.length) return new Map();

  const { itemMap } = await getImsMapsSafe();
  const inputToPrime = new Map();
  const primes = new Set();
  for (const d of inputs) {
    const prime = Number(itemMap?.get(canonicalCode(d))?.primitemdcode) || d;
    inputToPrime.set(d, prime);
    primes.add(prime);
  }

  const approvedSql = approvedOnly ? ` AND ${sectionApprovedSql(SECTION.PRIME)}` : "";
  const rows = await dbQuery(
    `SELECT item_dcode FROM ${IP}
     WHERE item_dcode = ANY($1::int[]) AND is_deleted = false AND prime_process IS NOT NULL${approvedSql}`,
    [[...primes]]
  );
  const have = new Set((rows || []).map((r) => Number(r.item_dcode)));

  const out = new Map();
  for (const [input, prime] of inputToPrime) {
    if (have.has(prime)) out.set(input, prime);
  }
  return out;
}

/** Approval + audit come from this type's own section (Prime → prime_approved + audit.prime, Finish → finish_*). */
function mapPlanRow(r, type) {
  const raw = type === PROCESS_TYPE.PRIME ? r.prime_process : r.finish_process;
  const section = sectionOf(type);
  const a = r.audit?.[section] || {};
  return {
    id: Number(r.item_dcode),
    type,
    item_dcode: Number(r.item_dcode),
    process: cleanProcessJson(raw),
    rm_items: r.rm_items,
    is_approved: r[`${section}_approved`] === true,
    approved_by: a.approved_by ?? null,
    approved_at: a.approved_at ?? null,
    created_by: a.created_by ?? r.created_by,
    created_at: a.created_at ?? r.created_at,
    updated_by: a.updated_by ?? r.updated_by,
    updated_at: a.updated_at ?? r.updated_at,
  };
}

const PLAN_COLS = `item_dcode, rm_items, prime_process, finish_process,
            rm_approved, prime_approved, finish_approved, audit,
            is_approved, approved_by, approved_at,
            created_by, created_at, updated_by, updated_at`;

export async function findPlans({ type, id = null, item_dcode = null, approvedOnly = false } = {}) {
  const col = processCol(type);
  const conds = [`is_deleted = false`, `${col} IS NOT NULL`];
  const values = [];
  if (id != null) conds.push(`item_dcode = $${values.push(Number(id))}`);
  if (item_dcode != null) conds.push(`item_dcode = $${values.push(Number(item_dcode))}`);
  if (approvedOnly) conds.push(sectionApprovedSql(sectionOf(type)));
  const rows = await dbQuery(
    `SELECT ${PLAN_COLS}
     FROM ${IP} WHERE ${conds.join(" AND ")} ORDER BY item_dcode DESC`,
    values
  );
  return (rows || []).map((r) => mapPlanRow(r, type));
}

/** Eng row by item_dcode (RM-only rows included). */
export async function getEngRow(item_dcode) {
  const d = Number(item_dcode);
  if (!(d > 0)) return null;
  const [row] = await dbQuery(
    `SELECT ${PLAN_COLS}
     FROM ${IP} WHERE item_dcode = $1 AND is_deleted = false`,
    [d]
  );
  return row || null;
}

export async function listMasterRows(type) {
  if (type === PROCESS_TYPE.FG) return findPlans({ type });

  const rows = await dbQuery(
    `SELECT ${PLAN_COLS}
     FROM ${IP} WHERE is_deleted = false ORDER BY item_dcode DESC`
  );
  const { itemMap } = await getImsMapsSafe();
  return (rows || [])
    .filter((r) => {
      const d = Number(r.item_dcode);
      const prim = Number(itemMap?.get(canonicalCode(d))?.primitemdcode) || d;
      return prim === d;
    })
    .map((r) => mapPlanRow(r, PROCESS_TYPE.PRIME));
}

export async function loadStages(itemDcodes = [], type = PROCESS_TYPE.PRIME) {
  const result = new Map();
  const dcodes = uniqNums(itemDcodes);
  if (!dcodes.length) return result;
  const col = processCol(type);

  const rows = await dbQuery(
    `SELECT item_dcode, ${col} AS process, rm_items, created_by, created_at, updated_by, updated_at
     FROM ${IP} WHERE item_dcode = ANY($1::int[]) AND is_deleted = false AND ${col} IS NOT NULL`,
    [dcodes]
  );
  const m = await loadMasters(
    (rows || []).flatMap((r) => [
      ...(r.process?.stages || []).flatMap((st) => st.processes || []),
      ...(Number(r.process?.connecting) > 0 ? [{ process: Number(r.process.connecting), machines: [] }] : []),
    ])
  );

  for (const r of rows || []) {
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
    result.set(Number(r.item_dcode), {
      stages,
      connecting_process_id: connecting,
      connecting_process_name: connecting ? m.procById.get(connecting)?.procname || null : null,
      created_by: r.created_by,
      created_at: r.created_at,
      updated_by: r.updated_by,
      updated_at: r.updated_at,
    });
  }
  return result;
}

function hasPlan(row, type) {
  return type === PROCESS_TYPE.PRIME ? row?.prime_process != null : row?.finish_process != null;
}

/** Save the process, then mark only this section (Prime / Finish) as edited + pending. */
async function upsertPlan(client, args) {
  const out = await upsertPlanRow(client, args);
  await touchSection(client, args.item_dcode, sectionOf(args.type), { user: args.user });
  return out;
}

async function upsertPlanRow(client, { type, item_dcode, process, rm_items = [], user, allowUpdate = true }) {
  const { rows: found } = await client.query(
    `SELECT item_dcode, rm_items, prime_process, finish_process, is_deleted
     FROM ${IP} WHERE item_dcode = $1 FOR UPDATE`,
    [item_dcode]
  );
  const json = JSON.stringify(cleanProcessJson(process));
  const rmJson = JSON.stringify(Array.isArray(rm_items) ? rm_items : []);
  const row = found[0] || null;
  const alive = row && row.is_deleted !== true;
  const already = alive && hasPlan(row, type);

  const insertRace = (err) => {
    if (err?.code === "23505") throw httpError(409, "This item was just saved by another request. Refresh and try again.");
    throw err;
  };

  // Existing process: Edit may replace it. Add never overwrites (any role).
  if (already) {
    if (!allowUpdate) {
      throw httpError(409, type === PROCESS_TYPE.PRIME ? "Prime already exists." : "Finish already exists.");
    }
    if (type === PROCESS_TYPE.PRIME) {
      await client.query(
        `UPDATE ${IP}
         SET prime_process = $2::jsonb, rm_items = $3::jsonb,
             updated_by = $4, updated_at = NOW(),
             is_approved = false, approved_by = NULL, approved_at = NULL
         WHERE item_dcode = $1`,
        [item_dcode, json, rmJson, user]
      );
    } else {
      await client.query(
        `UPDATE ${IP}
         SET finish_process = $2::jsonb,
             updated_by = $3, updated_at = NOW(),
             is_approved = false, approved_by = NULL, approved_at = NULL
         WHERE item_dcode = $1`,
        [item_dcode, json, user]
      );
    }
    return { id: Number(item_dcode), created: false };
  }

  // No process yet: Add fills only the blank process column (existing RM stays untouched).
  if (allowUpdate && !(row && alive)) throw httpError(404, "Process not found. Use Add to create it.");

  if (row) {
    if (type === PROCESS_TYPE.PRIME) {
      const keepRm = rmObjectsFrom({ rm_items: row.rm_items }).length > 0;
      // Add + existing RM: write prime_process only (never update RM).
      if (!allowUpdate && keepRm) {
        const { rowCount } = await client.query(
          `UPDATE ${IP}
           SET prime_process = $2::jsonb,
               is_deleted = false, deleted_by = NULL, deleted_at = NULL,
               created_by = COALESCE(created_by, $3),
               updated_by = $3, updated_at = NOW(),
               is_approved = false, approved_by = NULL, approved_at = NULL
           WHERE item_dcode = $1 AND prime_process IS NULL`,
          [item_dcode, json, user]
        );
        if (!rowCount) throw httpError(409, "Prime already exists.");
      } else {
        await client.query(
          `UPDATE ${IP}
           SET prime_process = $2::jsonb, rm_items = $3::jsonb,
               is_deleted = false, deleted_by = NULL, deleted_at = NULL,
               created_by = COALESCE(created_by, $4),
               updated_by = $4, updated_at = NOW(),
               is_approved = false, approved_by = NULL, approved_at = NULL
           WHERE item_dcode = $1`,
          [item_dcode, json, rmJson, user]
        );
      }
    } else if (!allowUpdate) {
      const { rowCount } = await client.query(
        `UPDATE ${IP}
         SET finish_process = $2::jsonb,
             is_deleted = false, deleted_by = NULL, deleted_at = NULL,
             created_by = COALESCE(created_by, $3),
             updated_by = $3, updated_at = NOW(),
             is_approved = false, approved_by = NULL, approved_at = NULL
         WHERE item_dcode = $1 AND finish_process IS NULL`,
        [item_dcode, json, user]
      );
      if (!rowCount) throw httpError(409, "Finish already exists.");
    } else {
      await client.query(
        `UPDATE ${IP}
         SET finish_process = $2::jsonb,
             is_deleted = false, deleted_by = NULL, deleted_at = NULL,
             created_by = COALESCE(created_by, $3),
             updated_by = $3, updated_at = NOW(),
             is_approved = false, approved_by = NULL, approved_at = NULL
         WHERE item_dcode = $1`,
        [item_dcode, json, user]
      );
    }
    return { id: Number(item_dcode), created: true };
  }

  if (type === PROCESS_TYPE.PRIME) {
    await client
      .query(
        `INSERT INTO ${IP} (item_dcode, rm_items, prime_process, finish_process, created_by)
         VALUES ($1, $2::jsonb, $3::jsonb, NULL, $4)`,
        [item_dcode, rmJson, json, user]
      )
      .catch(insertRace);
  } else {
    await client
      .query(
        `INSERT INTO ${IP} (item_dcode, rm_items, prime_process, finish_process, created_by)
         VALUES ($1, '[]'::jsonb, NULL, $2::jsonb, $3)`,
        [item_dcode, json, user]
      )
      .catch(insertRace);
  }
  return { id: Number(item_dcode), created: true };
}

export async function savePrime({ item_dcode, processJson, rm_items, user, allowUpdate = true }) {
  const itemDcode = Number(item_dcode);
  if (!itemDcode) throw httpError(400, "Select a prime item.");
  if ((await resolvePrimeItemDcode(itemDcode)) !== itemDcode) {
    throw httpError(400, "This is a finish item — save its process in Finish Process Master.");
  }
  // Existing RM is never updated (any role / Add or Edit): only a blank RM is taken from the request.
  const engRow = await getEngRow(itemDcode);
  const existingRm = rmObjectsFrom({ rm_items: engRow?.rm_items });
  // First prime process on an RM-only row needs that RM approved first.
  if (existingRm.length && engRow?.prime_process == null && engRow?.rm_approved !== true) {
    throw httpError(400, "RM is pending approval. Approve it in Item RM Master first.");
  }
  const snap = existingRm.length
    ? { rm_items: existingRm }
    : await resolveProductionSnapshot(itemDcode, rm_items ?? processJson?.rm_items ?? []);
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
  const process = buildProcessJson({ stages, connecting });
  return withTransaction(async (client) => {
    const out = await upsertPlan(client, {
      type: PROCESS_TYPE.PRIME,
      item_dcode: itemDcode,
      process,
      rm_items: snap.rm_items,
      user,
      allowUpdate,
    });
    // RM was blank and came with this save → its own section (pending; approve it in Item RM Master).
    if (!existingRm.length && rmObjectsFrom({ rm_items: snap.rm_items }).length) {
      await touchSection(client, itemDcode, SECTION.RM, { user });
    }
    return out;
  });
}

export async function deletePrime({ id, user }) {
  const itemDcode = Number(id);
  return withTransaction(async (client) => {
    const { rows: found } = await client.query(
      `SELECT prime_process, rm_items FROM ${IP} WHERE item_dcode = $1 AND is_deleted = false FOR UPDATE`,
      [itemDcode]
    );
    if (!found.length) throw httpError(404, "Prime process not found.");

    // RM-only row (no process yet): soft-delete the mapping.
    if (found[0].prime_process == null) {
      await client.query(
        `UPDATE ${IP}
         SET is_deleted = true, deleted_by = $2, deleted_at = NOW(),
             prime_process = NULL, finish_process = NULL, rm_items = '[]'::jsonb, audit = '{}'::jsonb,
             rm_approved = false, prime_approved = false, finish_approved = false,
             is_approved = false, approved_by = NULL, approved_at = NULL
         WHERE item_dcode = $1 AND is_deleted = false`,
        [itemDcode, user]
      );
      return { id: itemDcode };
    }

    // A prime with an open Job Card (not Complete) is in use — it cannot be deleted.
    const { rows: openJc } = await client.query(
      `SELECT pjobcardno FROM ${P.JC}
       WHERE itemdcode = $1 AND is_deleted = false AND status_code <> $2
       ORDER BY docno LIMIT 5`,
      [itemDcode, JOB_CARD_STATUS_CODE.COMPLETE]
    );
    if (openJc.length) {
      throw httpError(409, `Job Card ${openJc.map((r) => r.pjobcardno).join(", ")} is still open for this item.`);
    }

    // Deleting the prime removes everything under it: its RM, its prime process and the
    // Finish process of every finish item that uses this prime.
    const { rows: fgRows } = await client.query(
      `SELECT item_dcode FROM ${IP} WHERE is_deleted = false AND finish_process IS NOT NULL`
    );
    const itemMap = await imsItemMap();
    const primeItemOf = (dcode) => Number(itemMap.get(canonicalCode(dcode))?.primitemdcode) || Number(dcode);
    const fgIds = (fgRows || []).map((r) => Number(r.item_dcode)).filter((d) => primeItemOf(d) === itemDcode);

    await client.query(
      `UPDATE ${IP}
       SET is_deleted = true, deleted_by = $2, deleted_at = NOW(),
           prime_process = NULL, finish_process = NULL, rm_items = '[]'::jsonb, audit = '{}'::jsonb,
             rm_approved = false, prime_approved = false, finish_approved = false,
           is_approved = false, approved_by = NULL, approved_at = NULL
       WHERE item_dcode = ANY($1::int[]) AND is_deleted = false`,
      [[...new Set([itemDcode, ...fgIds])], user]
    );
    return { id: itemDcode };
  });
}

export async function saveFg({ item_dcode, processJson, user, allowUpdate = true }) {
  const itemDcode = Number(item_dcode);
  if (!itemDcode) throw httpError(400, "Select a finish item.");
  const primeItem = await resolvePrimeItemDcode(itemDcode);
  const [primePlan] = await findPlans({ type: PROCESS_TYPE.PRIME, item_dcode: primeItem });
  if (!primePlan) throw httpError(400, "Prime process not found for this item's prime item. Save it in Prime Process Master first.");
  if (!primePlan.is_approved) {
    throw httpError(400, "Prime process is pending approval. Approve it in Engineering → Prime Process Master first.");
  }

  const stages = await buildStages(processJson, PROCESS_TYPE.FG);
  const stageProcIds = stages.flatMap((st) => (st.processes || []).map((p) => Number(p.process)));
  const stageMasters = await loadMasters(
    stageProcIds.map((pid) => ({ process: pid, machines: [] })),
    { activeOnly: true }
  );
  const hasEndInStages = stageProcIds.some(
    (pid) => Number(stageMasters.procById.get(pid)?.stage) === PROCESS_STAGE.END
  );

  let connecting = null;
  if (!hasEndInStages) {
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
  const process = buildProcessJson({ stages, connecting });
  return withTransaction((client) =>
    upsertPlan(client, { type: PROCESS_TYPE.FG, item_dcode: itemDcode, process, rm_items: [], user, allowUpdate })
  );
}

export async function setPlanApproval({ type, id, approved, user }) {
  const itemDcode = Number(id);
  if (!itemDcode) throw httpError(400, "id is required.");
  const ok = approved === true;
  const col = processCol(type);
  const [row] = await dbQuery(
    `SELECT item_dcode FROM ${IP} WHERE item_dcode = $1 AND is_deleted = false AND ${col} IS NOT NULL`,
    [itemDcode]
  );
  if (!row) throw httpError(404, "Process plan not found.");
  // Only this section's approval changes; RM / the other process keep theirs.
  await touchSection(null, itemDcode, sectionOf(type), { user, edit: false, approved: ok, approvedBy: user });
  return { id: itemDcode, is_approved: ok };
}

export async function deleteFg({ id, user }) {
  const itemDcode = Number(id);
  return withTransaction(async (client) => {
    const { rows: found } = await client.query(
      `SELECT item_dcode, prime_process FROM ${IP}
       WHERE item_dcode = $1 AND is_deleted = false AND finish_process IS NOT NULL FOR UPDATE`,
      [itemDcode]
    );
    if (!found.length) throw httpError(404, "Finish process not found.");

    if (found[0].prime_process != null) {
      // Only the Finish section goes; Prime / RM keep their approval.
      await client.query(
        `UPDATE ${IP}
         SET finish_process = NULL, audit = COALESCE(audit, '{}'::jsonb) - 'finish', finish_approved = false,
             updated_by = $2, updated_at = NOW()
         WHERE item_dcode = $1`,
        [itemDcode, user]
      );
      await syncOuterApproval(client, itemDcode, user);
    } else {
      await client.query(
        `UPDATE ${IP}
         SET is_deleted = true, deleted_by = $2, deleted_at = NOW(), finish_process = NULL, audit = '{}'::jsonb,
             rm_approved = false, prime_approved = false, finish_approved = false,
             is_approved = false, approved_by = NULL, approved_at = NULL
         WHERE item_dcode = $1 AND is_deleted = false`,
        [itemDcode, user]
      );
    }
    return { id: itemDcode };
  });
}
