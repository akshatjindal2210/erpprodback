import dbQuery from "../../../../../config/db/db.js";
import { IMS_TABLES, PRODUCTION_TABLES } from "../../../../../config/db/dbTables.js";

const PRE_RUNNING_STATUSES = new Set(["pending", "planning"]);
const RUNNING_OR_BEYOND_STATUSES = new Set(["running", "hold", "complete"]);

export const JC_RESOLVE_OUTCOME = {
  MERGE: "MERGE",
  CREATE_NEW: "CREATE_NEW",
  DUPLICATE_REQUIRES_PERMISSION: "DUPLICATE_REQUIRES_PERMISSION",
};

function normalizeStatus(status) {
  return String(status || "").trim().toLowerCase();
}

function cmpOldestJc(a, b) {
  const aTime = a?.created_at ? new Date(a.created_at).getTime() : Number.MAX_SAFE_INTEGER;
  const bTime = b?.created_at ? new Date(b.created_at).getTime() : Number.MAX_SAFE_INTEGER;
  if (aTime !== bTime) return aTime - bTime;
  return Number(a?.docno || Number.MAX_SAFE_INTEGER) - Number(b?.docno || Number.MAX_SAFE_INTEGER);
}

function classifyItemJcs(rows = []) {
  const preRunning = [];
  const runningOrBeyond = [];
  for (const row of rows || []) {
    const st = normalizeStatus(row?.status);
    if (PRE_RUNNING_STATUSES.has(st)) preRunning.push(row);
    else if (RUNNING_OR_BEYOND_STATUSES.has(st)) runningOrBeyond.push(row);
  }
  preRunning.sort(cmpOldestJc);
  runningOrBeyond.sort(cmpOldestJc);
  return { preRunning, runningOrBeyond };
}

async function defaultListJcsByItemdcode(itemdcode, client = null) {
  // ims_shortage → prod_jc (accept) → mjcnew (job card).
  const sql = `
    SELECT
      jc.docno,
      jc.pjobcardno,
      jc.status,
      jc.statuscode AS status_code,
      jc.datec AS created_at
    FROM ${IMS_TABLES.SHORTAGE} s
    INNER JOIN ${PRODUCTION_TABLES.JC} a
      ON a.docno = s.docno AND a.isdel = false
    INNER JOIN ${PRODUCTION_TABLES.MJCNEW} jc
      ON jc.docno = a.mjcdocno
    WHERE
      s.itemdcode = $1
      AND s.docno IS NOT NULL
      AND COALESCE(s.is_deleted, false) = false
      AND jc.isdel = false
    GROUP BY jc.docno, jc.pjobcardno, jc.status, jc.statuscode, jc.datec
    ORDER BY jc.datec ASC NULLS LAST, jc.docno ASC
  `;
  if (client) {
    const out = await client.query(sql, [itemdcode]);
    return out.rows || [];
  }
  return dbQuery(sql, [itemdcode]);
}

async function defaultLockJobCardById(docno, client) {
  if (!client) return null;
  const out = await client.query(
    `
      SELECT docno, pjobcardno, status, statuscode AS status_code, datec AS created_at
      FROM ${PRODUCTION_TABLES.MJCNEW}
      WHERE docno = $1 AND isdel = false
      FOR UPDATE
    `,
    [docno]
  );
  return out.rows?.[0] || null;
}

function toConflictPayload(rows = []) {
  return rows.map((row) => ({
    docno: Number(row.docno) || null,
    pjobcardno: String(row.pjobcardno || "").trim() || null,
    status: row.status || null,
    status_code: row.status_code == null ? null : Number(row.status_code),
  }));
}

export function createResolveJcForItemService({
  listJcsByItemdcode = defaultListJcsByItemdcode,
  lockJobCardById = defaultLockJobCardById,
} = {}) {
  return async function resolveJcForItem({
    itemdcode,
    forceNew = false,
    client = null,
  } = {}) {
    const dcode = Number(itemdcode);
    if (!Number.isFinite(dcode) || dcode <= 0) {
      throw new Error("resolveJcForItem: valid itemdcode is required.");
    }

    const rows = await listJcsByItemdcode(dcode, client);
    const firstPass = classifyItemJcs(rows);
    const mergeCandidate = forceNew ? null : firstPass.preRunning[0] || null;
    const runningConflicts = [...firstPass.runningOrBeyond];

    if (mergeCandidate) {
      // Business choice: if many eligible pre-running JCs exist, merge into the oldest one
      // by created_at, then by lowest docno.
      if (!client) {
        return {
          outcome: JC_RESOLVE_OUTCOME.MERGE,
          jc: toConflictPayload([mergeCandidate])[0],
          conflicts: toConflictPayload(runningConflicts),
        };
      }

      const locked = await lockJobCardById(mergeCandidate.docno, client);
      const st = normalizeStatus(locked?.status);

      if (locked && PRE_RUNNING_STATUSES.has(st)) {
        return {
          outcome: JC_RESOLVE_OUTCOME.MERGE,
          jc: toConflictPayload([locked])[0],
          conflicts: toConflictPayload(runningConflicts),
        };
      }

      if (locked && RUNNING_OR_BEYOND_STATUSES.has(st)) {
        runningConflicts.push(locked);
      }
    }

    if (runningConflicts.length) {
      // SA / Force New may open a 2nd JC for the same item; everyone else is blocked.
      if (forceNew) {
        return {
          outcome: JC_RESOLVE_OUTCOME.CREATE_NEW,
          jc: null,
          conflicts: toConflictPayload(runningConflicts),
        };
      }
      return {
        outcome: JC_RESOLVE_OUTCOME.DUPLICATE_REQUIRES_PERMISSION,
        jc: null,
        conflicts: toConflictPayload(runningConflicts).sort((a, b) => {
          const aDoc = Number(a.docno || Number.MAX_SAFE_INTEGER);
          const bDoc = Number(b.docno || Number.MAX_SAFE_INTEGER);
          return aDoc - bDoc;
        }),
      };
    }

    return {
      outcome: JC_RESOLVE_OUTCOME.CREATE_NEW,
      jc: null,
      conflicts: [],
    };
  };
}

export const resolveJcForItem = createResolveJcForItemService();
