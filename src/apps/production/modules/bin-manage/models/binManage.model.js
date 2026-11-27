import dbQuery, { withTransaction } from "../../../../../config/db/db.js";
import { IMS_TABLES, PRODUCTION_TABLES as T } from "../../../../../config/db/dbTables.js";
import { BIN_TYPE_SQL } from "../../../../ims/modules/tray/config/trayTypes.js";
import { normalizeTrayScanCode } from "../../../../ims/modules/tray/utils/trayScanParse.js";

const TM = IMS_TABLES.TRAY_MASTER;
const TYPES = new Set(["assign", "transfer", "relieve", "location"]);
const MODES = new Set(["partial", "full"]);

function httpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

const binCode = (v) => String(v ?? "").trim().toUpperCase();
const binId = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
};
const jcKey = (v) => {
  const s = String(v ?? "").trim();
  return s || null;
};
const numQty = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** Light join keys for register.data — no extra columns. */
function linkMeta(input = {}) {
  const out = {};
  const source = String(input.source || "").trim();
  if (source) out.source = source;
  const docno = Number(input.docno);
  if (Number.isFinite(docno) && docno > 0) out.docno = docno;
  const machine = Number(input.machine);
  if (Number.isFinite(machine) && machine > 0) out.machine = machine;
  const stage = Number(input.stage);
  if (Number.isFinite(stage) && stage > 0) out.stage = stage;
  return out;
}

/**
 * Process stage → assign columns (never same id in both):
 * - START (first, no prior bin) → end_bin only
 * - END (last, nothing after) → start_bin only
 * - MID → start + end (handled in transfer/mid path)
 */
function colsForProcessRole(binRole, id, code) {
  const role = String(binRole || "").trim().toLowerCase();
  const bin = Number(id);
  if (role === "end") {
    return { start_bin: bin, end_bin: null, codeKey: "start_code", code };
  }
  // process START (or default destination)
  return { start_bin: null, end_bin: bin, codeKey: "end_code", code };
}

const ACTIVE_BIN = `COALESCE(LOWER(TRIM(t.status)), 'active') = 'active'
  AND UPPER(TRIM(COALESCE(t.type, ''))) IN ${BIN_TYPE_SQL}`;

async function loadBinById(id, { forUpdate = false, client = null } = {}) {
  const key = binId(id);
  if (!key) return null;
  const lock = forUpdate ? " FOR UPDATE" : "";
  const sql = `SELECT t.id, t.code, t.type, t.status, t.pjobcardno, t.qty, t.lid, t.box_uid
     FROM ${TM} t
     WHERE t.id = $1 AND ${ACTIVE_BIN}${lock}`;
  if (client?.query) {
    const { rows } = await client.query(sql, [key]);
    return rows[0] || null;
  }
  const [row] = await dbQuery(sql, [key]);
  return row || null;
}

async function loadBinByCode(code, { forUpdate = false, client = null } = {}) {
  const key = binCode(code);
  if (!key) return null;
  const lock = forUpdate ? " FOR UPDATE" : "";
  const sql = `SELECT t.id, t.code, t.type, t.status, t.pjobcardno, t.qty, t.lid, t.box_uid
     FROM ${TM} t
     WHERE UPPER(TRIM(t.code)) = $1 AND ${ACTIVE_BIN}${lock}`;
  if (client?.query) {
    const { rows } = await client.query(sql, [key]);
    return rows[0] || null;
  }
  const [row] = await dbQuery(sql, [key]);
  return row || null;
}

async function insertRegister(client, row) {
  const q = client?.query ? client.query.bind(client) : dbQuery;
  const { rows } = await q(
    `INSERT INTO ${T.BIN_MANAGE} (
       type, mode, start_bin, end_bin,
       pjobcardno, qty, data, remark, created_by, updated_by, updated_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$9,NOW())
     RETURNING id, type, mode, start_bin, end_bin, pjobcardno, qty, data, remark, created_by, created_at, updated_by, updated_at`,
    [
      row.type,
      row.mode || null,
      row.start_bin != null ? Number(row.start_bin) : null,
      row.end_bin != null ? Number(row.end_bin) : null,
      row.pjobcardno || null,
      row.qty,
      JSON.stringify(row.data || {}),
      row.remark || null,
      row.actor || null,
    ]
  );
  return rows[0];
}

async function setBinLive(client, { id, pjobcardno, qty, lid, actor, clear = false }) {
  const q = client.query.bind(client);
  if (clear) {
    await q(
      `UPDATE ${TM}
       SET pjobcardno = NULL, qty = NULL, updated_by = $2, updated_at = NOW()
       WHERE id = $1`,
      [id, actor]
    );
    return;
  }
  await q(
    `UPDATE ${TM}
     SET pjobcardno = COALESCE($2, pjobcardno),
         qty = $3,
         lid = COALESCE($4, lid),
         updated_by = $5, updated_at = NOW()
     WHERE id = $1`,
    [id, pjobcardno || null, qty, lid ?? null, actor]
  );
}

/** Scan / lookup a PRD bin — accepts plain code, id, or tray/bin QR payload. */
export async function scanBin(raw) {
  const key = normalizeTrayScanCode(raw) || binCode(raw);
  if (!key) throw httpError(400, "Invalid bin scan.");
  const bin = /^\d+$/.test(key) ? await loadBinById(key) : await loadBinByCode(key);
  if (!bin) throw httpError(404, "Bin not found. Use an active Production bin.");
  return {
    id: Number(bin.id),
    code: bin.code,
    type: bin.type,
    pjobcardno: bin.pjobcardno || null,
    qty: bin.qty != null ? Number(bin.qty) : 0,
    lid: bin.lid != null ? Number(bin.lid) : null,
    occupied: Boolean(bin.pjobcardno) || Number(bin.qty) > 0,
  };
}

/**
 * Assign JC into end_bin.
 * - Normal: add qty (> 0).
 * - setup: true → link JC (+ optional machine/stage) with no qty move.
 *   Used by Bin Manage “set” before production; qty comes later from manpower / entry.
 */
