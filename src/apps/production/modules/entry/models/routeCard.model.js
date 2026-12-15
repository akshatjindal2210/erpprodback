/**
 * Root card reads. Each function is one table (or one join).
 * Shaping and print stay in services/routeCard.service.js.
 */
import dbQuery from "../../../../../config/db/db.js";
import { ENGINEERING_TABLES as E, PRODUCTION_TABLES as T, RMSTORE_TABLES as R } from "../../../../../config/db/dbTables.js";

/** Strip JC / JC- so scan `14342` matches stored `JC-14342` (same as PE coil `sameJc`). */
const JC_KEY = (expr) => `UPPER(REGEXP_REPLACE(TRIM(COALESCE(${expr}, '')), '^JC[\\s\\-]*', '', 'i'))`;

/**
 * prod_jc by job card number (normalized) or optional header docno.
 * Scan path should pass `{ byDocno: false }` so a plain number is not mistaken for JC header docno.
 */
export async function findJobCard(jcId, { byDocno = true } = {}) {
  const id = String(jcId || "").trim();
  if (!id) return null;
  const docnoClause = byDocno ? ` OR docno::text = TRIM($1)` : "";
  const [row] = await dbQuery(
    `SELECT docno, pjobcardno, jobcardno, jobcarddt::text AS jobcarddt, itemdcode, planqty
     FROM ${T.JC}
     WHERE COALESCE(is_deleted, false) = false
       AND (${JC_KEY("pjobcardno")} = ${JC_KEY("$1")}${docnoClause})
     LIMIT 1`,
    [id]
  );
  return row || null;
}

/** prod_plan stages, with process and machine names. */
/** Approved, active machine by its number (macno) or name (macname) — case / space insensitive. */
export async function findMachineByCode(code) {
  const key = String(code || "").replace(/\s+/g, "").toUpperCase();
  if (!key) return null;
  const [row] = await dbQuery(
    `SELECT maccode, macno, macname
     FROM ${E.MACHINE_MASTER}
     WHERE approved = true AND is_active = true
       AND (UPPER(REGEXP_REPLACE(COALESCE(macno, ''), '\\s', '', 'g')) = $1
         OR UPPER(REGEXP_REPLACE(COALESCE(macname, ''), '\\s', '', 'g')) = $1)
     ORDER BY (UPPER(REGEXP_REPLACE(COALESCE(macno, ''), '\\s', '', 'g')) = $1) DESC, maccode
     LIMIT 1`,
    [key]
  );
  return row || null;
}

/** Job cards with a plan line on this machine (any status), latest activity first. */
export async function findMachinePlanJcs(maccode) {
  const mac = Number(maccode);
  if (!(mac > 0)) return [];
  const rows = await dbQuery(
    `SELECT p.pjobcardno
     FROM ${T.PLAN} p
     INNER JOIN ${T.JC} j ON j.pjobcardno = p.pjobcardno AND COALESCE(j.is_deleted, false) = false
     WHERE p.maccode = $1
     GROUP BY p.pjobcardno, j.docno
     ORDER BY MAX(COALESCE(p.actend, p.actstart, p.datee)) DESC NULLS LAST, j.docno DESC`,
    [mac]
  );
  return (rows || []).map((r) => String(r.pjobcardno || "").trim()).filter(Boolean);
}

export async function findPlanRows(pjobcardno) {
  return dbQuery(
    `SELECT p.stageno AS stage_no, p.proccode, p.maccode, p.status, pr.procname AS process_name, m.macname AS machine_name
     FROM ${T.PLAN} p
     LEFT JOIN ${E.PROCESS_MASTER} pr
       ON pr.proccode = p.proccode AND COALESCE(pr.is_deleted, false) = false
     LEFT JOIN ${E.MACHINE_MASTER} m
       ON m.maccode = p.maccode AND COALESCE(m.is_deleted, false) = false
     WHERE p.pjobcardno = $1
     ORDER BY p.stageno NULLS LAST, p.proccode, m.macname NULLS LAST, p.maccode`,
    [pjobcardno]
  );
}

/**
 * Production Entry OK qty (oqty) for root card print.
 * Production Entry row for the root card → { docno, machine, oqty } (OK qty + QR label):
 * - docno → that entry's OK qty (PE list print with row selected)
 * - else → latest PE row for the JC (same order as PE list)
 * If docno is set but missing / wrong JC → latest PE for the JC (never silent planqty).
 * Do not SUM across stages — each PE is one process; sum would over-count.
 */
