import dbQuery, { withTransaction } from "../../../../../config/db/db.js";
import { PRODUCTION_TABLES as T, ENGINEERING_TABLES as E, IMS_TABLES } from "../../../../../config/db/dbTables.js";
import { findPrimeIdsByItems, loadStages, PROCESS_TYPE } from "../../../../engineering/modules/item-process/models/itemProcess.model.js";
import { getImsMapsSafe, canonicalCode } from "../../../../ims/lib/utils/erp-api/lookup/imsLookup.js";
import { latestRemarkText, shortageNotCancelledSql, SHORTAGE_STATUS } from "../../../../ims/modules/shortage/shortageStatus.js";
import { rmItemMap, labelStageRm } from "../../../../rmstore/modules/production/utils/erpItems.js";
import { sqlDocDtText } from "../../../../ims/modules/box/utils/inventory/boxInventorySql.js";
import { formatPJobCardNo, JC_SERIES, JC_SERIES_DEFAULT, JC_SERIES_KEY, JC_START, JOB_CARD_STATUSES, JOB_CARD_STATUS_CODE, statusCodeFromLabel, statusLabelFromCode } from "../jobCard.config.js";
import { JC_SERIES_CODE, nextJobcardno, resolveFyidForJobCard } from "../jobCardErp.js";
import { createResolveJcForItemService, JC_RESOLVE_OUTCOME } from "../services/resolveJcForItem.service.js";

const PRE_RUNNING_JC = new Set(["pending", "planning"]);
const RUNNING_OR_BEYOND_JC = new Set(["running", "hold", "complete"]);

async function listJcsByPrimeItemdcode(itemdcode, client = null) {
  const sql = `
    SELECT docno, pjobcardno, status, status_code, created_at
    FROM ${T.JC}
    WHERE itemdcode = $1 AND COALESCE(is_deleted, false) = false
    ORDER BY created_at ASC NULLS LAST, docno ASC`;
  if (client) {
    const out = await client.query(sql, [itemdcode]);
    return out.rows || [];
  }
  return dbQuery(sql, [itemdcode]);
}

const resolveJcForPrimeItem = createResolveJcForItemService({
  listJcsByItemdcode: listJcsByPrimeItemdcode,
});

/**
 * Maintain Job Card — DB layer (prod_jc).
 * Series via jcseriescode (30=JC, 31=2C). Status via status + status_code.
 * Shortage lines joined via ims_shortage.docno → prod_jc.docno.
 */

export { JOB_CARD_STATUSES, JOB_CARD_STATUS_CODE, JC_SERIES, JC_SERIES_DEFAULT, JC_SERIES_KEY, statusCodeFromLabel, statusLabelFromCode };

/** Linked shortages (ims_shortage.docno) all status = Accepted (4). */
export function shortageFullyApprovedSql(jcAlias = "") {
  const doc = jcAlias ? `${jcAlias}.docno` : "docno";
  return `(
    EXISTS (
      SELECT 1 FROM ${IMS_TABLES.SHORTAGE} s
      WHERE s.docno = ${doc} AND COALESCE(s.is_deleted, false) = false
    )
    AND NOT EXISTS (
      SELECT 1 FROM ${IMS_TABLES.SHORTAGE} s
      WHERE s.docno = ${doc} AND COALESCE(s.is_deleted, false) = false
        AND s.status IS DISTINCT FROM ${SHORTAGE_STATUS.ACCEPTED}
    )
  )`;
}

const UPDATABLE = [
  "jobcarddt", "status", "status_code", "remarks", "planqty",
  "approved", "approved_by", "approved_at",
  "tooling_approved", "tooling_remark", "tooling_by", "tooling_at",
  "updated_by", "updated_at",
];

const JSONB_COLS = new Set();

/** Set ims_shortage.docno for shortage lines (optional: only rows with docno IS NULL). */
async function linkShortageIdsToDocno(docno, shortageIds, { onlyWhenDocnoNull = true } = {}, client = null) {
  const jcDocno = Number(docno);
  const ids = [...new Set((shortageIds || []).map(Number).filter(Boolean))];
  if (!jcDocno || !ids.length) return;
  const nullFilter = onlyWhenDocnoNull ? " AND docno IS NULL" : "";
  const sql = `UPDATE ${IMS_TABLES.SHORTAGE} SET docno = $1 WHERE id = ANY($2::int[]) AND COALESCE(is_deleted, false) = false${nullFilter}`;
  const params = [jcDocno, ids];
  if (client) await client.query(sql, params);
  else await dbQuery(sql, params);
}