export async function assignBin(input = {}) {
  const endId = binId(input.end_bin);
  const jc = jcKey(input.pjobcardno);
  const setup = input.setup === true || input.setup === 1 || String(input.setup || "").toLowerCase() === "true";
  const q = numQty(input.qty);
  if (!endId) throw httpError(400, "Bin is required.");
  if (!jc) throw httpError(400, "Job card is required.");
  if (!setup && !(q > 0)) throw httpError(400, "Qty must be greater than 0.");

  return withTransaction(async (client) => {
    const bin = await loadBinById(endId, { forUpdate: true, client });
    if (!bin) throw httpError(404, "Bin not found.");
    const curJc = jcKey(bin.pjobcardno);
    const curQty = Number(bin.qty) || 0;
    // Setup = link JC once. Already linked → must relieve/transfer first (no duplicate assign).
    if (setup && curJc) {
      throw httpError(409, `Bin ${bin.code} already assigned to JC ${curJc}. Relieve or transfer first.`);
    }
    if (!setup && curJc && curJc !== jc) {
      throw httpError(409, `Bin already holds JC ${curJc}. Relieve or transfer first.`);
    }
    const addQty = setup ? 0 : q;
    const nextQty = curQty + addQty;
    const lid = input.lid != null ? Number(input.lid) : bin.lid;
    // Process: START → end_bin; END → start_bin. Default = START (destination).
    const binRole = String(input.bin_role || "start").trim().toLowerCase() || "start";
    const cols = colsForProcessRole(binRole, bin.id, bin.code);
    const link = linkMeta(input);
    await setBinLive(client, { id: bin.id, pjobcardno: jc, qty: nextQty, lid, actor: input.actor });
    const saved = await insertRegister(client, {
      type: "assign",
      start_bin: cols.start_bin,
      end_bin: cols.end_bin,
      pjobcardno: jc,
      qty: addQty,
      remark: input.remark || null,
      actor: input.actor,
      data: {
        balance_qty: nextQty,
        code: bin.code,
        [cols.codeKey]: bin.code,
        ...(lid != null ? { lid } : {}),
        ...(setup ? { setup: true } : {}),
        bin_role: binRole,
        ...link,
      },
    });
    return { ...saved, balance_qty: nextQty };
  });
}

/** Transfer qty: start_bin → end_bin. setup: true → link both bins to JC, no qty move. */
export async function transferBin(input = {}) {
  const mode = MODES.has(String(input.mode || "").toLowerCase()) ? String(input.mode).toLowerCase() : "partial";
  const setup = input.setup === true || input.setup === 1 || String(input.setup || "").toLowerCase() === "true";
  const startId = binId(input.start_bin);
  const endId = binId(input.end_bin);
  if (!startId || !endId) throw httpError(400, "Start bin and end bin are required.");
  if (startId === endId) throw httpError(400, "Start and end bin must be different.");

  return withTransaction(async (client) => {
    const from = await loadBinById(startId, { forUpdate: true, client });
    if (!from) throw httpError(404, "Start bin not found.");
    const to = await loadBinById(endId, { forUpdate: true, client });
    if (!to) throw httpError(404, "End bin not found.");

    const link = linkMeta(input);

    if (setup) {
      const jc = jcKey(input.pjobcardno) || jcKey(from.pjobcardno) || jcKey(to.pjobcardno);
      if (!jc) throw httpError(400, "Job card is required.");
      const fromJc = jcKey(from.pjobcardno);
      const toJc = jcKey(to.pjobcardno);
      if (fromJc) throw httpError(409, `Bin ${from.code} already assigned to JC ${fromJc}. Relieve or transfer first.`);
      if (toJc) throw httpError(409, `Bin ${to.code} already assigned to JC ${toJc}. Relieve or transfer first.`);
      const fromQty = Number(from.qty) || 0;
      const toQty = Number(to.qty) || 0;
      await setBinLive(client, { id: from.id, pjobcardno: jc, qty: fromQty, lid: from.lid, actor: input.actor });
      await setBinLive(client, { id: to.id, pjobcardno: jc, qty: toQty, lid: to.lid, actor: input.actor });
      const saved = await insertRegister(client, {
        type: "transfer",
        mode: "partial",
        start_bin: Number(from.id),
        end_bin: Number(to.id),
        pjobcardno: jc,
        qty: 0,
        remark: input.remark || null,
        actor: input.actor,
        data: {
          setup: true,
          start_balance: fromQty,
          end_balance: toQty,
          start_code: from.code,
          end_code: to.code,
          bin_role: "from_to",
          ...link,
        },
      });
      return { ...saved, start_balance: fromQty, end_balance: toQty };
    }

    const fromJc = jcKey(from.pjobcardno) || jcKey(input.pjobcardno);
    const fromQty = Number(from.qty) || 0;
    if (!fromJc || !(fromQty > 0)) {
      throw httpError(400, `Start bin ${from.code || ""} has no qty to transfer. Run START first or scan a bin that already has JC qty.`.replace(/\s+/g, " ").trim());
    }

    const moveQty = mode === "full" ? fromQty : numQty(input.qty);
    if (!(moveQty > 0)) throw httpError(400, "Transfer qty must be greater than 0.");
    if (moveQty > fromQty) throw httpError(400, `Only ${fromQty} available on start bin.`);

    const toJc = jcKey(to.pjobcardno);
    if (toJc && toJc !== fromJc) {
      throw httpError(409, `End bin holds JC ${toJc}. Relieve it first.`);
    }

    const left = fromQty - moveQty;
    if (left > 0) {
      await setBinLive(client, { id: from.id, pjobcardno: fromJc, qty: left, actor: input.actor });
    } else {
      await setBinLive(client, { id: from.id, actor: input.actor, clear: true });
    }

    const toNext = (Number(to.qty) || 0) + moveQty;
    await setBinLive(client, {
      id: to.id,
      pjobcardno: fromJc,
      qty: toNext,
      lid: to.lid,
      actor: input.actor,
    });

    const saved = await insertRegister(client, {
      type: "transfer",
      mode,
      start_bin: Number(from.id),
      end_bin: Number(to.id),
      pjobcardno: fromJc,
      qty: moveQty,
      remark: input.remark || null,
      actor: input.actor,
      data: {
        start_balance: left > 0 ? left : 0,
        end_balance: toNext,
        start_code: from.code,
        end_code: to.code,
        ...link,
      },
    });
    return { ...saved, start_balance: left > 0 ? left : 0, end_balance: toNext };
  });
}

