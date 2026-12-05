/**
 * v5.2.10 — tray / entry / bin renames (idempotent boot patch).
 * Schema CREATE stays in table.js only.
 *
 * ims_tray_master      · qty→aqty · lid→locid · +entrytype,ref,mqty
 * prod_entry           · short final cols (rproc/opid/tqty/…/i4qty · userc/datec)
 * prod_bin_transaction · rename from prod_bin_manage · short cols · hard delete
 * prod_entry_log       · slim cols + detail JSONB (no flat qty/bin cols)
 */
import dbQuery from "../../config/db/db.js";
import { IMS_TABLES, PRODUCTION_TABLES as T } from "../../config/db/dbTables.js";
import { columnExists, dropColumnIfExists, dropIndexesIfExist, ensureColumns, ensureColumnType, ensureIndexes, patchCol, renameColumnIfExists } from "../../config/db/ensureDbColumns.js";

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

/** Rename prod_bin_manage → prod_bin_transaction when needed. Drop draft `prod_transaction` (never the register). */
async function renameBinManageToTransaction() {
  // Draft separate txn table was abandoned — register is prod_bin_transaction only.
  if (await tableOk("prod_transaction")) {
    await dbQuery(`DROP TABLE IF EXISTS prod_transaction`);
  }

  const hasOld = await tableOk("prod_bin_manage");
  const hasNew = await tableOk("prod_bin_transaction");
  if (hasOld && !hasNew) {
    await dbQuery(`ALTER TABLE prod_bin_manage RENAME TO prod_bin_transaction`);
    return;
  }
  if (hasOld && hasNew) {
    const rows = await dbQuery(`SELECT COUNT(*)::int AS n FROM prod_bin_transaction`);
    const n = Number(rows?.[0]?.n) || 0;
    if (n === 0) {
      await dbQuery(`DROP TABLE prod_bin_transaction`);
      await dbQuery(`ALTER TABLE prod_bin_manage RENAME TO prod_bin_transaction`);
    }
  }
}