const READ_COLS = `docno, pjobcardno, ${sqlDocDtText("jobcarddt")} AS jobcarddt, itemdcode, status, status_code, remarks,
              jobcardno, jcseriescode, fyid, planqty,
              approved, approved_by, approved_at,
              tooling_approved, tooling_remark, tooling_by, tooling_at,
              created_by, created_at, updated_by, updated_at`;

/** Register: JC series by default; only cards whose linked shortages are all approved (joined). */
export async function findAllJobCards({ approved, jcseriescode = JC_SERIES_DEFAULT } = {}) {
  const where = ["is_deleted = false", "jcseriescode = $1", shortageFullyApprovedSql()];
  const values = [Number(jcseriescode) || JC_SERIES_DEFAULT];
  if (approved === true || approved === false) where.push(`approved = $${values.push(approved)}`);
  return dbQuery(`SELECT ${READ_COLS} FROM ${T.JC} WHERE ${where.join(" AND ")} ORDER BY docno DESC`, values);
}

export async function findJobCard(docno) {
  const [row] = await dbQuery(`SELECT ${READ_COLS} FROM ${T.JC} WHERE docno = $1 AND is_deleted = false`, [docno]);
  return row ?? null;
}

export async function findJobCardByShortageIds(shortageIds = []) {
  const ids = [...new Set((shortageIds || []).map(Number).filter(Boolean))];
  if (!ids.length) return null;

  const shortages = await dbQuery(
    `SELECT id, itemdcode, status, docno FROM ${IMS_TABLES.SHORTAGE}
     WHERE id = ANY($1::int[]) AND COALESCE(is_deleted, false) = false`,
    [ids]
  );
  if (!shortages.length) return null;

  let stubDocno = null;
  for (const d of [...new Set(shortages.map((s) => Number(s.docno)).filter(Boolean))]) {
    const jc = await findJobCard(d);
    if (jc) stubDocno = d;
    else {
      await dbQuery(
        `UPDATE ${IMS_TABLES.SHORTAGE} SET docno = NULL WHERE id = ANY($1::int[]) AND docno = $2`,
        [ids, d]
      );
    }
  }
  if (stubDocno) {
    const linked = await findJobCard(stubDocno);
    const st = String(linked?.status || "").trim().toLowerCase();
    // Started card (Running/Hold/Complete) — never merge more qty here; open a new stub below.
    if (!(linked && RUNNING_OR_BEYOND_JC.has(st))) {
      await linkShortageIdsToDocno(stubDocno, ids);
      return findJobCard(stubDocno);
    }
  }

  if (!shortages.every((s) => Number(s.status) === SHORTAGE_STATUS.ACCEPTED)) return null;

  const { itemMap } = await getImsMapsSafe();
  const primeOf = (d) => Number(itemMap.get(canonicalCode(d))?.primitemdcode) || Number(d);
  const primeKeys = [...new Set(shortages.map((s) => primeOf(s.itemdcode)).filter(Boolean))];
  if (primeKeys.length !== 1) return null;

  const resolved = await resolveJcForPrimeItem({ itemdcode: primeKeys[0] });
  if (resolved.outcome === JC_RESOLVE_OUTCOME.MERGE && resolved.jc?.docno) {
    await linkShortageIdsToDocno(resolved.jc.docno, ids);
    return findJobCard(resolved.jc.docno);
  }

  // Same item already has an open/started JC — do not auto-create a 2nd stub here (SA Force New only via Accept).
  if (resolved.outcome === JC_RESOLVE_OUTCOME.DUPLICATE_REQUIRES_PERMISSION) {
    return null;
  }

  // CREATE_NEW → stub with THESE shortage ids' qty only.
  await applyShortageDecisionToJobCards({
    primeKeys: [primeKeys[0]],
    approved: true,
    user: "system",
    shortageIdsByPrime: new Map([[primeKeys[0], ids]]),
  });
  const [linked] = await dbQuery(
    `SELECT docno FROM ${IMS_TABLES.SHORTAGE}
     WHERE id = ANY($1::int[]) AND docno IS NOT NULL LIMIT 1`,
    [ids]
  );
  return linked?.docno ? findJobCard(Number(linked.docno)) : null;
}

