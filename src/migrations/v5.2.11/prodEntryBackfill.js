/**
 * v5.2.11 — prod_entry backfill (idempotent):
 *   · coildocnos TEXT (from coil_uids / coil_no_uid)
 *   · column order = entry.table.js (oqty → i4qty → outbin → inbin → coildocnos → remark → audit)
 */
import dbQuery, { withTransaction } from "../../config/db/db.js";
import { PRODUCTION_TABLES as T } from "../../config/db/dbTables.js";
import { columnExists, dropColumnIfExists, dropIndexesIfExist, ensureColumns, patchCol, renameColumnIfExists, runIfColumnExists } from "../../config/db/ensureDbColumns.js";

const TABLE = T.ENTRY;
const STEM = "prod_entry";
const STAGING = "prod_entry__reorder_src";

const COLS = [
  "docno",
  "docdt",
  "dept",
  "pjobcardno",
  "itemdcode",
  "shift",
  "starttime",
  "endtime",
  "rproc",
  "nproc",
  "opid",
  "opname",
  "qcid",
  "qcname",
  "machine",
  "cavity",
  "cycle",
  "tqty",
  "pqty",
  "lqty",
  "rqty",
  "oqty",
  "i4qty",
  "outbin",
  "inbin",
  "coildocnos",
  "remark",
  "userc",
  "datec",
  "usere",
  "datee",
  "usera",
  "datea",
];

async function listColumns(client, table = STEM) {
  const { rows } = await client.query(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = $1
     ORDER BY ordinal_position`,
    [table]
  );
  return rows.map((r) => r.column_name);
}

function orderOk(names) {
  return names.length === COLS.length && COLS.every((c, i) => names[i] === c);
}

function coilSelect(src) {
  const has = (n) => src.includes(n);
  if (has("coildocnos")) return "coildocnos";
  if (has("coil_uids")) return "coil_uids::text";
  if (has("coil_no_uid")) return "NULLIF(BTRIM(coil_no_uid::text), '')";
  return "NULL::text";
}

function copySelect(col, src) {
  if (col === "coildocnos") return coilSelect(src);
  if (!src.includes(col)) throw new Error(`prod_entry backfill: missing "${col}"`);
  return col;
}

async function patchCoilColumn() {
  await renameColumnIfExists(dbQuery, TABLE, "coil_uids", "coildocnos");
  await ensureColumns(dbQuery, TABLE, [patchCol("coildocnos", "TEXT")]);

  await runIfColumnExists(dbQuery, TABLE, "coil_no_uid", async () => {
    await dbQuery(
      `UPDATE ${TABLE}
       SET coildocnos = TRIM(coil_no_uid)
       WHERE NULLIF(TRIM(coil_no_uid), '') IS NOT NULL
         AND NULLIF(TRIM(COALESCE(coildocnos, '')), '') IS NULL`
    );
    await dropColumnIfExists(dbQuery, TABLE, "coil_no_uid");
  });

  await dropIndexesIfExist(dbQuery, ["prod_entry_coil_no_uid_idx", "prod_entry_coil_uids_gin_idx"]);
}

async function reorderIfNeeded() {
  const left = await dbQuery(
    `SELECT 1 FROM information_schema.tables
     WHERE table_schema = 'public' AND table_name = $1 LIMIT 1`,
    [STAGING]
  );
  if (left?.length) {
    throw new Error(`${STAGING} exists — fix manually then restart`);
  }

  await withTransaction(async (client) => {
    const current = await listColumns(client);
    if (orderOk(current)) return;

    const src = [...current];
    await client.query(`ALTER TABLE ${TABLE} RENAME TO ${STAGING}`);
    await client.query(`
      CREATE TABLE ${TABLE} (
        docno SERIAL PRIMARY KEY,
        docdt DATE NOT NULL,
        dept SMALLINT NOT NULL DEFAULT 0,
        pjobcardno VARCHAR(30),
        itemdcode INTEGER,
        shift SMALLINT NOT NULL,
        starttime TIMESTAMP,
        endtime TIMESTAMP,
        rproc INTEGER,
        nproc INTEGER,
        opid VARCHAR(200),
        opname TEXT,
        qcid VARCHAR(50),
        qcname VARCHAR(100),
        machine INTEGER NOT NULL,
        cavity VARCHAR(50),
        cycle INTEGER,
        tqty NUMERIC(12,2) DEFAULT 0,
        pqty NUMERIC(12,2) DEFAULT 0,
        lqty NUMERIC(12,2) DEFAULT 0,
        rqty NUMERIC(12,2) DEFAULT 0,
        oqty NUMERIC(12,2) DEFAULT 0,
        i4qty NUMERIC(12,2) DEFAULT 0,
        outbin TEXT,
        inbin TEXT,
        coildocnos TEXT,
        remark TEXT,
        userc TEXT,
        datec TIMESTAMP DEFAULT NOW(),
        usere TEXT,
        datee TIMESTAMP,
        usera TEXT,
        datea TIMESTAMP
      )`);

    const cols = COLS.join(", ");
    const sel = COLS.map((c) => copySelect(c, src)).join(", ");
    await client.query(`INSERT INTO ${TABLE} (${cols}) SELECT ${sel} FROM ${STAGING}`);
    await client.query(`DROP TABLE ${STAGING}`);

    await client.query(
      `SELECT setval(pg_get_serial_sequence($1, 'docno'), GREATEST(COALESCE((SELECT MAX(docno) FROM ${TABLE}), 1)), true)`,
      [STEM]
    );

    await client.query(`CREATE INDEX IF NOT EXISTS prod_entry_docdt_idx ON ${TABLE} (docdt)`);
    await client.query(
      `CREATE INDEX IF NOT EXISTS prod_entry_pjc_idx ON ${TABLE} (pjobcardno) WHERE pjobcardno IS NOT NULL`
    );
    await client.query(`CREATE INDEX IF NOT EXISTS prod_entry_datec_idx ON ${TABLE} (datec DESC)`);
  });
}

export default async function prodEntryBackfill() {
  if (!(await columnExists(dbQuery, TABLE, "docno"))) return;
  await patchCoilColumn();
  await reorderIfNeeded();
}