async function patchBin() {
  const TABLE = T.BIN_TRANSACTION;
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

/**
 * Slim prod_entry_log: entrydoc/type/pjobcardno/detail/datec/userc.
 * If legacy flat cols still exist, pack once into compact detail JSON, then drop them.
 * detail shape: { summary, machine, shift, prd, ok, rej, lose, inbin?, outbin?, remark? }
 * (jc stays on column pjobcardno only — not inside detail)
 */
async function patchEntryLog() {
  const TABLE = T.ENTRY_LOG;

  await renameColumnIfExists(dbQuery, TABLE, "jc", "pjobcardno");
  await renameColumnIfExists(dbQuery, TABLE, "created_at", "datec");
  await renameColumnIfExists(dbQuery, TABLE, "created_by", "userc");

  await ensureColumns(dbQuery, TABLE, [
    patchCol("entrydoc", "INTEGER"),
    patchCol("type", "VARCHAR(24)"),
    patchCol("pjobcardno", "VARCHAR(50)"),
    patchCol("detail", "JSONB NOT NULL DEFAULT '{}'::jsonb"),
    patchCol("datec", "TIMESTAMPTZ NOT NULL DEFAULT NOW()"),
    patchCol("userc", "VARCHAR(100)"),
  ]);

  const has = {
    machine: await columnExists(dbQuery, TABLE, "machine"),
    shift: await columnExists(dbQuery, TABLE, "shift"),
    prdqty: await columnExists(dbQuery, TABLE, "prdqty"),
    okqty: await columnExists(dbQuery, TABLE, "okqty"),
    rejqty: await columnExists(dbQuery, TABLE, "rejqty"),
    loseqty: await columnExists(dbQuery, TABLE, "loseqty"),
    summary: await columnExists(dbQuery, TABLE, "summary"),
    remark: await columnExists(dbQuery, TABLE, "remark"),
    note: await columnExists(dbQuery, TABLE, "note"),
    inbin: await columnExists(dbQuery, TABLE, "inbin"),
    outbin: await columnExists(dbQuery, TABLE, "outbin"),
    data: await columnExists(dbQuery, TABLE, "data"),
  };

  if (Object.values(has).some(Boolean)) {
    // Pack legacy flat / data JSON → compact detail (skip rows that already have useful detail)
    await dbQuery(`
      UPDATE ${TABLE} t
      SET detail = (
        jsonb_strip_nulls(
          COALESCE(t.detail, '{}'::jsonb)
          ${has.data ? `|| CASE WHEN jsonb_typeof(t.data) = 'object' THEN t.data ELSE '{}'::jsonb END` : ""}
          || jsonb_build_object(
            'summary', COALESCE(
              NULLIF(t.detail->>'summary', ''),
              ${has.data ? `NULLIF(t.data->>'summary', '')` : "NULL"},
              ${has.summary ? `NULLIF(TRIM(COALESCE(t.summary, '')), '')` : "NULL"},
              CASE
                WHEN t.entrydoc IS NOT NULL THEN
                  INITCAP(LOWER(COALESCE(t.type, 'entry'))) || ' entry, id ' || t.entrydoc::text
                ELSE INITCAP(LOWER(COALESCE(t.type, 'entry'))) || ' entry'
              END
            ),
            'machine', COALESCE(
              (NULLIF(t.detail->>'machine', ''))::int,
              ${has.data ? `(NULLIF(t.data->>'machine', ''))::int` : "NULL"},
              ${has.machine ? "t.machine" : "NULL"}
            ),
            'shift', COALESCE(
              (NULLIF(t.detail->>'shift', ''))::int,
              ${has.data ? `(NULLIF(t.data->>'shift', ''))::int` : "NULL"},
              ${has.shift ? "t.shift" : "NULL"}
            ),
            'prd', COALESCE(
              (NULLIF(COALESCE(t.detail->>'prd', t.detail->>'prdqty'), ''))::numeric,
              ${has.data ? `(NULLIF(COALESCE(t.data->>'prd', t.data->>'prdqty'), ''))::numeric` : "NULL"},
              ${has.prdqty ? "t.prdqty" : "NULL"}
            ),
            'ok', COALESCE(
              (NULLIF(COALESCE(t.detail->>'ok', t.detail->>'okqty'), ''))::numeric,
              ${has.data ? `(NULLIF(COALESCE(t.data->>'ok', t.data->>'okqty'), ''))::numeric` : "NULL"},
              ${has.okqty ? "t.okqty" : "NULL"}
            ),
            'rej', COALESCE(
              (NULLIF(COALESCE(t.detail->>'rej', t.detail->>'rejqty'), ''))::numeric,
              ${has.data ? `(NULLIF(COALESCE(t.data->>'rej', t.data->>'rejqty'), ''))::numeric` : "NULL"},
              ${has.rejqty ? "t.rejqty" : "NULL"}
            ),
            'lose', COALESCE(
              (NULLIF(COALESCE(t.detail->>'lose', t.detail->>'loseqty'), ''))::numeric,
              ${has.data ? `(NULLIF(COALESCE(t.data->>'lose', t.data->>'loseqty'), ''))::numeric` : "NULL"},
              ${has.loseqty ? "t.loseqty" : "NULL"}
            ),
            'inbin', COALESCE(
              NULLIF(t.detail->>'inbin', ''),
              ${has.data ? `NULLIF(t.data->>'inbin', '')` : "NULL"},
              ${has.inbin ? `NULLIF(TRIM(COALESCE(t.inbin::text, '')), '')` : "NULL"}
            ),
            'outbin', COALESCE(
              NULLIF(t.detail->>'outbin', ''),
              ${has.data ? `NULLIF(t.data->>'outbin', '')` : "NULL"},
              ${has.outbin ? `NULLIF(TRIM(COALESCE(t.outbin::text, '')), '')` : "NULL"}
            ),
            'remark', COALESCE(
              NULLIF(t.detail->>'remark', ''),
              ${has.data ? `NULLIF(COALESCE(t.data->>'remark', t.data->>'note'), '')` : "NULL"},
              ${has.remark ? `NULLIF(TRIM(COALESCE(t.remark, '')), '')` : "NULL"},
              ${has.note ? `NULLIF(TRIM(COALESCE(t.note, '')), '')` : "NULL"}
            )
          )
        )
        - 'jc' - 'pjobcardno' - 'prdqty' - 'okqty' - 'rejqty' - 'loseqty'
        - 'binmode' - 'binqty' - 'note' - 'entrydoc' - 'type'
      )
      WHERE t.detail IS NULL
         OR t.detail = '{}'::jsonb
         OR NOT (
           jsonb_exists(t.detail, 'summary')
           OR jsonb_exists(t.detail, 'ok')
           OR jsonb_exists(t.detail, 'prd')
           OR jsonb_exists(t.detail, 'outbin')
         );
    `).catch((err) => {
      console.error("[v5.2.10] prod_entry_log detail pack skipped:", err?.message || err);
    });
  }

  // Always strip jc/pjobcardno from detail (lives on column only)
  // Avoid jsonb `?` — dbQuery turns `?` into `$1` placeholders.
  await dbQuery(`
    UPDATE ${TABLE}
    SET detail = detail - 'jc' - 'pjobcardno'
    WHERE jsonb_exists(detail, 'jc') OR jsonb_exists(detail, 'pjobcardno')
  `).catch(() => {});

  for (const name of [
    "data",
    "machine",
    "shift",
    "prdqty",
    "okqty",
    "rejqty",
    "loseqty",
    "binmode",
    "inbin",
    "outbin",
    "binqty",
    "note",
    "remark",
    "summary",
    "jc",
  ]) {
    await dropColumnIfExists(dbQuery, TABLE, name);
  }

  await ensureIndexes(dbQuery, [
    `CREATE INDEX IF NOT EXISTS prod_entry_log_datec_idx ON ${TABLE} (datec DESC)`,
    `CREATE INDEX IF NOT EXISTS prod_entry_log_entry_idx ON ${TABLE} (entrydoc, datec DESC)`,
    `CREATE INDEX IF NOT EXISTS prod_entry_log_pjc_idx ON ${TABLE} (pjobcardno) WHERE pjobcardno IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS prod_entry_log_type_idx ON ${TABLE} (type)`,
  ]);
}

export default async function up() {
  if (await tableOk("ims_tray_master")) await patchTray();
  if (await tableOk("prod_entry")) await patchEntry();
  await renameBinManageToTransaction();
  if (await tableOk("prod_bin_transaction")) await patchBin();
  if (await tableOk("prod_entry_log")) await patchEntryLog();
}