/**
 * Shortage lines via ims_shortage.docno → qty, items, shortage_approved, shortage_remark.
 * Returns Map docno → { items, qty, shortage_approved, shortage_remark, shortage_count }
 */
export async function loadQtyItemsByShortageIds(cards = []) {
  const empty = { items: [], qty: 0, shortage_approved: false, shortage_remark: null, shortage_count: 0 };
  const out = new Map();
  const jcDocnos = [...new Set(cards.map((c) => Number(c.docno)).filter(Boolean))];
  if (!jcDocnos.length) {
    for (const c of cards) out.set(c.docno, { ...empty });
    return out;
  }

  const lines = await dbQuery(
    `SELECT id, itemdcode, qty, remarks, docno, status
     FROM ${IMS_TABLES.SHORTAGE}
     WHERE COALESCE(is_deleted, false) = false AND docno = ANY($1::int[])
       AND ${shortageNotCancelledSql()}`,
    [jcDocnos]
  );
  const byId = new Map(lines.map((r) => [Number(r.id), r]));
  const idsByJc = new Map();
  for (const r of lines) {
    const d = Number(r.docno);
    if (!d) continue;
    if (!idsByJc.has(d)) idsByJc.set(d, []);
    idsByJc.get(d).push(Number(r.id));
  }

  for (const c of cards) {
    const ids = idsByJc.get(Number(c.docno)) || [];
    const qtyByItem = new Map();
    const remarks = [];
    let allApproved = ids.length > 0;

    for (const sid of ids) {
      const row = byId.get(sid);
      if (!row || Number(row.status) !== SHORTAGE_STATUS.ACCEPTED) allApproved = false;
      if (!row) continue;
      const dcode = Number(row.itemdcode);
      qtyByItem.set(dcode, (qtyByItem.get(dcode) || 0) + (Number(row.qty) || 0));
      const r = latestRemarkText(row.remarks);
      if (r) remarks.push(r);
    }

    const items = [...qtyByItem].map(([itemdcode, qty]) => ({ itemdcode, qty }));
    out.set(c.docno, {
      items,
      qty: items.reduce((s, it) => s + it.qty, 0),
      shortage_approved: allApproved,
      shortage_remark: [...new Set(remarks)].join(" | ") || null,
      shortage_count: ids.length,
    });
  }
  return out;
}

/** Sum shortage qty for planqty default. */
export async function sumShortageQty(shortageIds = [], client = null) {
  const ids = [...new Set((shortageIds || []).map(Number).filter(Boolean))];
  if (!ids.length) return 0;
  const sql = `SELECT COALESCE(SUM(qty), 0)::float AS q FROM ${IMS_TABLES.SHORTAGE}
               WHERE id = ANY($1::int[]) AND COALESCE(is_deleted, false) = false
                 AND ${shortageNotCancelledSql()}`;
  if (client) {
    const { rows } = await client.query(sql, [ids]);
    return Number(rows[0]?.q) || 0;
  }
  const [row] = await dbQuery(sql, [ids]);
  return Number(row?.q) || 0;
}

/**
 * Drop leftover Accept stubs for the same prime (blank Job Card No) and re-link shortages.
 * Used after number assign and when saving an already-numbered card.
 */
export async function deleteSiblingOpenStubs(keepDocno, itemdcode, client = null) {
  const keep = Number(keepDocno);
  const item = Number(itemdcode);
  if (!keep || !item) return 0;
  const run = client
    ? (sql, params) => client.query(sql, params).then((r) => r.rows)
    : (sql, params) => dbQuery(sql, params);
  const stubs = await run(
    `SELECT docno FROM ${T.JC}
     WHERE is_deleted = false
       AND itemdcode = $1
       AND docno <> $2
       AND jobcardno IS NULL
       AND COALESCE(TRIM(pjobcardno), '') = ''`,
    [item, keep]
  );
  const ids = (stubs || []).map((r) => Number(r.docno)).filter(Boolean);
  if (!ids.length) return 0;
  await run(
    `UPDATE ${IMS_TABLES.SHORTAGE}
     SET docno = $1
     WHERE docno = ANY($2::int[]) AND COALESCE(is_deleted, false) = false`,
    [keep, ids]
  );
  await run(`DELETE FROM ${T.JC} WHERE docno = ANY($1::int[]) AND jobcardno IS NULL`, [ids]);
  return ids.length;
}

