/**
 * rmstore_in_process_request → final layout (in_process_request.table.js) + live shop floor. Safe to re-run.
 *
 * Any old layout is copied once into a fresh table (one row per docno) and swapped in:
 *   legacy `ipr_uid` + `coils` JSON · old `_line` table · earlier tabular names / one row per coil.
 * `coils` = the coil list in the old format (old `coils` JSON kept as it was).
 * Then every boot: mixed-lot JC · reject scanned coil · docfile from documents · docno seq ·
 * indexes · shop floor refill.
 *
 * type: consume 1 · balance 2 (consume with leftover) · reassign 3 · reject_coil 4 · reject_lot 5 · return 6
 */
import dbQuery from "../../config/db/db.js";
import { renameTableIfExists, tableExists } from "../../config/db/ensureDbColumns.js";
import { RMSTORE_TABLES as T } from "../../config/db/dbTables.js";
import { docFileName } from "../../lib/documents/documents.config.js";
import { createRmStoreInProcessRequestTable } from "../../apps/rmstore/lib/config/tables/in-process-request/in_process_request.table.js";
import { syncRmstoreInProcessRequestDocnoSeq, syncRmstoreInProcessShopFloor } from "../../backfills/rmstoreInProcessShopFloorSync.js";

const TABLE = T.IN_PROCESS_REQUEST;
const TABLE_NEW = `${TABLE}_new`;
const LINE = `${TABLE}_line`;
const COIL = T.COIL_TABLE;
const OUT = T.OUT_ENTRY;
const OUT_COIL = T.OUT_ENTRY_SCANNED_COIL;

const COLUMN_ORDER = [
  "docno", "type", "typecode", "coilno", "mrn_uid", "qty_receive", "qty_consume", "jc", "machine",
  "coils", "docfile", "rjc", "rqty", "remark", "reason", "stage",
  "userc", "datec", "usere", "datee", "isapp", "usera", "datea", "isdel", "userd", "dated",
];

/** Source field → [type, current name, …old names]. `bal` = old balance column (qty_consume = receive − bal). */
const SRC = {
  docno: ["INTEGER", "docno", "ipr_uid"],
  type: ["TEXT", "type"],
  coilno: ["TEXT", "coilno", "coil_no_uid"],
  mrn_uid: ["TEXT", "mrn_uid"],
  qty_receive: ["NUMERIC", "qty_receive", "total_qty", "original_qty"],
  qty_consume: ["NUMERIC", "qty_consume", "consume_qty"],
  bal: ["NUMERIC", "balance_qty", "remaining_qty"],
  jc: ["TEXT", "jc", "pjobcardno"],
  machine: ["TEXT", "machine", "macname"],
  rjc: ["TEXT", "rjc", "reassign_pjobcardno"],
  docfile: ["JSONB", "docfile", "doc_files"],
  remark: ["TEXT", "remark", "remarks"],
  reason: ["TEXT", "reason"],
  stage: ["TEXT", "stage"],
  userc: ["TEXT", "userc", "created_by"],
  datec: ["TIMESTAMP", "datec", "created_at"],
  usere: ["TEXT", "usere", "updated_by"],
  datee: ["TIMESTAMP", "datee", "updated_at"],
  isapp: ["BOOLEAN", "isapp", "approved"],
  usera: ["TEXT", "usera", "approved_by"],
  datea: ["TIMESTAMP", "datea", "approved_at"],
  isdel: ["BOOLEAN", "isdel", "is_deleted"],
  userd: ["TEXT", "userd", "deleted_by"],
  dated: ["TIMESTAMP", "dated", "deleted_at"],
};

const REJECT = `('reject_coil', 'reject_lot')`;

/** One `coils` entry in the old format (same as slimCoilForStorage) from line columns. */
const oldCoilSql = ({ coilno, mrn, rcv, con, jc, machine, type }) => `jsonb_strip_nulls(jsonb_build_object(
  'coil_no_uid', ${coilno}, 'mrn_uid', ${mrn}, 'pjobcardno', ${jc}, 'macname', ${machine},
  'reassign', CASE WHEN ${type} = 'reassign' THEN true END,
  'qty', CASE WHEN COALESCE(${con}, 0) = 0 AND COALESCE(${rcv}, 0) <> 0 THEN ${rcv} END,
  'original_qty', CASE WHEN COALESCE(${con}, 0) <> 0 THEN ${rcv} END,
  'remaining_qty', CASE WHEN COALESCE(${con}, 0) <> 0 THEN ${rcv} - ${con} END))`;