/** Relieve — clear JC/qty from end_bin (tray_master.id). */
export async function relieveBin(input = {}) {
  const endId = binId(input.end_bin);
  if (!endId) throw httpError(400, "End bin is required.");

  return withTransaction(async (client) => {
    const bin = await loadBinById(endId, { forUpdate: true, client });
    if (!bin) throw httpError(404, "Bin not found.");
    const curJc = jcKey(bin.pjobcardno);
    const curQty = Number(bin.qty) || 0;
    if (!curJc && !(curQty > 0)) throw httpError(400, "Bin is already empty.");

    const relieveQty = input.qty != null ? numQty(input.qty) : curQty;
    if (!(relieveQty > 0)) throw httpError(400, "Relieve qty must be greater than 0.");
    if (relieveQty > curQty) throw httpError(400, `Only ${curQty} on bin.`);

    const left = curQty - relieveQty;
    if (left > 0) {
      await setBinLive(client, { id: bin.id, pjobcardno: curJc, qty: left, actor: input.actor });
    } else {
      await setBinLive(client, { id: bin.id, actor: input.actor, clear: true });
    }

    const saved = await insertRegister(client, {
      type: "relieve",
      end_bin: Number(bin.id),
      pjobcardno: curJc,
      qty: relieveQty,
      remark: input.remark || null,
      actor: input.actor,
      data: { balance_qty: left > 0 ? left : 0, code: bin.code, ...linkMeta(input) },
    });
    return { ...saved, balance_qty: left > 0 ? left : 0 };
  });
}

/** Set end_bin lid on tray_master; snapshot in data. */
export async function assignBinLocation(input = {}) {
  const endId = binId(input.end_bin);
  const lid = Number(input.lid);
  if (!endId) throw httpError(400, "End bin is required.");
  if (!(lid > 0)) throw httpError(400, "Location is required.");

  return withTransaction(async (client) => {
    const bin = await loadBinById(endId, { forUpdate: true, client });
    if (!bin) throw httpError(404, "Bin not found.");
    let locationNo = String(input.location_no || "").trim() || null;
    if (!locationNo) {
      const { rows: locRows } = await client.query(
        `SELECT location_no FROM ${IMS_TABLES.LOCATION_MASTER}
         WHERE location_id = $1 LIMIT 1`,
        [lid]
      );
      locationNo = locRows[0]?.location_no ? String(locRows[0].location_no).trim() : null;
    }
    await client.query(
      `UPDATE ${TM} SET lid = $2, updated_by = $3, updated_at = NOW() WHERE id = $1`,
      [bin.id, lid, input.actor]
    );
    const saved = await insertRegister(client, {
      type: "location",
      end_bin: Number(bin.id),
      pjobcardno: jcKey(bin.pjobcardno),
      qty: bin.qty != null ? Number(bin.qty) : null,
      remark: input.remark || null,
      actor: input.actor,
      data: { lid, code: bin.code, ...(locationNo ? { location_no: locationNo } : {}) },
    });
    return { ...saved, lid, location_no: locationNo };
  });
}

/**
 * Manage Tray–style batch: many lines, one register row (transaction).
 * types: location | assign (setup) | relieve | transfer
 * body.lines = [{ end_bin, lid?, location_no?, start_bin?, qty?, mode?, bin_role? }, ...]
 */