/** First New save with plan — assign ERP jobcardno / fyid / pjobcardno. */
export async function assignErpNumbersToJobCard(docno, { jobcarddt, fyid, jobcardnoOverride } = {}, client) {
  const [row] = await client.query(
    `SELECT docno, jobcardno, jcseriescode, itemdcode FROM ${T.JC} WHERE docno = $1 AND is_deleted = false FOR UPDATE`,
    [docno]
  ).then((r) => r.rows);
  if (!row || row.jobcardno != null) return null;

  const dt = String(jobcarddt ?? "").trim().slice(0, 10) || new Date().toISOString().slice(0, 10);
  const resolvedFy = await resolveFyidForJobCard(dt, fyid);
  const seriesCode = Number(row.jcseriescode) || JC_SERIES_CODE;
  let jobcardno;
  if (jobcardnoOverride != null && jobcardnoOverride !== "") {
    jobcardno = Number(jobcardnoOverride);
  } else {
    jobcardno = await nextJobcardno(seriesCode, resolvedFy, client);
  }
  const pjobcardno = formatPJobCardNo(seriesCode, jobcardno);
  const out = await client.query(
    `UPDATE ${T.JC}
     SET jobcardno = $2, fyid = $3, jcseriescode = $4, pjobcardno = $5, jobcarddt = $6::date
     WHERE docno = $1 AND is_deleted = false
     RETURNING ${READ_COLS}`,
    [docno, jobcardno, resolvedFy, seriesCode, pjobcardno, dt]
  );
  const assigned = out.rows[0] ?? null;
  if (assigned) await deleteSiblingOpenStubs(assigned.docno, assigned.itemdcode ?? row.itemdcode, client);
  return assigned;
}

/** Keep status + status_code paired whenever either is set. */
function withStatusPair(fields = {}) {
  const next = { ...fields };
  if (next.status == null && next.status_code == null) return next;
  const code = next.status_code != null ? Number(next.status_code) : statusCodeFromLabel(next.status);
  next.status_code = code;
  next.status = statusLabelFromCode(code);
  return next;
}

/** `client` optional — pass transaction client when pairing with process log inserts. */
export async function updateJobCard(docno, fields = {}, client = null) {
  const paired = withStatusPair(fields);
  const cols = Object.keys(paired).filter((k) => UPDATABLE.includes(k));
  if (!cols.length) return null;
  const values = cols.map((k) => (JSONB_COLS.has(k) ? JSON.stringify(paired[k] ?? []) : paired[k]));
  const sql = `UPDATE ${T.JC}
     SET ${cols.map((k, i) => `${k} = $${i + 2}${JSONB_COLS.has(k) ? "::jsonb" : ""}`).join(", ")}
     WHERE docno = $1 AND is_deleted = false
     RETURNING ${READ_COLS}`;
  const params = [docno, ...values];
  if (client) {
    const out = await client.query(sql, params);
    return out.rows[0] ?? null;
  }
  const [row] = await dbQuery(sql, params);
  return row ?? null;
}

/** Linked shortage lines → Production queue again (status Approved / docno cleared). */
async function resetShortageApprovalForJobCard(shortageIds, jcDocno, client = null) {
  const ids = [...new Set((shortageIds || []).map(Number).filter(Boolean))];
  const docno = Number(jcDocno) || 0;
  if (!ids.length && !docno) return 0;
  const run = client
    ? (sql, params) => client.query(sql, params).then((r) => r.rows)
    : (sql, params) => dbQuery(sql, params);
  const rows = await run(
    `UPDATE ${IMS_TABLES.SHORTAGE}
     SET status = $3, docno = NULL, approved = true
     WHERE COALESCE(is_deleted, false) = false
       AND (($1::int > 0 AND docno = $1) OR (cardinality($2::int[]) > 0 AND id = ANY($2::int[])))
     RETURNING id`,
    [docno, ids, SHORTAGE_STATUS.APPROVED]
  );
  return rows.length;
}

