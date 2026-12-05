/**
 * v5.2.10 — tray / entry / bin renames (idempotent boot patch).
 * Schema CREATE stays in table.js only.
 *
 * ims_tray_master      · qty→aqty · lid→locid · +entrytype,ref,mqty
 * prod_entry           · short final cols (rproc/opid/tqty/…/i4qty · userc/datec)
 * prod_bin_tx · rename from prod_bin_manage / prod_bin_transaction · short cols · hard delete
 * (prod_entry_log dropped — see dropProdEntryLog.js)
 */
import dbQuery from "../../config/db/db.js";
import { IMS_TABLES, PRODUCTION_TABLES as T } from "../../config/db/dbTables.js";
import { columnExists, dropColumnIfExists, dropIndexesIfExist, ensureColumns, ensureColumnType, ensureIndexes, patchCol, renameColumnIfExists, renameTableIfExists } from "../../config/db/ensureDbColumns.js";

async function tableOk(name) {
  const rows = await dbQuery(
    `SELECT 1 FROM information_schema.tables
     WHERE table_schema = 'public' AND table_name = $1 LIMIT 1`,
    [name],
  );
  return Array.isArray(rows) && rows.length > 0;
}

async function patchTray() {
  const TABLE = IMS_TABLES.TRAY_MASTER;
  await renameColumnIfExists(dbQuery, TABLE, "job_card_no", "pjobcardno");
  await renameColumnIfExists(dbQuery, TABLE, "location_id", "lid");
  await renameColumnIfExists(dbQuery, TABLE, "lid", "locid");

  await ensureColumns(dbQuery, TABLE, [
    patchCol("pjobcardno", "VARCHAR(50)"),
    patchCol("entrytype", "VARCHAR(30)"),
    patchCol("ref", "VARCHAR(50)"),
    patchCol("aqty", "NUMERIC(14, 3)"),
    patchCol("mqty", "NUMERIC(14, 3)"),
    patchCol("locid", "INTEGER"),
  ]);

  if (await columnExists(dbQuery, TABLE, "qty")) {
    await dbQuery(
      `UPDATE ${TABLE}
       SET aqty = qty
       WHERE aqty IS NULL AND qty IS NOT NULL`,
    );
    await dropColumnIfExists(dbQuery, TABLE, "qty");
  }

  await dropIndexesIfExist(dbQuery, ["tray_master_lid_idx"]);
  await ensureIndexes(dbQuery, [
    `CREATE INDEX IF NOT EXISTS tray_master_pjobcardno_idx ON ${TABLE} (pjobcardno) WHERE pjobcardno IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS tray_master_locid_idx ON ${TABLE} (locid) WHERE locid IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS tray_master_entrytype_idx ON ${TABLE} (entrytype) WHERE entrytype IS NOT NULL`,
  ]);
}

