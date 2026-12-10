/**
 * One-time: Balance IPR coils missing JC / machine → fill from saved out_uid only.
 *
 * Who: approved consume, leftover qty (remaining_qty OR plain qty), not reassign.
 * How: coils[].out_uid → that Store Out + Issue JC.
 *
 * Run from backend/:
 *   node src/backfills/iprBalanceMachineSnapshot.js --dry-run
 *   node src/backfills/iprBalanceMachineSnapshot.js
 */
import dbQuery from "../config/db/db.js";
import { RMSTORE_TABLES as T } from "../config/db/dbTables.js";
import { slimCoilsForStorage, updateInProcessRequest } from "../apps/rmstore/modules/in-process-request/models/inProcessRequest.model.js";

const IPR = T.IN_PROCESS_REQUEST;
const OUT = T.OUT_ENTRY;
const JC = T.ISSUE_REQUEST_JOB_CARD;
const IR = T.ISSUE_REQUEST;

const trim = (v) => {
  const s = v == null ? "" : String(v).trim();
  return s || null;
};

const coilsOf = (raw) => {
  if (Array.isArray(raw)) return raw.filter((c) => c && typeof c === "object");
  if (typeof raw === "string") {
    try {
      const p = JSON.parse(raw);
      return Array.isArray(p) ? p.filter((c) => c && typeof c === "object") : [];
    } catch {
      return [];
    }
  }
  return [];
};

const outId = (c) => {
  const n = Number(c?.out_uid);
  return Number.isFinite(n) && n > 0 ? n : null;
};

/** Leftover on Balance rows — normalizeCoils uses qty when remaining_qty omitted. */
const leftoverQty = (c) => {
  if (c?.remaining_qty != null && c.remaining_qty !== "") return Number(c.remaining_qty) || 0;
  if (c?.qty != null && c.qty !== "") return Number(c.qty) || 0;
  return 0;
};

const lineNeedsFill = (c) => leftoverQty(c) > 0 && (!trim(c?.macname) || !trim(c?.pjobcardno));

/** Coil JSON has leftover: remaining_qty > 0, or slim form with only qty > 0. */
const SQL_HAS_LEFTOVER = `(
  COALESCE(NULLIF(e->>'remaining_qty', '')::numeric, 0) > 0
  OR (
    e->>'remaining_qty' IS NULL
    AND e->>'original_qty' IS NULL
    AND COALESCE(NULLIF(e->>'qty', '')::numeric, 0) > 0
  )
)`;

const SQL_MAC_OR_JC_BLANK = `(
  NULLIF(TRIM(COALESCE(e->>'macname', '')), '') IS NULL
  OR NULLIF(TRIM(COALESCE(e->>'pjobcardno', '')), '') IS NULL
)`;

async function loadMetaByOutUid(ids) {
  const uniq = [...new Set(ids)];
  const map = new Map();
  if (!uniq.length) return map;

  const rows = await dbQuery(
    `SELECT DISTINCT ON (o.out_uid)
       o.out_uid,
       TRIM(o.pjobcardno) AS pjobcardno,
       TRIM(jc.macname) AS macname
     FROM ${OUT} o
     INNER JOIN ${JC} jc
       ON jc.is_deleted = false
      AND jc.issue_uid = o.issue_uid
      AND UPPER(REGEXP_REPLACE(TRIM(jc.pjobcardno), '^JC[[:space:]\\-]*', '', 'i'))
        = UPPER(REGEXP_REPLACE(TRIM(o.pjobcardno), '^JC[[:space:]\\-]*', '', 'i'))
     INNER JOIN ${IR} ir
       ON ir.issue_uid = jc.issue_uid AND ir.is_deleted = false
     WHERE o.is_deleted = false
       AND o.issue_uid IS NOT NULL
       AND o.out_uid = ANY($1::int[])
       AND NULLIF(TRIM(o.pjobcardno), '') IS NOT NULL
     ORDER BY o.out_uid, jc.id DESC`,
    [uniq]
  );

  for (const r of rows || []) {
    const id = Number(r.out_uid);
    if (!Number.isFinite(id)) continue;
    map.set(id, { pjobcardno: trim(r.pjobcardno), macname: trim(r.macname) });
  }
  return map;
}

async function loadRows() {
  return dbQuery(
    `SELECT r.ipr_uid, r.coils
     FROM ${IPR} r
     WHERE r.is_deleted = false
       AND COALESCE(r.approved, false) = true
       AND LOWER(TRIM(COALESCE(r.type, ''))) = 'consume'
       AND NOT EXISTS (
         SELECT 1
         FROM jsonb_array_elements(
           CASE WHEN jsonb_typeof(r.coils) = 'array' THEN r.coils ELSE '[]'::jsonb END
         ) x
         WHERE COALESCE((x->>'reassign')::boolean, false) = true
       )
       AND EXISTS (
         SELECT 1
         FROM jsonb_array_elements(
           CASE WHEN jsonb_typeof(r.coils) = 'array' THEN r.coils ELSE '[]'::jsonb END
         ) e
         WHERE ${SQL_HAS_LEFTOVER}
           AND ${SQL_MAC_OR_JC_BLANK}
       )
     ORDER BY r.ipr_uid`
  );
}

export async function runIprBalanceMachineSnapshotBackfill({ dryRun = false } = {}) {
  const list = (await loadRows()) || [];

  const outUids = [];
  for (const row of list) {
    for (const c of coilsOf(row.coils)) {
      if (!lineNeedsFill(c)) continue;
      const id = outId(c);
      if (id) outUids.push(id);
    }
  }
  const byOut = await loadMetaByOutUid(outUids);

  let updated = 0;
  let skipped = 0;
  let unresolved = 0;

  for (const row of list) {
    const coils = coilsOf(row.coils);
    let changed = false;

    const next = coils.map((c) => {
      if (!lineNeedsFill(c)) return c;

      const uid = outId(c);
      const hit = uid ? byOut.get(uid) : null;
      if (!hit?.pjobcardno && !hit?.macname) {
        unresolved += 1;
        return c;
      }

      const pjobcardno = trim(c.pjobcardno) || hit.pjobcardno || null;
      const macname = trim(c.macname) || hit.macname || null;
      if (trim(c.pjobcardno) === pjobcardno && trim(c.macname) === macname) return c;

      changed = true;
      return { ...c, ...(pjobcardno ? { pjobcardno } : {}), ...(macname ? { macname } : {}) };
    });

    if (!changed) {
      skipped += 1;
      continue;
    }

    const slim = slimCoilsForStorage(next);
    if (!slim.length) {
      skipped += 1;
      continue;
    }

    if (!dryRun) {
      await updateInProcessRequest(row.ipr_uid, {
        coils: slim,
        updated_by: "backfill:ipr-balance-machine",
        updated_at: new Date(),
      });
    }
    updated += 1;
  }

  return { scanned: list.length, updated, skipped, unresolved, dryRun: !!dryRun };
}

export default runIprBalanceMachineSnapshotBackfill;

const isMain =
  process.argv[1] &&
  String(process.argv[1]).replace(/\\/g, "/").endsWith("/backfills/iprBalanceMachineSnapshot.js");

if (isMain) {
  const dryRun = process.argv.includes("--dry-run");
  runIprBalanceMachineSnapshotBackfill({ dryRun })
    .then((r) => {
      console.log(r);
      process.exit(0);
    })
    .catch((err) => {
      console.error(err?.message || err);
      process.exit(1);
    });
}