/** Hard delete — reset linked shortages, then job card row (plan lines/history cascade). */
export async function hardDeleteJobCard(docno, client = null) {
  const id = Number(docno);
  if (!id) return null;
  const run = client
    ? (sql, params) => client.query(sql, params).then((r) => r.rows)
    : (sql, params) => dbQuery(sql, params);

  const [row] = await run(
    `SELECT ${READ_COLS} FROM ${T.JC} WHERE docno = $1 AND is_deleted = false`,
    [id]
  );
  if (!row) return null;

  await resetShortageApprovalForJobCard([], id, client);
  await run(`DELETE FROM ${T.JC} WHERE docno = $1`, [id]);
  return row;
}

/**
 * Accept → stub JC (docno + planqty, no ERP no). Reject → clear docno + drop empty stubs.
 * Merge only into Pending/Planning.
 * If only Running/Hold/Complete exists → NEW stub with THIS accept's qty only (old JC qty untouched).
 */
export async function applyShortageDecisionToJobCards({
  primeKeys,
  approved,
  user,
  shortageIdsByPrime = null,
  jcseriescode = JC_SERIES_DEFAULT,
  client = null,
  allowDuplicate = false,
  forceNew = false,
  planqty: planqtyOverride = null,
} = {}) {
  const keys = [...new Set((primeKeys || []).map(Number).filter(Boolean))];
  if (!keys.length) return 0;
  const series = Number(jcseriescode) || JC_SERIES_DEFAULT;
  const run = (sql, params) => client ? client.query(sql, params).then((r) => r.rows) : dbQuery(sql, params);
  const who = user ?? "system";
  /** forceNew still needs duplicate permission when a Pending/Planning merge target exists. */
  const skipMerge = Boolean(forceNew) && Boolean(allowDuplicate);
  const overrideQty = (() => {
    if (planqtyOverride == null || planqtyOverride === "") return null;
    const n = Number(planqtyOverride);
    return Number.isFinite(n) && n > 0 ? n : null;
  })();

  const createdDocnos = [];
  const insertStubForIds = async (key, ids) => {
    const planqty = overrideQty != null ? overrideQty : await sumShortageQty(ids, client);
    const insertStub = async (tx) => {
      await tx.query(`LOCK TABLE ${T.JC} IN EXCLUSIVE MODE`);
      const { rows: dr } = await tx.query(
        `SELECT GREATEST(COALESCE(MAX(docno), 0) + 1, $1::int) AS docno FROM ${T.JC}`,
        [JC_START]
      );
      const jcDocno = Number(dr[0].docno);
      await tx.query(
        `INSERT INTO ${T.JC} (docno, pjobcardno, itemdcode, status, status_code, created_by, planqty, jcseriescode)
         VALUES ($1, NULL, $2, 'Pending', $3, $4, $5, $6)`,
        [jcDocno, key, JOB_CARD_STATUS_CODE.PENDING, who, Number(planqty) || 0, series]
      );
      await linkShortageIdsToDocno(jcDocno, ids, { onlyWhenDocnoNull: false }, tx);
      return jcDocno;
    };
    const jcDocno = client ? await insertStub(client) : await withTransaction(insertStub);
    if (Number(jcDocno) > 0) createdDocnos.push(Number(jcDocno));
    return jcDocno;
  };

  if (approved === true) {
    for (const key of keys) {
      const ids = shortageIdsByPrime?.get?.(key) || [];
      if (!ids.length) continue;

      let existingStubDocno = null;
      const docRows = await run(
        `SELECT DISTINCT docno FROM ${IMS_TABLES.SHORTAGE}
         WHERE id = ANY($1::int[]) AND docno IS NOT NULL`,
        [ids]
      );
      for (const r of docRows) {
        const d = Number(r.docno);
        if (await findJobCard(d)) existingStubDocno = d;
        else {
          await run(
            `UPDATE ${IMS_TABLES.SHORTAGE} SET docno = NULL WHERE id = ANY($1::int[]) AND docno = $2`,
            [ids, d]
          );
        }
      }

      if (existingStubDocno) {
        const linked = await findJobCard(existingStubDocno);
        const st = String(linked?.status || "").trim().toLowerCase();
        if (linked && PRE_RUNNING_JC.has(st) && !skipMerge) {
          await linkShortageIdsToDocno(existingStubDocno, ids, { onlyWhenDocnoNull: false }, client);
          continue;
        }
        // Running/Hold/Complete (or force-new) — open a separate stub with new qty only.
      }

      const resolved = await resolveJcForPrimeItem({
        itemdcode: key,
        forceNew: skipMerge,
        client,
      });

      if (resolved.outcome === JC_RESOLVE_OUTCOME.MERGE && resolved.jc?.docno) {
        await linkShortageIdsToDocno(resolved.jc.docno, ids, { onlyWhenDocnoNull: false }, client);
        continue;
      }

      // Same item already has Running/Hold/Complete — 2nd JC only with SA / Force New + Duplicate perm.
      if (resolved.outcome === JC_RESOLVE_OUTCOME.DUPLICATE_REQUIRES_PERMISSION && !skipMerge) {
        const jc = resolved.conflicts?.[0];
        const label = jc?.pjobcardno || (jc?.docno ? `#${jc.docno}` : "existing");
        const err = new Error(`Job card ${label} already exists for this item. Merge into it, or ask Super Admin / special permission to Create Separate.`);
        err.statusCode = 409;
        err.code = "DUPLICATE_REQUIRES_PERMISSION";
        throw err;
      }

      // CREATE_NEW (no open JC, or force-new permitted) → new stub = THESE shortage ids only.
      await insertStubForIds(key, ids);
    }
    return { count: keys.length, createdDocnos };
  }

  const shortageIds = [
    ...new Set(keys.flatMap((k) => shortageIdsByPrime?.get?.(k) || []).map(Number).filter(Boolean)),
  ];
  let stubDocnos = [];
  if (shortageIds.length) {
    const cleared = await run(
      `WITH u AS (
         UPDATE ${IMS_TABLES.SHORTAGE} SET docno = NULL
         WHERE id = ANY($1::int[]) AND COALESCE(is_deleted, false) = false
         RETURNING docno
       )
       SELECT DISTINCT docno FROM u WHERE docno IS NOT NULL`,
      [shortageIds]
    );
    stubDocnos = cleared.map((r) => Number(r.docno)).filter(Boolean);
  }
  if (stubDocnos.length) {
    await run(
      `DELETE FROM ${T.JC} WHERE docno = ANY($1::int[]) AND jobcardno IS NULL AND is_deleted = false`,
      [stubDocnos]
    );
  }
  await run(
    `UPDATE ${T.JC}
     SET tooling_approved = NULL, tooling_remark = NULL, tooling_by = NULL, tooling_at = NULL,
         updated_by = $3, updated_at = NOW()
     WHERE is_deleted = false AND jcseriescode = $1 AND itemdcode = ANY($2::int[])`,
    [series, keys, user ?? null]
  );
  return { count: keys.length, createdDocnos: [] };
}

