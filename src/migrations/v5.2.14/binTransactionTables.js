/**
 * v5.2.14 AUTO migration — bin tables: clear names + the log keeps only bin entries (aqty / mqty).
 *   1. prod_bin_tx     → prod_bin_transaction      (register)
 *      prod_bin_tx_log → prod_bin_transaction_log  (log)      — index / sequence names follow
 *   2. log columns bindocno / bincode / aqty / mqty (table patch)
 *   3. old log rows that only have qty → bin entries, then drop column qty:
 *        assign = in (aqty) · relieve = out (mqty) · transfer = out row for the from-bin + in row for the to-bin
 *        note "action=reverse" = negative (undo) · other events (delete / location) stay plain rows
 *
 * Safe to re-run (each step checks the current state). Runs before initProductionDB (config/db/initDB.js),
 * so on a normal deploy only the old tables exist and are renamed. If both old and new tables already exist:
 *   - one of them empty → the empty one is dropped
 *   - log with data in both → old rows are moved into the new log (log docno is not referenced anywhere)
 *   - register with data in both → stop (register docno is used as ref on bins / log rows; merge by hand)
 */
import { withTransaction } from "../../config/db/db.js";
import { IMS_TABLES, PRODUCTION_TABLES as T } from "../../config/db/dbTables.js";
import { createProdBinTransactionTable } from "../../apps/production/lib/config/tables/bin-transaction/bin_transaction.table.js";
import { createProdBinTxLogTable } from "../../apps/production/lib/config/tables/bin-transaction/bin_tx_log.table.js";

const OLD_REGISTER = "prod_bin_tx";
const OLD_LOG = "prod_bin_tx_log";
const REGISTER = T.BIN_TRANSACTION; // prod_bin_transaction
const LOG = T.BIN_TRANSACTION_LOG; // prod_bin_transaction_log

const tableExists = async (c, name) => (await c.query("SELECT to_regclass($1) AS t", [`public.${name}`])).rows[0].t != null;
const rowCount = async (c, name) => Number((await c.query(`SELECT COUNT(*)::int AS n FROM ${name}`)).rows[0].n);
const columnExists = async (c, table, column) =>
  (await c.query("SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2", [table, column])).rowCount > 0;

/** Rename a table and its indexes / docno sequence so the names stay matched. */
async function renameTable(c, from, to) {
  await c.query(`ALTER TABLE ${from} RENAME TO ${to}`);
  const { rows } = await c.query(
    "SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = $1 AND indexname LIKE $2",
    [to, `${from}\\_%`]
  );
  for (const { indexname } of rows) {
    await c.query(`ALTER INDEX ${indexname} RENAME TO ${to}${indexname.slice(from.length)}`);
  }
  await c.query(`ALTER SEQUENCE IF EXISTS ${from}_docno_seq RENAME TO ${to}_docno_seq`);
}

/**
 * Step 1 — rename. Returns true when the old log must be merged into the new one (step 3).
 * Committed before the table patch, which runs on its own connection.
 */
async function renameTables() {
  return withTransaction(async (c) => {
    let mergeOldLog = false;
    for (const [from, to] of [[OLD_REGISTER, REGISTER], [OLD_LOG, LOG]]) {
      if (!(await tableExists(c, from))) continue; // already renamed
      if (!(await tableExists(c, to))) {
        await renameTable(c, from, to);
        continue;
      }
      if ((await rowCount(c, to)) === 0) {
        await c.query(`DROP TABLE ${to}`);
        await renameTable(c, from, to);
      } else if ((await rowCount(c, from)) === 0) {
        await c.query(`DROP TABLE ${from}`);
      } else if (from === OLD_LOG) {
        mergeOldLog = true;
      } else {
        throw new Error(`Both ${from} and ${to} have rows. Move the register rows into ${to} by hand, drop ${from}, then restart.`);
      }
    }
    return mergeOldLog;
  });
}

/** One old log row → rows for the new log (bin entries for assign / relieve / transfer). */
function toBinEntries(r) {
  const qty = (/action=reverse/i.test(r.note || "") ? -1 : 1) * (Number(r.qty) || 0);
  const entry = (code, aqty, mqty) => ({ ...r, bincode: code, aqty, mqty });
  if (r.qty == null) return [entry(null, null, null)];
  if (r.type === "assign" && (r.endcode || r.startcode)) return [entry(r.endcode || r.startcode, qty, 0)];
  if (r.type === "relieve" && (r.startcode || r.endcode)) return [entry(r.startcode || r.endcode, 0, qty)];
  if (r.type === "transfer" && (r.startcode || r.endcode)) {
    return [r.startcode && entry(r.startcode, 0, qty), r.endcode && entry(r.endcode, qty, 0)].filter(Boolean);
  }
  return [entry(null, null, null)]; // delete / location: plain event row
}

/** Step 3 — old qty rows → bin entries in the new log; drop qty (or the old log). One transaction. */
async function moveOldRowsToBinEntries(mergeOldLog) {
  await withTransaction(async (c) => {
    const source = mergeOldLog ? OLD_LOG : LOG;
    if (!mergeOldLog && !(await columnExists(c, LOG, "qty"))) return; // already done

    const rows = (
      await c.query(
        mergeOldLog
          ? `SELECT * FROM ${OLD_LOG} ORDER BY docno`
          : `SELECT * FROM ${LOG} WHERE qty IS NOT NULL AND bindocno IS NULL ORDER BY docno`
      )
    ).rows;

    const binIds = new Map();
    const binId = async (code) => {
      const key = String(code || "").trim().toUpperCase();
      if (!key) return null;
      if (!binIds.has(key)) {
        const found = await c.query(`SELECT id FROM ${IMS_TABLES.TRAY_MASTER} WHERE UPPER(TRIM(code)) = $1 ORDER BY id LIMIT 1`, [key]);
        binIds.set(key, found.rows[0]?.id ?? null);
      }
      return binIds.get(key);
    };

    for (const r of rows) {
      for (const e of toBinEntries(r)) {
        await c.query(
          `INSERT INTO ${LOG} (type, source, sourceref, pjobcardno, startcode, endcode, note, userc, datec, bindocno, bincode, aqty, mqty)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
          [e.type, e.source, e.sourceref, e.pjobcardno, e.startcode, e.endcode, e.note, e.userc, e.datec, await binId(e.bincode), e.bincode, e.aqty, e.mqty]
        );
      }
    }

    if (mergeOldLog) {
      await c.query(`DROP TABLE ${OLD_LOG}`);
    } else {
      await c.query(`DELETE FROM ${LOG} WHERE docno = ANY($1::int[])`, [rows.map((r) => r.docno)]);
      await c.query(`ALTER TABLE ${LOG} DROP COLUMN qty`);
    }
    console.log(`[migration] ${LOG}: ${rows.length} old row(s) → bin entries; ${mergeOldLog ? `${OLD_LOG} dropped` : "column qty dropped"}`);
  });
}

export default async function binTransactionTables() {
  const mergeOldLog = await renameTables();
  await createProdBinTransactionTable(); // only adds what is missing
  await createProdBinTxLogTable(); // bindocno / bincode / aqty / mqty
  await moveOldRowsToBinEntries(mergeOldLog);
}
