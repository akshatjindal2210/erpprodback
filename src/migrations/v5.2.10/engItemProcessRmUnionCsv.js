/** CSV → prime_process / finish_process. Manual: …RmUnionCsv.js [prime|finish] [dry]
 * Boot-safe: only fills NULL process columns (never overwrites UI edits).
 * Seed process → row Approved (audit kept; else system / NOW).
 * Also heals earlier bad runs: CSV-identical process still Pending → Approved.
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import dbQuery, { withTransaction } from "../../config/db/db.js";
import { ENGINEERING_TABLES as E } from "../../config/db/dbTables.js";
import { columnExists } from "../../config/db/ensureDbColumns.js";

const TAG = "[v5.2.10 engCsv]";
const IP = E.ITEM_PROCESS;
const DATA = path.join(path.dirname(fileURLToPath(import.meta.url)), "data");
const TARGETS = {
  prime: { col: "prime_process", file: "prime.csv" },
  finish: { col: "finish_process", file: "finish.csv" },
};

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') q = false;
      else field += c;
      continue;
    }
    if (c === '"') q = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n") {
      row.push(field);
      if (row.some((x) => String(x).trim())) rows.push(row);
      row = [];
      field = "";
    } else if (c !== "\r") field += c;
  }
  if (field || row.length) {
    row.push(field);
    if (row.some((x) => String(x).trim())) rows.push(row);
  }
  return rows;
}

async function applyCsv(kind) {
  const t = TARGETS[kind];
  if (!t) return;
  const csvPath = path.join(DATA, t.file);
  if (!(await columnExists(dbQuery, IP, t.col)) || !fs.existsSync(csvPath)) return;

  const map = new Map();
  for (const r of parseCsv(fs.readFileSync(csvPath, "utf8"))) {
    const dcode = Number(r[1]);
    if (!(dcode > 0)) continue;
    try {
      const o = JSON.parse(r[2]);
      if (!Array.isArray(o?.stages)) continue;
      const json = { stages: o.stages };
      if (o.connecting != null && o.connecting !== "") json.connecting = o.connecting;
      map.set(dcode, json);
    } catch {
      /* skip */
    }
  }
  if (!map.size) return;

  const dry = process.env.DRY_RUN === "1";
  const keys = [...map.keys()];
  const eng = await dbQuery(
    `SELECT item_dcode, (${t.col} IS NULL) AS needs_fill
     FROM ${IP}
     WHERE is_deleted = false AND item_dcode = ANY($1::int[])`,
    [keys]
  );
  const byDcode = new Map((eng || []).map((r) => [Number(r.item_dcode), r.needs_fill === true]));
  const fills = [...map].filter(([d]) => byDcode.get(d) === true);
  const healCandidates = [...map].filter(([d]) => byDcode.has(d) && byDcode.get(d) !== true);
  console.log(
    `${TAG} ${kind} ${dry ? "DRY" : "APPLY"} csv=${map.size} fill-null=${fills.length} heal-check=${healCandidates.length}`
  );
  if (dry || (!fills.length && !healCandidates.length)) return;

  await withTransaction(async (c) => {
    let healed = 0;
    for (const [dcode, json] of fills) {
      await c.query(
        `UPDATE ${IP}
         SET ${t.col} = $2::jsonb,
             is_approved = true,
             approved_by = COALESCE(approved_by, 'system'),
             approved_at = COALESCE(approved_at, NOW()),
             updated_at = NOW()
         WHERE item_dcode = $1 AND is_deleted = false AND ${t.col} IS NULL`,
        [dcode, JSON.stringify(json)]
      );
    }
    for (const [dcode, json] of healCandidates) {
      const res = await c.query(
        `UPDATE ${IP}
         SET is_approved = true,
             approved_by = COALESCE(approved_by, 'system'),
             approved_at = COALESCE(approved_at, NOW()),
             updated_at = NOW()
         WHERE item_dcode = $1 AND is_deleted = false
           AND is_approved = false AND ${t.col} = $2::jsonb`,
        [dcode, JSON.stringify(json)]
      );
      healed += res?.rowCount || 0;
    }
    if (healed) console.log(`${TAG} ${kind} healed-approved=${healed}`);
  });
}

export default async function engItemProcessRmUnionCsv() {
  await applyCsv("prime");
  await applyCsv("finish");
}

if (String(process.argv[1] || "").replace(/\\/g, "/").endsWith("engItemProcessRmUnionCsv.js")) {
  if (process.argv.includes("dry")) process.env.DRY_RUN = "1";
  const kind = ["prime", "finish"].find((k) => process.argv.includes(k));
  (kind ? applyCsv(kind) : engItemProcessRmUnionCsv())
    .then(() => process.exit(0))
    .catch((e) => {
      console.error(TAG, e);
      process.exit(1);
    });
}