export async function listJobCardsForTooling(register, jcseriescode = JC_SERIES_DEFAULT) {
  const approved = shortageFullyApprovedSql();
  // Pending: decision not taken (NULL). Register: decided (true = Yes, false = No).
  const where = register
    ? `is_deleted = false AND jcseriescode = $1 AND ${approved} AND tooling_approved IS NOT NULL`
    : `is_deleted = false AND jcseriescode = $1 AND ${approved} AND tooling_approved IS NULL`;
  return dbQuery(
    `SELECT DISTINCT ON (itemdcode)
        docno, pjobcardno, jcseriescode, itemdcode AS item_dcode,
        tooling_approved AS approved, tooling_remark AS remark,
        tooling_by, tooling_at
     FROM ${T.JC}
     WHERE ${where}
     ORDER BY itemdcode, docno DESC`,
    [Number(jcseriescode) || JC_SERIES_DEFAULT]
  );
}

export async function saveJobCardTooling({ primeKey, tooling, remark, user, jcseriescode = JC_SERIES_DEFAULT }) {
  const [row] = await dbQuery(
    `UPDATE ${T.JC}
     SET tooling_approved = $2,
         tooling_remark = $3,
         tooling_by = $4,
         tooling_at = NOW(),
         updated_by = $4,
         updated_at = NOW()
     WHERE docno = (
       SELECT docno FROM ${T.JC}
       WHERE itemdcode = $1 AND jcseriescode = $5 AND is_deleted = false AND ${shortageFullyApprovedSql()}
       ORDER BY docno DESC LIMIT 1
     )
     RETURNING ${READ_COLS}`,
    [Number(primeKey), tooling, remark ?? null, user ?? null, Number(jcseriescode) || JC_SERIES_DEFAULT]
  );
  return row ?? null;
}