export async function batchBinManage(input = {}) {
  const type = String(input.type || "").trim().toLowerCase();
  if (!TYPES.has(type)) throw httpError(400, "Invalid type.");
  const rawLines = Array.isArray(input.lines) ? input.lines : [];
  if (!rawLines.length) throw httpError(400, "Add at least one line.");

  const jc = jcKey(input.pjobcardno);
  const link = linkMeta(input);
  const actor = input.actor || null;
  const remark = input.remark || null;

  return withTransaction(async (client) => {
    const applied = [];

    for (let i = 0; i < rawLines.length; i++) {
      const line = rawLines[i] || {};
      const n = i + 1;

      if (type === "location") {
        const endId = binId(line.end_bin);
        const lid = Number(line.lid);
        if (!endId) throw httpError(400, `Line ${n}: bin required.`);
        if (!(lid > 0)) throw httpError(400, `Line ${n}: location required.`);
        const bin = await loadBinById(endId, { forUpdate: true, client });
        if (!bin) throw httpError(404, `Line ${n}: bin not found.`);
        let locationNo = String(line.location_no || "").trim() || null;
        if (!locationNo) {
          const { rows: locRows } = await client.query(
            `SELECT location_no FROM ${IMS_TABLES.LOCATION_MASTER} WHERE location_id = $1 LIMIT 1`,
            [lid]
          );
          locationNo = locRows[0]?.location_no ? String(locRows[0].location_no).trim() : null;
        }
        await client.query(
          `UPDATE ${TM} SET lid = $2, updated_by = $3, updated_at = NOW() WHERE id = $1`,
          [bin.id, lid, actor]
        );
        applied.push({
          end_bin: Number(bin.id),
          code: bin.code,
          lid,
          ...(locationNo ? { location_no: locationNo } : {}),
          pjobcardno: jcKey(bin.pjobcardno),
          qty: bin.qty != null ? Number(bin.qty) : null,
        });
        continue;
      }

      if (type === "assign") {
        if (!jc) throw httpError(400, "Job card is required.");
        const startId = binId(line.start_bin);
        const endId = binId(line.end_bin || (!startId ? line.start_bin : null));

        // MID: From → To (setup link both bins to JC, no qty move)
        if (startId && endId) {
          if (startId === endId) throw httpError(400, `Line ${n}: from and to bin must differ.`);
          const from = await loadBinById(startId, { forUpdate: true, client });
          if (!from) throw httpError(404, `Line ${n}: from bin not found.`);
          const to = await loadBinById(endId, { forUpdate: true, client });
          if (!to) throw httpError(404, `Line ${n}: to bin not found.`);
          const fromJc = jcKey(from.pjobcardno);
          const toJc = jcKey(to.pjobcardno);
          if (fromJc) {
            throw httpError(409, `Line ${n}: bin ${from.code} already assigned to JC ${fromJc}. Relieve or transfer first.`);
          }
          if (toJc) {
            throw httpError(409, `Line ${n}: bin ${to.code} already assigned to JC ${toJc}. Relieve or transfer first.`);
          }
          const fromQty = Number(from.qty) || 0;
          const toQty = Number(to.qty) || 0;
          await setBinLive(client, { id: from.id, pjobcardno: jc, qty: fromQty, lid: from.lid, actor });
          await setBinLive(client, { id: to.id, pjobcardno: jc, qty: toQty, lid: to.lid, actor });
          applied.push({
            start_bin: Number(from.id),
            end_bin: Number(to.id),
            start_code: from.code,
            end_code: to.code,
            bin_role: "mid",
            setup: true,
            pjobcardno: jc,
            qty: 0,
          });
          continue;
        }

        // START / END: one bin
        if (!endId) throw httpError(400, `Line ${n}: bin required.`);
        const bin = await loadBinById(endId, { forUpdate: true, client });
        if (!bin) throw httpError(404, `Line ${n}: bin not found.`);
        const curJc = jcKey(bin.pjobcardno);
        const curQty = Number(bin.qty) || 0;
        if (curJc) {
          throw httpError(409, `Line ${n}: bin ${bin.code} already assigned to JC ${curJc}. Relieve or transfer first.`);
        }
        const binRoleRaw = String(line.bin_role || input.bin_role || "start").trim().toLowerCase() || "start";
        const binRole = ["start", "mid", "end"].includes(binRoleRaw) ? binRoleRaw : "start";
        const cols = colsForProcessRole(binRole, bin.id, bin.code);
        await setBinLive(client, {
          id: bin.id,
          pjobcardno: jc,
          qty: curQty,
          lid: bin.lid,
          actor,
        });
        applied.push({
          start_bin: cols.start_bin,
          end_bin: cols.end_bin,
          code: bin.code,
          [cols.codeKey]: bin.code,
          bin_role: binRole,
          setup: true,
          pjobcardno: jc,
          qty: 0,
        });
        continue;
      }

      if (type === "relieve") {
        const endId = binId(line.end_bin);
        if (!endId) throw httpError(400, `Line ${n}: bin required.`);
        const bin = await loadBinById(endId, { forUpdate: true, client });
        if (!bin) throw httpError(404, `Line ${n}: bin not found.`);
        const curJc = jcKey(bin.pjobcardno);
        const curQty = Number(bin.qty) || 0;
        if (!curJc && !(curQty > 0)) throw httpError(400, `Line ${n}: bin ${bin.code} is already empty.`);
        const relieveQty = line.qty != null ? numQty(line.qty) : curQty;
        if (!(relieveQty > 0)) throw httpError(400, `Line ${n}: relieve qty must be > 0.`);
        if (relieveQty > curQty) throw httpError(400, `Line ${n}: only ${curQty} on ${bin.code}.`);
        const left = curQty - relieveQty;
        if (left > 0) {
          await setBinLive(client, { id: bin.id, pjobcardno: curJc, qty: left, actor });
        } else {
          await setBinLive(client, { id: bin.id, actor, clear: true });
        }
        applied.push({
          end_bin: Number(bin.id),
          code: bin.code,
          pjobcardno: curJc,
          qty: relieveQty,
          balance_qty: left > 0 ? left : 0,
        });
        continue;
      }

      if (type === "transfer") {
        const startId = binId(line.start_bin);
        const endId = binId(line.end_bin);
        const mode = MODES.has(String(line.mode || input.mode || "").toLowerCase())
          ? String(line.mode || input.mode).toLowerCase()
          : "partial";
        if (!startId || !endId) throw httpError(400, `Line ${n}: start and end bin required.`);
        if (startId === endId) throw httpError(400, `Line ${n}: start and end must differ.`);
        const from = await loadBinById(startId, { forUpdate: true, client });
        if (!from) throw httpError(404, `Line ${n}: start bin not found.`);
        const to = await loadBinById(endId, { forUpdate: true, client });
        if (!to) throw httpError(404, `Line ${n}: end bin not found.`);
        const fromJc = jcKey(from.pjobcardno) || jc;
        const fromQty = Number(from.qty) || 0;
        if (!fromJc || !(fromQty > 0)) {
          throw httpError(400, `Line ${n}: start bin ${from.code} has no qty to transfer.`);
        }
        const moveQty = mode === "full" ? fromQty : numQty(line.qty);
        if (!(moveQty > 0)) throw httpError(400, `Line ${n}: transfer qty required.`);
        if (moveQty > fromQty) throw httpError(400, `Line ${n}: only ${fromQty} on start.`);
        const toJc = jcKey(to.pjobcardno);
        if (toJc && toJc !== fromJc) throw httpError(409, `Line ${n}: end bin holds JC ${toJc}.`);
        const left = fromQty - moveQty;
        if (left > 0) {
          await setBinLive(client, { id: from.id, pjobcardno: fromJc, qty: left, actor });
        } else {
          await setBinLive(client, { id: from.id, actor, clear: true });
        }
        const toNext = (Number(to.qty) || 0) + moveQty;
        await setBinLive(client, { id: to.id, pjobcardno: fromJc, qty: toNext, lid: to.lid, actor });
        applied.push({
          start_bin: Number(from.id),
          end_bin: Number(to.id),
          start_code: from.code,
          end_code: to.code,
          mode,
          pjobcardno: fromJc,
          qty: moveQty,
          start_balance: left > 0 ? left : 0,
          end_balance: toNext,
        });
        continue;
      }

      throw httpError(400, `Line ${n}: unsupported type.`);
    }

    const head = applied[0];
    const headStart = head.start_bin != null ? Number(head.start_bin) : null;
    const headEnd = head.end_bin != null ? Number(head.end_bin) : null;
    if (!(headStart > 0) && !(headEnd > 0)) {
      throw httpError(400, "At least one bin (start or end) is required.");
    }
    const assignRole = String(head.bin_role || input.bin_role || "start").trim().toLowerCase() || "start";
    // Process START → end_code; Process END → start_code; MID already has both.
    const startCode =
      head.start_code || (assignRole === "end" && head.code ? head.code : null) || null;
    const endCode =
      head.end_code || (assignRole === "start" && head.code ? head.code : null) || null;
    const saved = await insertRegister(client, {
      type,
      mode: type === "transfer" ? head.mode || input.mode || null : null,
      start_bin: headStart,
      end_bin: headEnd,
      pjobcardno: jc || head.pjobcardno || null,
      qty: type === "location" ? head.qty : applied.reduce((s, L) => s + (Number(L.qty) || 0), 0),
      remark,
      actor,
      data: {
        batch: true,
        line_count: applied.length,
        lines: applied,
        ...(type === "assign" ? { setup: true, bin_role: assignRole } : {}),
        ...(head.location_no ? { location_no: head.location_no } : {}),
        ...(head.lid != null ? { lid: head.lid } : {}),
        ...(head.code ? { code: head.code } : {}),
        ...(startCode ? { start_code: startCode } : {}),
        ...(endCode ? { end_code: endCode } : {}),
        ...link,
      },
    });
    return { ...saved, line_count: applied.length, lines: applied };
  });
}