async function patchEntry() {
  const TABLE = T.ENTRY;

  // 1) Earlier 5.2.10 renames
  await renameColumnIfExists(dbQuery, TABLE, "jc", "pjobcardno");
  await renameColumnIfExists(dbQuery, TABLE, "shift_start", "starttime");
  await renameColumnIfExists(dbQuery, TABLE, "shift_end", "endtime");
  await renameColumnIfExists(dbQuery, TABLE, "loose_qty", "lose_qty");

  // bin → outbin: rename when outbin missing; else copy into empty outbin then drop bin
  if (await columnExists(dbQuery, TABLE, "bin")) {
    await ensureColumnType(dbQuery, TABLE, "bin", "text");
    if (!(await columnExists(dbQuery, TABLE, "outbin"))) {
      await renameColumnIfExists(dbQuery, TABLE, "bin", "outbin");
    } else {
      await dbQuery(
        `UPDATE ${TABLE}
         SET outbin = COALESCE(NULLIF(BTRIM(outbin), ''), bin::text)
         WHERE bin IS NOT NULL AND BTRIM(bin::text) <> ''`,
      );
      await dropColumnIfExists(dbQuery, TABLE, "bin");
    }
  }

  // 2) Final short names (idempotent — skip if already renamed)
  const short = [
    ["run_proc", "rproc"],
    ["next_proc", "nproc"],
    ["operator_id", "opid"],
    ["operator", "opname"],
    ["qc_person_id", "qcid"],
    ["qc_person", "qcname"],
    ["target_qty", "tqty"],
    ["prd_qty", "pqty"],
    ["lose_qty", "lqty"],
    ["rej_qty", "rqty"],
    ["ok_qty", "oqty"],
    ["4oqty", "i4qty"],
    ["ind4", "i4qty"],
    ["industry40", "i4qty"],
    ["industry_4_0", "i4qty"],
    ["i40qty", "i4qty"],
    ["created_by", "userc"],
    ["created_at", "datec"],
    ["updated_by", "usere"],
    ["updated_at", "datee"],
    ["approved_by", "usera"],
    ["approved_at", "datea"],
    ["deleted_by", "userd"],
    ["deleted_at", "dated"],
  ];
  for (const [from, to] of short) {
    await renameColumnIfExists(dbQuery, TABLE, from, to);
  }

  // 3) Ensure final cols exist (new DB already has them from table.js)
  await ensureColumns(dbQuery, TABLE, [
    patchCol("pjobcardno", "VARCHAR(30)"),
    patchCol("starttime", "TIMESTAMP"),
    patchCol("endtime", "TIMESTAMP"),
    patchCol("rproc", "INTEGER"),
    patchCol("nproc", "INTEGER"),
    patchCol("opid", "VARCHAR(200)"),
    patchCol("opname", "TEXT"),
    patchCol("qcid", "VARCHAR(50)"),
    patchCol("qcname", "VARCHAR(100)"),
    patchCol("tqty", "NUMERIC(12,2) DEFAULT 0"),
    patchCol("pqty", "NUMERIC(12,2) DEFAULT 0"),
    patchCol("lqty", "NUMERIC(12,2) DEFAULT 0"),
    patchCol("rqty", "NUMERIC(12,2) DEFAULT 0"),
    patchCol("oqty", "NUMERIC(12,2) DEFAULT 0"),
    patchCol("i4qty", "NUMERIC(12,2) DEFAULT 0"),
    patchCol("inbin", "TEXT"),
    patchCol("outbin", "TEXT"),
    patchCol("userc", "TEXT"),
    patchCol("datec", "TIMESTAMP DEFAULT NOW()"),
    patchCol("usere", "TEXT"),
    patchCol("datee", "TIMESTAMP"),
    patchCol("usera", "TEXT"),
    patchCol("datea", "TIMESTAMP"),
    patchCol("userd", "TEXT"),
    patchCol("dated", "TIMESTAMP"),
  ]);

  await ensureIndexes(dbQuery, [
    `CREATE INDEX IF NOT EXISTS prod_entry_docdt_idx ON ${TABLE} (docdt)`,
    `CREATE INDEX IF NOT EXISTS prod_entry_pjc_idx ON ${TABLE} (pjobcardno) WHERE pjobcardno IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS prod_entry_datec_idx ON ${TABLE} (datec DESC)`,
  ]);
}

/** Rename legacy register names → prod_bin_tx. Drop draft `prod_transaction`. */
async function renameBinManageToTx() {
  if (await tableOk("prod_transaction")) {
    await dbQuery(`DROP TABLE IF EXISTS prod_transaction`);
  }
  await renameTableIfExists(dbQuery, "prod_bin_manage", "prod_bin_tx");
  await renameTableIfExists(dbQuery, "prod_bin_transaction", "prod_bin_tx");
}