export async function findCardEntry(pjobcardno, docno = null) {
  const jc = String(pjobcardno || "").trim();
  if (!jc) return null;
  const id = Number(docno);

  if (id > 0) {
    const [byDoc] = await dbQuery(
      `SELECT docno, machine, oqty
       FROM ${T.ENTRY}
       WHERE docno = $1
         AND ${JC_KEY("pjobcardno")} = ${JC_KEY("$2")}
       LIMIT 1`,
      [id, jc]
    );
    if (byDoc) return byDoc;
    // Stale / wrong docno — fall through to latest PE for this JC (not planqty).
  }

  const [row] = await dbQuery(
    `SELECT docno, machine, oqty
     FROM ${T.ENTRY}
     WHERE ${JC_KEY("pjobcardno")} = ${JC_KEY("$1")}
     ORDER BY docdt DESC, shift ASC, docno DESC
     LIMIT 1`,
    [jc]
  );
  return row || null; // no PE → caller falls back to planqty
}

/**
 * Processes already run on this JC (Production Entry rproc) + latest PE date.
 * Root card: Status ✓ + DATE column from that PE (proc 1 PE → tick+date; proc 2 later → same).
 * A process may repeat in another stage: entries with rstage tick only that stage;
 * old entries (rstage NULL) tick every stage of the process, as before.
 * @returns {{ get(proccode: number, stageNo?: number): string | undefined }} latest PE date dd/mm/yyyy, undefined = no PE
 */
export async function findPeRunProcs(pjobcardno) {
  const byStage = new Map(); // "stage|proc" → yyyy-mm-dd
  const legacy = new Map(); // proc → yyyy-mm-dd (rstage NULL)
  const any = new Map(); // proc → yyyy-mm-dd (all entries)
  const jc = String(pjobcardno || "").trim();
  if (jc) {
    const rows = await dbQuery(
      `SELECT rproc, rstage, MAX(docdt)::text AS docdt
       FROM ${T.ENTRY}
       WHERE ${JC_KEY("pjobcardno")} = ${JC_KEY("$1")}
         AND rproc IS NOT NULL
         AND rproc > 0
       GROUP BY rproc, rstage`,
      [jc]
    );
    const keepMax = (map, key, day) => {
      if (!map.has(key) || day > map.get(key)) map.set(key, day);
    };
    for (const r of rows || []) {
      const code = Number(r.rproc);
      if (!(code > 0)) continue;
      const day = String(r.docdt || "").slice(0, 10);
      const stage = Number(r.rstage);
      if (stage > 0) keepMax(byStage, `${stage}|${code}`, day);
      else keepMax(legacy, code, day);
      keepMax(any, code, day);
    }
  }
  const fmt = (day) => {
    const m = String(day || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
    return m ? `${m[3]}/${m[2]}/${m[1]}` : "";
  };
  return {
    get(proccode, stageNo = null) {
      const code = Number(proccode);
      const stage = Number(stageNo);
      const day = stage > 0 ? byStage.get(`${stage}|${code}`) ?? legacy.get(code) : any.get(code);
      return day === undefined ? undefined : fmt(day);
    },
  };
}

/** Distinct MRN UIDs for coils issued to this job card (comma-separated when many). */
export async function findCoilHead(pjobcardno) {
  const rows = await dbQuery(
    `SELECT DISTINCT NULLIF(TRIM(c.mrn_uid::text), '') AS mrn_uid
     FROM ${R.COIL_TABLE} c
     JOIN ${R.OUT_ENTRY} o ON o.out_uid = c.out_uid
     WHERE COALESCE(o.is_deleted, false) = false
       AND ${JC_KEY("o.pjobcardno")} = ${JC_KEY("$1")}
       AND NULLIF(TRIM(c.mrn_uid::text), '') IS NOT NULL
     ORDER BY 1`,
    [pjobcardno]
  );
  const uids = [];
  for (const r of rows || []) {
    const u = String(r.mrn_uid ?? "").trim();
    if (u && !uids.includes(u)) uids.push(u);
  }
  return {
    mrn_uid: uids.length ? uids.join(", ") : null,
  };
}