export async function listBinManage({ page = 1, limit = 100, type = null, search = null, from_date = null, to_date = null } = {}) {
  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.min(500, Math.max(1, Number(limit) || 100));
  const offset = (safePage - 1) * safeLimit;
  const where = ["m.is_deleted = false"];
  const vals = [];
  let i = 1;

  if (type && TYPES.has(String(type).toLowerCase())) {
    where.push(`m.type = $${i++}`);
    vals.push(String(type).toLowerCase());
  }
  if (from_date) {
    where.push(`m.created_at::date >= $${i++}::date`);
    vals.push(from_date);
  }
  if (to_date) {
    where.push(`m.created_at::date <= $${i++}::date`);
    vals.push(to_date);
  }
  if (search && String(search).trim()) {
    where.push(
      `(m.pjobcardno ILIKE $${i} OR m.remark ILIKE $${i}
        OR m.data->>'code' ILIKE $${i} OR m.data->>'start_code' ILIKE $${i} OR m.data->>'end_code' ILIKE $${i}
        OR m.start_bin::text ILIKE $${i} OR m.end_bin::text ILIKE $${i})`
    );
    vals.push(`%${String(search).trim()}%`);
    i++;
  }

  const locTable = IMS_TABLES.LOCATION_MASTER;
  const rows = await dbQuery(
    `SELECT m.*,
            COALESCE(NULLIF(TRIM(m.data->>'location_no'), ''), loc.location_no) AS location_no,
            COUNT(*) OVER()::int AS _total
     FROM ${T.BIN_MANAGE} m
     LEFT JOIN ${locTable} loc
       ON loc.location_id = CASE
            WHEN COALESCE(TRIM(m.data->>'lid'), '') ~ '^[0-9]+$'
            THEN (TRIM(m.data->>'lid'))::int
            ELSE NULL
          END
     WHERE ${where.join(" AND ")}
     ORDER BY m.created_at DESC, m.id DESC
     LIMIT $${i++} OFFSET $${i++}`,
    [...vals, safeLimit, offset]
  );
  const total = Number(rows[0]?._total) || 0;
  return {
    data: rows.map(({ _total, ...r }) => {
      const data = r.data && typeof r.data === "object" ? { ...r.data } : {};
      if (r.location_no && !data.location_no) data.location_no = r.location_no;
      return {
        ...r,
        id: Number(r.id),
        start_bin: r.start_bin != null ? Number(r.start_bin) : null,
        end_bin: r.end_bin != null ? Number(r.end_bin) : null,
        qty: r.qty != null ? Number(r.qty) : null,
        location_no: r.location_no || data.location_no || null,
        data,
      };
    }),
    total,
    page: safePage,
    limit: safeLimit,
    totalPages: Math.ceil(total / safeLimit) || 0,
  };
}

export async function getBinManage(id) {
  const rowId = Number(id);
  if (!(rowId > 0)) throw httpError(400, "id is required.");
  const [row] = await dbQuery(
    `SELECT m.* FROM ${T.BIN_MANAGE} m WHERE m.id = $1 AND m.is_deleted = false`,
    [rowId]
  );
  if (!row) throw httpError(404, "Register row not found.");
  return {
    ...row,
    id: Number(row.id),
    start_bin: row.start_bin != null ? Number(row.start_bin) : null,
    end_bin: row.end_bin != null ? Number(row.end_bin) : null,
    qty: row.qty != null ? Number(row.qty) : null,
    data: row.data && typeof row.data === "object" ? row.data : {},
  };
}

/**
 * Update register row.
 * - assign (esp. setup): bin / Start|End / machine / JC / remark
 * - location: bin / lid / remark
 * - transfer / relieve: remark only (qty moves stay immutable here)
 */