async function patchBin() {
  const TABLE = T.BIN_TX;
  await renameColumnIfExists(dbQuery, TABLE, "id", "docno");
  await renameColumnIfExists(dbQuery, TABLE, "start_bin", "inbin");
  await renameColumnIfExists(dbQuery, TABLE, "end_bin", "outbin");
  await renameColumnIfExists(dbQuery, TABLE, "remark", "note");
  await renameColumnIfExists(dbQuery, TABLE, "created_at", "datec");
  await renameColumnIfExists(dbQuery, TABLE, "created_by", "userc");
  await renameColumnIfExists(dbQuery, TABLE, "updated_at", "datee");
  await renameColumnIfExists(dbQuery, TABLE, "updated_by", "usere");

  await ensureColumns(dbQuery, TABLE, [
    patchCol("type", "TEXT NOT NULL DEFAULT 'assign'"),
    patchCol("pjobcardno", "VARCHAR(50)"),
    patchCol("maccode", "INTEGER"),
    patchCol("bindocno", "INTEGER"),
    patchCol("inbin", "INTEGER"),
    patchCol("outbin", "INTEGER"),
    patchCol("qty", "NUMERIC(14, 3)"),
    patchCol("note", "TEXT"),
    patchCol("datec", "TIMESTAMPTZ DEFAULT NOW()"),
    patchCol("userc", "VARCHAR(100)"),
    patchCol("datee", "TIMESTAMPTZ"),
    patchCol("usere", "VARCHAR(100)"),
    patchCol("datea", "TIMESTAMPTZ"),
    patchCol("usera", "VARCHAR(100)"),
  ]);

  await dropColumnIfExists(dbQuery, TABLE, "mode");
  await dropColumnIfExists(dbQuery, TABLE, "data");
  await dropColumnIfExists(dbQuery, TABLE, "start_bin");
  await dropColumnIfExists(dbQuery, TABLE, "end_bin");
  await dropColumnIfExists(dbQuery, TABLE, "remark");
  await dropColumnIfExists(dbQuery, TABLE, "is_deleted");
  await dropColumnIfExists(dbQuery, TABLE, "deleted_by");
  await dropColumnIfExists(dbQuery, TABLE, "deleted_at");

  await dropIndexesIfExist(dbQuery, [
    "prod_bin_manage_created_at_idx",
    "prod_bin_manage_end_bin_idx",
    "prod_bin_manage_start_bin_idx",
    "prod_bin_manage_docno_idx",
    "prod_bin_manage_datec_idx",
    "prod_bin_manage_outbin_idx",
    "prod_bin_manage_inbin_idx",
    "prod_bin_manage_pjc_idx",
    "prod_bin_manage_mac_idx",
    "prod_bin_manage_bindoc_idx",
    "prod_bin_tx_datec_idx",
    "prod_bin_tx_outbin_idx",
    "prod_bin_tx_inbin_idx",
    "prod_bin_tx_pjc_idx",
    "prod_bin_tx_mac_idx",
    "prod_bin_tx_bindoc_idx",
  ]);

  await ensureIndexes(dbQuery, [
    `CREATE INDEX IF NOT EXISTS prod_bin_tx_datec_idx ON ${TABLE} (datec DESC)`,
    `CREATE INDEX IF NOT EXISTS prod_bin_tx_outbin_idx ON ${TABLE} (outbin, docno DESC)`,
    `CREATE INDEX IF NOT EXISTS prod_bin_tx_inbin_idx ON ${TABLE} (inbin)`,
    `CREATE INDEX IF NOT EXISTS prod_bin_tx_pjc_idx ON ${TABLE} (pjobcardno) WHERE pjobcardno IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS prod_bin_tx_mac_idx ON ${TABLE} (maccode) WHERE maccode IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS prod_bin_tx_bindoc_idx ON ${TABLE} (bindocno) WHERE bindocno IS NOT NULL`,
  ]);
}

export default async function up() {
  if (await tableOk("ims_tray_master")) await patchTray();
  if (await tableOk("prod_entry")) await patchEntry();
  await renameBinManageToTx();
  if (await tableOk("prod_bin_tx")) await patchBin();
}