const OLD_COIL_SQL = oldCoilSql({
  coilno: "coilno", mrn: "mrn_uid", rcv: "qty_receive", con: "qty_consume", jc: "jc", machine: "machine", type: "type",
});
const TYPECODE_SQL = `CASE ty WHEN 'consume' THEN 1 WHEN 'balance' THEN 2 WHEN 'reassign' THEN 3
  WHEN 'reject_coil' THEN 4 WHEN 'reject_lot' THEN 5 WHEN 'return' THEN 6 ELSE 0 END`;

async function columnsOf(table) {
  const rows = await dbQuery(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`,
    [table]
  );
  return (rows || []).map((r) => r.column_name);
}

/** `alias.col::type` for every existing name of `key` (first source wins), else NULL. */
function pick(sources, key) {
  const [type, ...names] = SRC[key];
  const parts = sources.flatMap(([alias, cols]) => names.filter((n) => cols.has(n)).map((n) => `${alias}.${n}::${type}`));
  return parts.length ? `COALESCE(${parts.join(", ")})` : `NULL::${type}`;
}

function selectList(sources, overrides = {}) {
  return Object.keys(SRC).map((k) => `${overrides[k] ?? pick(sources, k)} AS ${k}`).join(",\n      ");
}

/** One row per coil from whatever layout is there. */
async function sourceSql(cols) {
  const H = new Set(cols);
  const head = [["h", H]];

  if (H.has("coils")) {
    const orig = `COALESCE((e->>'original_qty')::numeric, (e->>'qty')::numeric, 0)`;
    const bal = `COALESCE((e->>'remaining_qty')::numeric, (e->>'balance_qty')::numeric, ${orig} - COALESCE((e->>'consumed_qty')::numeric, 0))`;
    const rj = (k) => (H.has("reassign_jc") ? `NULLIF(TRIM(h.reassign_jc->>'${k}'), '')` : "NULL");
    const el = (k) => `NULLIF(TRIM(e->>'${k}'), '')`;
    return `SELECT ${selectList(head, {
      coilno: `COALESCE(${el("coil_no_uid")}, '')`,
      mrn_uid: `COALESCE(${el("mrn_uid")}, ${pick(head, "mrn_uid")})`,
      qty_receive: orig,
      qty_consume: `COALESCE((e->>'consumed_qty')::numeric, ${orig} - ${bal})`,
      bal,
      jc: `COALESCE(${el("pjobcardno")}, ${rj("source_pjobcardno")})`,
      machine: `COALESCE(${el("macname")}, ${rj("source_macname")})`,
      rjc: `COALESCE(${el("reassign_pjobcardno")}, ${rj("pjobcardno")})`,
    })}
    FROM ${TABLE} h
    LEFT JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(h.coils) = 'array' THEN h.coils ELSE '[]'::jsonb END
    ) e ON true`;
  }

  const rows = `SELECT ${selectList(head)} FROM ${TABLE} h`;
  if (!(await tableExists(dbQuery, LINE))) return rows;

  const L = new Set(await columnsOf(LINE));
  const hDocno = pick(head, "docno");
  return `SELECT ${selectList([["l", L], ...head])}
    FROM ${LINE} l LEFT JOIN ${TABLE} h ON ${hDocno} = l.docno
    UNION ALL
    ${rows} WHERE NOT EXISTS (SELECT 1 FROM ${LINE} l WHERE l.docno = ${hDocno})`;
}

async function primaryKeyOf(table) {
  const rows = await dbQuery(
    `SELECT a.attname FROM pg_index i
     JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
     WHERE i.indrelid = $1::regclass AND i.indisprimary`,
    [table]
  );
  return (rows || []).map((r) => r.attname).sort().join(",");
}

/**
 * Copy into a fresh table in the final layout, then swap. Skipped when already final.
 * Old rows (any layout, one per coil) → staging lines → one row per docno: a single coil stays on the row,
 * more coils → coilno = '', qty totals. Every row: `coils` = the old `coils` JSON as it was (else built from the
 * lines in the same format). MRN-only lots (coilno = '') get their coils from `coil.ipr_uid = docno` (set when the
 * reject was approved).
 */
async function rebuildTable() {
  const cols = await columnsOf(TABLE);
  const hasLine = await tableExists(dbQuery, LINE);
  if (!hasLine && cols.join(",") === COLUMN_ORDER.join(",") && (await primaryKeyOf(TABLE)) === "docno") {
    return false;
  }

  const src = await sourceSql(cols);
  const coilKey = `COALESCE(NULLIF(TRIM(coilno), ''), '')`;
  const one = (col) => `CASE WHEN COUNT(DISTINCT ${col}) = 1 THEN MAX(${col}) END`;
  // Old `coils` JSON kept as it was (when it lists real coils); else the lines built above.
  const rawCoils = cols.includes("coils")
    ? `UPDATE ${TABLE_NEW} n SET coils = o.coils FROM ${TABLE} o
       WHERE ${pick([["o", new Set(cols)]], "docno")} = n.docno
         AND jsonb_typeof(o.coils) = 'array' AND jsonb_array_length(o.coils) > 0
         AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(o.coils) e WHERE COALESCE(TRIM(e->>'coil_no_uid'), '') = '');`
    : "";
  await dbQuery(`DROP TABLE IF EXISTS ${TABLE_NEW}`);
  await createRmStoreInProcessRequestTable(TABLE_NEW);
  // One DO block = one transaction (and dbQuery would append RETURNING * to a leading INSERT).
  await dbQuery(`
    DO $$
    BEGIN
      CREATE TEMP TABLE ipr_stage ON COMMIT DROP AS
      SELECT DISTINCT ON (docno, ${coilKey})
             docno, ty AS type, ${coilKey} AS coilno, NULLIF(TRIM(mrn_uid), '') AS mrn_uid,
             rcv AS qty_receive, con AS qty_consume, NULLIF(TRIM(jc), '') AS jc, NULLIF(TRIM(machine), '') AS machine,
             docfile, CASE WHEN ty = 'reassign' THEN rjc1 END AS rjc,
             remark, CASE WHEN ty IN ${REJECT} THEN NULLIF(TRIM(reason), '') END AS reason, stage,
             userc, datec, usere, datee, COALESCE(isapp, false) AS isapp, usera, datea,
             COALESCE(isdel, false) AS isdel, userd, dated
      FROM (
        SELECT s1.*,
          CASE
            WHEN t0 IN ('coil', 'reject_coil') THEN 'reject_coil'
            WHEN t0 IN ('lot', 'reject_lot') THEN 'reject_lot'
            WHEN t0 IN ('consume', 'balance') AND rjc1 IS NOT NULL THEN 'reassign'
            WHEN t0 IN ('consume', 'balance') THEN CASE WHEN rcv > con THEN 'balance' ELSE 'consume' END
            ELSE t0
          END AS ty
        FROM (
          SELECT s.*, t0, rcv, NULLIF(TRIM(s.rjc), '') AS rjc1,
            CASE
              WHEN t0 IN ('coil', 'lot', 'reject_coil', 'reject_lot') THEN 0
              WHEN s.bal IS NOT NULL THEN CASE WHEN t0 = 'return' AND s.bal = 0 THEN 0 ELSE GREATEST(0, rcv - s.bal) END
              ELSE GREATEST(0, COALESCE(s.qty_consume, 0))
            END AS con
          FROM (${src}) s,
          LATERAL (SELECT LOWER(TRIM(COALESCE(s.type, ''))) AS t0, COALESCE(s.qty_receive, 0) AS rcv) v
        ) s1
      ) s2
      WHERE docno IS NOT NULL
      ORDER BY docno, ${coilKey};

      INSERT INTO ipr_stage (docno, type, coilno, mrn_uid, qty_receive, qty_consume, docfile, remark, reason, stage,
                             userc, datec, usere, datee, isapp, usera, datea, isdel, userd, dated)
      SELECT h.docno, h.type, c.coil_no_uid, COALESCE(c.mrn_uid, h.mrn_uid), COALESCE(c.qty, 0), 0,
             h.docfile, h.remark, h.reason, h.stage,
             h.userc, h.datec, h.usere, h.datee, h.isapp, h.usera, h.datea, h.isdel, h.userd, h.dated
      FROM ipr_stage h
      JOIN ${COIL} c ON c.ipr_uid = h.docno AND NULLIF(TRIM(c.coil_no_uid), '') IS NOT NULL
      WHERE h.type = 'reject_lot' AND h.coilno = ''
        AND NOT EXISTS (SELECT 1 FROM ipr_stage x WHERE x.docno = h.docno AND x.coilno <> '');

      INSERT INTO ${TABLE_NEW} (${COLUMN_ORDER.join(", ")})
      SELECT docno, ty, ${TYPECODE_SQL}, CASE WHEN n = 1 THEN coil1 ELSE '' END, mrn_uid, rcv, con, jc, machine,
             lines, docfile,
             CASE WHEN ty = 'reassign' THEN rjc END, CASE WHEN ty = 'reassign' THEN GREATEST(0, rcv - con) END,
             remark, reason, stage, userc, datec, usere, datee, isapp, usera, datea, isdel, userd, dated
      FROM (
        SELECT docno,
          CASE
            WHEN bool_or(type = 'reassign') THEN 'reassign'
            WHEN bool_or(type IN ('consume', 'balance')) THEN
              CASE WHEN SUM(qty_receive) > SUM(qty_consume) THEN 'balance' ELSE 'consume' END
            ELSE MAX(type)
          END AS ty,
          COUNT(*) FILTER (WHERE coilno <> '') AS n,
          MAX(coilno) FILTER (WHERE coilno <> '') AS coil1,
          ${one("mrn_uid")} AS mrn_uid,
          COALESCE(SUM(qty_receive), 0) AS rcv,
          COALESCE(SUM(qty_consume), 0) AS con,
          ${one("jc")} AS jc,
          ${one("machine")} AS machine,
          jsonb_agg(${OLD_COIL_SQL} ORDER BY coilno) FILTER (WHERE coilno <> '') AS lines,
          (array_agg(docfile) FILTER (WHERE docfile IS NOT NULL))[1] AS docfile,
          MAX(rjc) AS rjc, MAX(remark) AS remark, MAX(reason) AS reason, MAX(stage) AS stage,
          MAX(userc) AS userc, MIN(datec) AS datec, MAX(usere) AS usere, MAX(datee) AS datee,
          bool_or(isapp) AS isapp, MAX(usera) AS usera, MAX(datea) AS datea,
          bool_and(isdel) AS isdel, MAX(userd) AS userd, MAX(dated) AS dated
        FROM ipr_stage
        GROUP BY docno
      ) g;
      ${rawCoils}
      DROP TABLE IF EXISTS ${LINE};
      DROP TABLE ${TABLE};
      ALTER TABLE ${TABLE_NEW} RENAME TO ${TABLE};
      ALTER TABLE ${TABLE} RENAME CONSTRAINT ${TABLE_NEW}_pkey TO ${TABLE}_pkey;
    END $$;
  `);
  return true;
}

/**
 * Mixed lot (shop-floor + store coils) with JC / machine on the row — store coils would read it from the row.
 * Move it onto the coils Store Out'd under that JC before the request and clear the row.
 */
async function splitMixedJc() {
  if (!(await tableExists(dbQuery, OUT)) || !(await tableExists(dbQuery, OUT_COIL))) return;
  const jcKey = (c) => `UPPER(REGEXP_REPLACE(TRIM(COALESCE(${c}, '')), '^JC[[:space:]\\-]*', '', 'i'))`;
  await dbQuery(`
    WITH line AS (
      SELECT h.docno, t.n, t.e, EXISTS (
               SELECT 1 FROM ${OUT} oe JOIN ${OUT_COIL} sc ON sc.out_uid = oe.out_uid
               WHERE oe.is_deleted = false AND sc.coil_no_uid = t.e->>'coil_no_uid' AND oe.created_at <= h.datec
                 AND ${jcKey("oe.pjobcardno")} = ${jcKey("h.jc")}
             ) AS floor
      FROM ${TABLE} h, jsonb_array_elements(h.coils) WITH ORDINALITY t(e, n)
      WHERE h.type = 'reject_lot' AND COALESCE(TRIM(h.coilno), '') = '' AND jsonb_typeof(h.coils) = 'array'
        AND jsonb_array_length(h.coils) > 1 AND NULLIF(TRIM(h.jc), '') IS NOT NULL
    ), fix AS (
      SELECT l.docno, jsonb_agg(
               CASE WHEN l.floor THEN jsonb_strip_nulls(jsonb_build_object('pjobcardno', h.jc, 'macname', h.machine)) || l.e
                    ELSE l.e END
               ORDER BY l.n) AS coils
      FROM line l JOIN ${TABLE} h ON h.docno = l.docno
      GROUP BY l.docno
      HAVING bool_or(l.floor) AND NOT bool_and(l.floor)
    )
    UPDATE ${TABLE} x SET coils = fix.coils, jc = NULL, machine = NULL FROM fix WHERE x.docno = fix.docno
  `);
}

/**
 * Multi-coil reject: `coilno` = the scanned coil (`is_seed_scan`, else first coil with JC + machine — own or the
 * row's). Its JC / machine go on the row (and on its `coils` entry when missing); other entries stay as they were.
 */
async function rejectSeedCoil() {
  await dbQuery(`
    UPDATE ${TABLE} x SET coilno = s.coilno
    FROM (
      SELECT DISTINCT ON (h.docno) h.docno, t.e->>'coil_no_uid' AS coilno
      FROM ${TABLE} h, jsonb_array_elements(h.coils) WITH ORDINALITY t(e, n)
      WHERE h.type IN ${REJECT} AND COALESCE(TRIM(h.coilno), '') = '' AND jsonb_typeof(h.coils) = 'array'
        AND jsonb_array_length(h.coils) > 1
        AND COALESCE(t.e->>'pjobcardno', h.jc) IS NOT NULL AND COALESCE(t.e->>'macname', h.machine) IS NOT NULL
      ORDER BY h.docno, (t.e->>'is_seed_scan' = 'true') DESC NULLS LAST, t.n
    ) s
    WHERE x.docno = s.docno
  `);
  await dbQuery(`
    UPDATE ${TABLE} x SET jc = s.jc, machine = s.machine, coils = s.coils
    FROM (
      SELECT h.docno, v.jc, v.machine, jsonb_agg(
               CASE WHEN t.e->>'coil_no_uid' = h.coilno
                    THEN t.e || jsonb_strip_nulls(jsonb_build_object('pjobcardno', v.jc, 'macname', v.machine))
                    ELSE t.e END
               ORDER BY t.n) AS coils
      FROM ${TABLE} h
      CROSS JOIN LATERAL (
        SELECT COALESCE(MAX(e->>'pjobcardno') FILTER (WHERE e->>'coil_no_uid' = h.coilno), h.jc) AS jc,
               COALESCE(MAX(e->>'macname') FILTER (WHERE e->>'coil_no_uid' = h.coilno), h.machine) AS machine
        FROM jsonb_array_elements(h.coils) e
      ) v
      CROSS JOIN LATERAL jsonb_array_elements(h.coils) WITH ORDINALITY t(e, n)
      WHERE h.type IN ${REJECT} AND COALESCE(TRIM(h.coilno), '') <> '' AND jsonb_typeof(h.coils) = 'array'
        AND jsonb_array_length(h.coils) > 1
      GROUP BY h.docno, v.jc, v.machine
    ) s
    WHERE x.docno = s.docno
      AND (x.coils IS DISTINCT FROM s.coils OR x.jc IS DISTINCT FROM s.jc OR x.machine IS DISTINCT FROM s.machine)
  `);
}

/**
 * Already-converted table (earlier 5.2.16 build: `json`, multi-coil only, new keys) → `coils` in the old format.
 * Rows without a list get their row as a 1-coil list.
 */
async function jsonToCoils() {
  const cols = await columnsOf(TABLE);
  if (!cols.includes("json") || cols.includes("coils") || !cols.includes("docno")) return;
  const line = (e) =>
    oldCoilSql({
      coilno: `${e}->>'coilno'`, mrn: `NULLIF(${e}->>'mrn_uid', '')`, rcv: `(${e}->>'qty_receive')::numeric`,
      con: `(${e}->>'qty_consume')::numeric`, jc: `NULLIF(${e}->>'jc', '')`, machine: `NULLIF(${e}->>'machine', '')`, type: "h.type",
    });
  const row = oldCoilSql({
    coilno: "h.coilno", mrn: "h.mrn_uid", rcv: "h.qty_receive", con: "h.qty_consume", jc: "h.jc", machine: "h.machine", type: "h.type",
  });
  await dbQuery(`
    DO $$
    BEGIN
      DROP TRIGGER IF EXISTS tr_rmstore_sf_ipr ON ${TABLE}; -- reads json; recreated by the shop floor sync below
      ALTER TABLE ${TABLE} RENAME COLUMN json TO coils;
      DROP INDEX IF EXISTS rmstore_ipr_multi_idx;
      UPDATE ${TABLE} h SET coils = CASE
          WHEN jsonb_typeof(h.coils) = 'array' AND jsonb_array_length(h.coils) > 0
            THEN (SELECT jsonb_agg(${line("t.e")} ORDER BY t.n) FROM jsonb_array_elements(h.coils) WITH ORDINALITY t(e, n))
          WHEN COALESCE(h.coilno, '') <> '' THEN jsonb_build_array(${row})
        END;
    END $$;
  `);
}

/** `docfile` empty → active `documents` rows of the request (same names as uploads write). */
async function syncDocfile() {
  if (!(await tableExists(dbQuery, "documents"))) return;
  const docs = await dbQuery(
    `SELECT d.mod_ref::text AS ref, d.uuid, d.doc_path FROM documents d
     WHERE d.mod_type = 'rm_in_process_request' AND d.status = true
       AND EXISTS (SELECT 1 FROM ${TABLE} r WHERE r.docno::text = d.mod_ref::text AND r.docfile IS NULL)
     ORDER BY d.created_at, d.uuid`
  );
  const byDocno = new Map();
  for (const d of docs || []) {
    if (!byDocno.has(d.ref)) byDocno.set(d.ref, []);
    byDocno.get(d.ref).push(docFileName(d));
  }
  for (const [docno, names] of byDocno) {
    await dbQuery(`UPDATE ${TABLE} SET docfile = $2::jsonb WHERE docno::text = $1 AND docfile IS NULL`, [
      docno,
      JSON.stringify(names.filter(Boolean)),
    ]);
  }
}

export default async function up() {
  await renameTableIfExists(dbQuery, "rmstore_in_process_request_pending_shop_floor", T.IN_PROCESS_SHOP_FLOOR);
  await renameTableIfExists(dbQuery, "rmstore_ipr_pending_sf", T.IN_PROCESS_SHOP_FLOOR);
  if (!(await tableExists(dbQuery, TABLE))) return;

  await jsonToCoils();
  await rebuildTable();
  await splitMixedJc();
  await rejectSeedCoil();
  await syncDocfile();
  // Old multipart saves stored an empty remark as the text "null".
  await dbQuery(`UPDATE ${TABLE} SET remark = NULL WHERE LOWER(TRIM(remark)) IN ('null', 'undefined', '')`);

  await dbQuery(`
    DROP INDEX IF EXISTS rmstore_ipr_created_at_idx;
    DROP INDEX IF EXISTS rmstore_ipr_docno_idx;
    DROP INDEX IF EXISTS rmstore_ipr_multi_idx;
    CREATE INDEX IF NOT EXISTS rmstore_ipr_datec_idx ON ${TABLE}(datec DESC) WHERE isdel = false;
    CREATE INDEX IF NOT EXISTS rmstore_ipr_coilno_idx ON ${TABLE}(coilno) WHERE isdel = false;
  `);
  await syncRmstoreInProcessRequestDocnoSeq();
  await syncRmstoreInProcessShopFloor();
}

// Manual run after a version bump: `node src/migrations/v5.2.16/03_rmstoreInProcessRequest.js`
if (String(process.argv[1] || "").replace(/\\/g, "/").endsWith("/v5.2.16/03_rmstoreInProcessRequest.js")) {
  up()
    .then(() => {
      console.log("✅ 03_rmstoreInProcessRequest done");
      process.exit(0);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