export async function resetJobCardToolingToPending({ primeKey, user, jcseriescode = JC_SERIES_DEFAULT }) {
  const [row] = await dbQuery(
    `UPDATE ${T.JC}
     SET tooling_approved = NULL,
         tooling_remark = NULL,
         tooling_by = NULL,
         tooling_at = NULL,
         updated_by = $2,
         updated_at = NOW()
     WHERE docno = (
       SELECT docno FROM ${T.JC}
       WHERE itemdcode = $1 AND jcseriescode = $3 AND is_deleted = false AND tooling_approved IS NOT NULL
       ORDER BY docno DESC LIMIT 1
     )
     RETURNING ${READ_COLS}`,
    [Number(primeKey), user ?? null, Number(jcseriescode) || JC_SERIES_DEFAULT]
  );
  return row ?? null;
}

export async function loadPrimeProcesses(itemDcodes = []) {
  const result = new Map();
  const primeByItem = await findPrimeIdsByItems(itemDcodes);
  if (!primeByItem.size) return result;
  const [stageMap, rmMap] = await Promise.all([
    loadStages([...primeByItem.values()], PROCESS_TYPE.PRIME),
    rmItemMap(),
  ]);
  for (const [itemDcode, primeId] of primeByItem) {
    const stages = stageMap.get(primeId)?.stages;
    if (stages?.length) result.set(itemDcode, await labelStageRm(stages, rmMap));
  }
  return result;
}

export async function checkPrimeAndFinish(primeDcode, itemDcodes = []) {
  const prime = Number(primeDcode);
  const items = [...new Set(itemDcodes.map(Number))];

  const rows = await dbQuery(
    `SELECT item_dcode, prime_process, finish_process, prime_approved, finish_approved
     FROM ${E.ITEM_PROCESS}
     WHERE is_deleted = false AND item_dcode = ANY($1::int[])`,
    [[prime, ...items]]
  );
  const byItem = new Map((rows || []).map((r) => [Number(r.item_dcode), r]));

  const { itemMap } = await getImsMapsSafe();
  const codeOf = (dcode) => itemMap.get(canonicalCode(dcode))?.item_code || String(dcode);

  const primeRow = byItem.get(prime);
  if (!primeRow?.prime_process) {
    return `Prime Process not saved for ${codeOf(prime)}. Save it in Engineering → Prime Process Master.`;
  }
  if (!primeRow.prime_approved) {
    return `Prime Process of ${codeOf(prime)} is pending approval. Approve it in Engineering → Prime Process Master.`;
  }

  let finishRequired = true;
  try {
    const { getProductionMaintainJobcardFinishValidation } = await import(
      "../../../../core/configuration/models/appConfig.model.js"
    );
    finishRequired = await getProductionMaintainJobcardFinishValidation();
  } catch {
    finishRequired = true;
  }
  if (!finishRequired) return null;

  const notSaved = items.filter((d) => !byItem.get(d)?.finish_process);
  if (notSaved.length) {
    return `Finish Process not saved for ${notSaved.map(codeOf).join(", ")}. Save it in Engineering → Finish Process Master.`;
  }

  const notApproved = items.filter((d) => !byItem.get(d)?.finish_approved);
  if (notApproved.length) {
    return `Finish Process pending approval for ${notApproved.map(codeOf).join(", ")}. Approve it in Engineering → Finish Process Master.`;
  }

  return null;
}

export async function findPrimeProcess(itemDcode) {
  return (await loadPrimeProcesses([itemDcode])).get(Number(itemDcode)) || null;
}