export async function updateBinManage(input = {}) {
  const rowId = Number(input.id);
  if (!(rowId > 0)) throw httpError(400, "id is required.");
  const actor = input.actor || null;

  return withTransaction(async (client) => {
    const { rows: existingRows } = await client.query(
      `SELECT * FROM ${T.BIN_MANAGE} WHERE id = $1 AND is_deleted = false FOR UPDATE`,
      [rowId]
    );
    const existing = existingRows[0];
    if (!existing) throw httpError(404, "Register row not found.");
    const type = String(existing.type || "").toLowerCase();
    const prevData = existing.data && typeof existing.data === "object" ? existing.data : {};
    const remark = input.remark !== undefined ? String(input.remark || "").trim() || null : existing.remark;

    if (type === "assign") {
      const binIdNew = binId(
        input.end_bin ?? input.bin_id ?? input.start_bin ?? existing.end_bin ?? existing.start_bin
      );
      if (!binIdNew) throw httpError(400, "Bin is required.");
      const jc = jcKey(input.pjobcardno !== undefined ? input.pjobcardno : existing.pjobcardno);
      if (!jc) throw httpError(400, "Job card is required.");
      const binRole = String(input.bin_role || prevData.bin_role || "start").trim().toLowerCase() || "start";
      const machine =
        input.machine !== undefined
          ? Number(input.machine) > 0
            ? Number(input.machine)
            : null
          : prevData.machine != null
            ? Number(prevData.machine)
            : null;
      const stage =
        input.stage !== undefined
          ? Number(input.stage) > 0
            ? Number(input.stage)
            : null
          : prevData.stage != null
            ? Number(prevData.stage)
            : null;
      const setup = prevData.setup === true || input.setup === true;

      const bin = await loadBinById(binIdNew, { forUpdate: true, client });
      if (!bin) throw httpError(404, "Bin not found.");
      const curJc = jcKey(bin.pjobcardno);
      if (curJc && curJc !== jc) {
        throw httpError(409, `Bin already holds JC ${curJc}. Relieve or transfer first.`);
      }

      const oldBinId = Number(existing.end_bin) || Number(existing.start_bin);
      if (setup && oldBinId && oldBinId !== Number(bin.id)) {
        const old = await loadBinById(oldBinId, { forUpdate: true, client });
        if (old && jcKey(old.pjobcardno) === jcKey(existing.pjobcardno) && !(Number(old.qty) > 0)) {
          // Only free old bin if no other active setup row still points at it.
          const { rows: otherSetup } = await client.query(
            `SELECT id FROM ${T.BIN_MANAGE}
             WHERE is_deleted = false AND id <> $1 AND type = 'assign'
               AND (end_bin = $2 OR start_bin = $2)
               AND pjobcardno IS NOT DISTINCT FROM $3
               AND COALESCE(data->>'setup', '') = 'true'
             LIMIT 1`,
            [rowId, oldBinId, existing.pjobcardno]
          );
          if (!otherSetup.length) {
            await setBinLive(client, { id: old.id, actor, clear: true });
          }
        }
      }
      const keepQty = Number(bin.qty) || 0;
      await setBinLive(client, {
        id: bin.id,
        pjobcardno: jc,
        qty: keepQty,
        lid: bin.lid,
        actor,
      });

      const mapped = colsForProcessRole(binRole, bin.id, bin.code);
      const nextData = {
        ...prevData,
        balance_qty: keepQty,
        code: bin.code,
        setup: setup || prevData.setup === true,
        bin_role: binRole,
      };
      delete nextData.end_code;
      delete nextData.start_code;
      nextData[mapped.codeKey] = bin.code;
      if (machine) nextData.machine = machine;
      else delete nextData.machine;
      if (stage) nextData.stage = stage;
      else delete nextData.stage;

      const { rows } = await client.query(
        `UPDATE ${T.BIN_MANAGE}
         SET start_bin = $2, end_bin = $3, pjobcardno = $4, remark = $5, data = $6::jsonb,
             updated_by = $7, updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [
          rowId,
          mapped.start_bin,
          mapped.end_bin,
          jc,
          remark,
          JSON.stringify(nextData),
          actor,
        ]
      );
      const saved = rows[0];
      return {
        ...saved,
        id: Number(saved.id),
        start_bin: saved.start_bin != null ? Number(saved.start_bin) : null,
        end_bin: saved.end_bin != null ? Number(saved.end_bin) : null,
        qty: saved.qty != null ? Number(saved.qty) : null,
      };
    }

    if (type === "location") {
      const binIdNew = binId(input.end_bin ?? input.bin_id ?? existing.end_bin);
      const lid = Number(input.lid ?? prevData.lid);
      if (!binIdNew) throw httpError(400, "Bin is required.");
      if (!(lid > 0)) throw httpError(400, "Location is required.");
      const bin = await loadBinById(binIdNew, { forUpdate: true, client });
      if (!bin) throw httpError(404, "Bin not found.");
      let locationNo = String(input.location_no || "").trim() || prevData.location_no || null;
      if (!locationNo || Number(prevData.lid) !== lid) {
        const { rows: locRows } = await client.query(
          `SELECT location_no FROM ${IMS_TABLES.LOCATION_MASTER}
           WHERE location_id = $1 LIMIT 1`,
          [lid]
        );
        if (locRows[0]?.location_no) locationNo = String(locRows[0].location_no).trim();
      }
      await client.query(
        `UPDATE ${TM} SET lid = $2, updated_by = $3, updated_at = NOW() WHERE id = $1`,
        [bin.id, lid, actor]
      );
      const nextData = {
        ...prevData,
        lid,
        code: bin.code,
        ...(locationNo ? { location_no: locationNo } : {}),
      };
      const { rows } = await client.query(
        `UPDATE ${T.BIN_MANAGE}
         SET end_bin = $2, remark = $3, data = $4::jsonb, updated_by = $5, updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [rowId, Number(bin.id), remark, JSON.stringify(nextData), actor]
      );
      const saved = rows[0];
      return {
        ...saved,
        id: Number(saved.id),
        end_bin: Number(saved.end_bin),
        lid,
      };
    }

    // transfer / relieve — remark only
    const { rows } = await client.query(
      `UPDATE ${T.BIN_MANAGE}
       SET remark = $2, updated_by = $3, updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [rowId, remark, actor]
    );
    const saved = rows[0];
    return {
      ...saved,
      id: Number(saved.id),
      start_bin: saved.start_bin != null ? Number(saved.start_bin) : null,
      end_bin: saved.end_bin != null ? Number(saved.end_bin) : null,
      qty: saved.qty != null ? Number(saved.qty) : null,
    };
  });
}

const BIN_OCCUPIED = `(NULLIF(TRIM(COALESCE(t.pjobcardno, '')), '') IS NOT NULL OR COALESCE(t.qty, 0) > 0)`;
const BIN_VACANT = `(NULLIF(TRIM(COALESCE(t.pjobcardno, '')), '') IS NULL AND COALESCE(t.qty, 0) = 0)`;
/** Live JC linked, qty still 0 — waiting for production entry (not register rows). */
const BIN_PENDING_LIVE = `NULLIF(TRIM(COALESCE(t.pjobcardno, '')), '') IS NOT NULL AND COALESCE(t.qty, 0) = 0`;

const POOL_FILTERS = new Set(["all", "vacant", "occupied"]);

function mapBinManageRow(r) {
  const data = r.data && typeof r.data === "object" ? { ...r.data } : {};
  if (r.location_no && !data.location_no) data.location_no = r.location_no;
  const startCode = data.start_code || r.start_bin_code || null;
  const endCode = data.end_code || data.code || r.end_bin_code || null;
  if (startCode && !data.start_code) data.start_code = startCode;
  if (endCode && !data.code) data.code = endCode;
  if (endCode && !data.end_code) data.end_code = endCode;
  return {
    ...r,
    id: Number(r.id),
    start_bin: r.start_bin != null ? Number(r.start_bin) : null,
    end_bin: r.end_bin != null ? Number(r.end_bin) : null,
    qty: r.qty != null ? Number(r.qty) : null,
    location_no: r.location_no || data.location_no || null,
    data,
  };
}

/**
 * Pending = live PRD bins with JC but qty 0 (awaiting production).
 * Register rows (prod_bin_manage) always stay on Register — not here.
 */
export async function listBinManagePending({
  page = 1,
  limit = 100,
  search = null,
} = {}) {
  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.min(500, Math.max(1, Number(limit) || 100));
  const offset = (safePage - 1) * safeLimit;
  const where = [ACTIVE_BIN, BIN_PENDING_LIVE];
  const vals = [];
  let i = 1;

  if (search && String(search).trim()) {
    where.push(`(t.code ILIKE $${i} OR t.pjobcardno ILIKE $${i} OR t.id::text ILIKE $${i})`);
    vals.push(`%${String(search).trim()}%`);
    i++;
  }

  const rows = await dbQuery(
    `SELECT t.id, t.code, t.pjobcardno, t.qty, t.lid, loc.location_no,
            COUNT(*) OVER()::int AS _total
     FROM ${TM} t
     LEFT JOIN ${IMS_TABLES.LOCATION_MASTER} loc ON loc.location_id = t.lid
     WHERE ${where.join(" AND ")}
     ORDER BY t.code ASC NULLS LAST, t.id ASC
     LIMIT $${i++} OFFSET $${i++}`,
    [...vals, safeLimit, offset]
  );
  const total = Number(rows[0]?._total) || 0;
  return {
    data: rows.map(({ _total, ...r }) => ({
      id: Number(r.id),
      code: r.code,
      pjobcardno: r.pjobcardno || null,
      qty: r.qty != null ? Number(r.qty) : 0,
      lid: r.lid != null ? Number(r.lid) : null,
      location_no: r.location_no ? String(r.location_no).trim() : null,
      pending: true,
    })),
    total,
    page: safePage,
    limit: safeLimit,
    totalPages: Math.ceil(total / safeLimit) || 0,
  };
}

/** Live PRD bin pool KPIs from ims_tray_master. */
export async function binManageReportSummary() {
  const [row] = await dbQuery(
    `SELECT
       COUNT(*)::int AS total_count,
       COUNT(*) FILTER (WHERE ${BIN_VACANT})::int AS vacant_count,
       COUNT(*) FILTER (WHERE ${BIN_OCCUPIED})::int AS occupied_count
     FROM ${TM} t
     WHERE ${ACTIVE_BIN}`
  );
  return {
    total_count: Number(row?.total_count) || 0,
    vacant_count: Number(row?.vacant_count) || 0,
    occupied_count: Number(row?.occupied_count) || 0,
  };
}

/** Production bin ledger — filter pool: all | vacant | occupied. */
export async function binManageReportBins({
  page = 1,
  limit = 100,
  pool = "all",
  search = null,
} = {}) {
  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.min(2000, Math.max(1, Number(limit) || 100));
  const offset = (safePage - 1) * safeLimit;
  const poolKey = String(pool || "all").trim().toLowerCase();
  if (!POOL_FILTERS.has(poolKey)) {
    throw httpError(400, "pool must be all, vacant, or occupied.");
  }

  const where = [ACTIVE_BIN];
  const vals = [];
  let i = 1;

  if (poolKey === "vacant") where.push(BIN_VACANT);
  else if (poolKey === "occupied") where.push(BIN_OCCUPIED);

  if (search && String(search).trim()) {
    where.push(`(t.code ILIKE $${i} OR t.pjobcardno ILIKE $${i} OR t.id::text ILIKE $${i})`);
    vals.push(`%${String(search).trim()}%`);
    i++;
  }

  const rows = await dbQuery(
    `SELECT t.id, t.code, t.pjobcardno, t.qty, t.lid, loc.location_no,
            (${BIN_OCCUPIED}) AS occupied,
            COUNT(*) OVER()::int AS _total
     FROM ${TM} t
     LEFT JOIN ${IMS_TABLES.LOCATION_MASTER} loc ON loc.location_id = t.lid
     WHERE ${where.join(" AND ")}
     ORDER BY t.code ASC NULLS LAST, t.id ASC
     LIMIT $${i++} OFFSET $${i++}`,
    [...vals, safeLimit, offset]
  );
  const total = Number(rows[0]?._total) || 0;
  return {
    data: rows.map(({ _total, ...r }) => ({
      id: Number(r.id),
      code: r.code,
      pjobcardno: r.pjobcardno || null,
      qty: r.qty != null ? Number(r.qty) : 0,
      lid: r.lid != null ? Number(r.lid) : null,
      location_no: r.location_no ? String(r.location_no).trim() : null,
      occupied: r.occupied === true || r.occupied === "t",
    })),
    total,
    page: safePage,
    limit: safeLimit,
    totalPages: Math.ceil(total / safeLimit) || 0,
  };
}

export async function softDeleteBinManage({ id, actor = null }) {
  const rowId = Number(id);
  if (!(rowId > 0)) throw httpError(400, "id is required.");

  return withTransaction(async (client) => {
    const { rows: existingRows } = await client.query(
      `SELECT * FROM ${T.BIN_MANAGE} WHERE id = $1 AND is_deleted = false FOR UPDATE`,
      [rowId]
    );
    const existing = existingRows[0];
    if (!existing) throw httpError(404, "Register row not found.");

    const data = existing.data && typeof existing.data === "object" ? existing.data : {};
    // Setup assign (qty 0): free live JC only when no other active setup still uses this bin+JC.
    if (String(existing.type).toLowerCase() === "assign" && data.setup === true) {
      const liveId = Number(existing.end_bin) || Number(existing.start_bin);
      if (liveId > 0) {
        const { rows: otherSetup } = await client.query(
          `SELECT id FROM ${T.BIN_MANAGE}
           WHERE is_deleted = false AND id <> $1 AND type = 'assign'
             AND (end_bin = $2 OR start_bin = $2)
             AND pjobcardno IS NOT DISTINCT FROM $3
             AND COALESCE(data->>'setup', '') = 'true'
           LIMIT 1`,
          [rowId, liveId, existing.pjobcardno]
        );
        if (!otherSetup.length) {
          const bin = await loadBinById(liveId, { forUpdate: true, client });
          if (
            bin &&
            jcKey(bin.pjobcardno) === jcKey(existing.pjobcardno) &&
            !(Number(bin.qty) > 0)
          ) {
            await setBinLive(client, { id: bin.id, actor, clear: true });
          }
        }
      }
    }

    const { rows } = await client.query(
      `UPDATE ${T.BIN_MANAGE}
       SET is_deleted = true, deleted_by = $2, deleted_at = NOW(), updated_by = $2, updated_at = NOW()
       WHERE id = $1 AND is_deleted = false
       RETURNING id`,
      [rowId, actor]
    );
    if (!rows[0]) throw httpError(404, "Register row not found.");
    return { id: Number(rows[0].id) };
  });
}

/**
 * Setup assigns already linked for a JC (+ machine) — Production Entry auto-fill.
 * Process START → ends[] · END → starts[] · MID → pairs[]
 */
export async function listLinkedSetupBins({ pjobcardno, machine = null, stage = null } = {}) {
  const jc = jcKey(pjobcardno);
  if (!jc) return { role: null, starts: [], ends: [], pairs: [] };

  const mac = Number(machine) > 0 ? Number(machine) : null;
  const st = Number(stage) > 0 ? Number(stage) : null;
  const vals = [jc];
  let i = 2;
  let where = `
    m.is_deleted = false
    AND LOWER(TRIM(m.type)) = 'assign'
    AND m.pjobcardno = $1
    AND COALESCE(m.data->>'setup', '') = 'true'
  `;
  if (mac) {
    where += ` AND (m.data->>'machine') ~ '^[0-9]+$' AND (m.data->>'machine')::int = $${i++}`;
    vals.push(mac);
  }
  if (st) {
    where += ` AND (m.data->>'stage') ~ '^[0-9]+$' AND (m.data->>'stage')::int = $${i++}`;
    vals.push(st);
  }

  let rows = await dbQuery(
    `SELECT m.id, m.start_bin, m.end_bin, m.data,
            LOWER(TRIM(COALESCE(m.data->>'bin_role', ''))) AS bin_role,
            sb.id AS s_id, sb.code AS s_code, sb.qty AS s_qty, sb.pjobcardno AS s_jc,
            eb.id AS e_id, eb.code AS e_code, eb.qty AS e_qty, eb.pjobcardno AS e_jc
     FROM ${T.BIN_MANAGE} m
     LEFT JOIN ${TM} sb ON sb.id = m.start_bin
     LEFT JOIN ${TM} eb ON eb.id = m.end_bin
     WHERE ${where}
     ORDER BY m.id DESC
     LIMIT 40`,
    vals
  );

  // Fallback: JC only (machine/stage filter empty)
  if (!rows.length && (mac || st)) {
    rows = await dbQuery(
      `SELECT m.id, m.start_bin, m.end_bin, m.data,
              LOWER(TRIM(COALESCE(m.data->>'bin_role', ''))) AS bin_role,
              sb.id AS s_id, sb.code AS s_code, sb.qty AS s_qty, sb.pjobcardno AS s_jc,
              eb.id AS e_id, eb.code AS e_code, eb.qty AS e_qty, eb.pjobcardno AS e_jc
       FROM ${T.BIN_MANAGE} m
       LEFT JOIN ${TM} sb ON sb.id = m.start_bin
       LEFT JOIN ${TM} eb ON eb.id = m.end_bin
       WHERE m.is_deleted = false
         AND LOWER(TRIM(m.type)) = 'assign'
         AND m.pjobcardno = $1
         AND COALESCE(m.data->>'setup', '') = 'true'
       ORDER BY m.id DESC
       LIMIT 40`,
      [jc]
    );
  }

  const startMap = new Map();
  const endMap = new Map();
  const pairs = [];
  let role = null;

  const asBin = (id, code, qty, pjc) => {
    if (!(Number(id) > 0)) return null;
    return {
      id: Number(id),
      code: String(code || "").trim() || `BIN ${id}`,
      qty: qty != null ? Number(qty) : 0,
      pjobcardno: pjc || null,
      occupied: Boolean(pjc) || Number(qty) > 0,
    };
  };

  for (const r of rows) {
    const br = String(r.bin_role || "").trim().toLowerCase() || null;
    if (!role && br) role = br;
    const start = asBin(r.s_id || r.start_bin, r.s_code || r.data?.start_code, r.s_qty, r.s_jc);
    const end = asBin(r.e_id || r.end_bin, r.e_code || r.data?.end_code || r.data?.code, r.e_qty, r.e_jc);

    if (br === "mid" && start && end) {
      pairs.push({ start, end });
      continue;
    }
    if (br === "end" && start) {
      if (!startMap.has(start.id)) startMap.set(start.id, start);
      continue;
    }
    // process START (or legacy) → end_bin
    if (end) {
      if (!endMap.has(end.id)) endMap.set(end.id, end);
    } else if (start && br !== "end") {
      if (!endMap.has(start.id)) endMap.set(start.id, start);
    }
  }

  if (!role) {
    if (pairs.length) role = "mid";
    else if (startMap.size && !endMap.size) role = "end";
    else role = "start";
  }

  return {
    role,
    starts: [...startMap.values()],
    ends: [...endMap.values()],
    pairs,
  };
}

/** Bin ledger lines created from a Production Entry (data.source + data.docno). */
export async function listEntryBinLines(docno) {
  const id = Number(docno);
  if (!(id > 0)) return [];

  const { rows } = await dbQuery(
    `SELECT t.id, t.type, t.mode, t.start_bin, t.end_bin, t.qty, t.pjobcardno, t.data, t.remark, t.created_at,
            sb.code AS start_code, eb.code AS end_code
     FROM ${T.BIN_MANAGE} t
     LEFT JOIN ${TM} sb ON sb.id = t.start_bin
     LEFT JOIN ${TM} eb ON eb.id = t.end_bin
     WHERE t.is_deleted = false
       AND (
         (COALESCE(t.data->>'source', '') = 'prod_entry' AND (t.data->>'docno') = $1)
         OR t.remark ILIKE $2
       )
     ORDER BY t.id ASC`,
    [String(id), `%Production Entry #${id}%`]
  );

  return (rows || []).map((r) => {
    const type = String(r.type || "").trim().toLowerCase();
    const qty = Number(r.qty) || 0;
    const startCode = String(r.start_code || "").trim() || null;
    const endCode = String(r.end_code || "").trim() || null;
    let label = endCode || startCode || "—";
    if (type === "transfer" && startCode && endCode) label = `${startCode} → ${endCode}`;
    else if (type === "relieve" && startCode) label = startCode;
    else if (type === "assign" && endCode) label = endCode;
    return {
      id: Number(r.id),
      type,
      qty,
      label,
      start_bin: r.start_bin != null ? Number(r.start_bin) : null,
      end_bin: r.end_bin != null ? Number(r.end_bin) : null,
      start_code: startCode,
      end_code: endCode,
      remark: r.remark || null,
    };
  });
}
