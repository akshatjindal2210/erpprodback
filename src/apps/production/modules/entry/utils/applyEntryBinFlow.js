import { assignBin, relieveBin, transferBin } from "../../bin-manage/models/binManage.model.js";

function httpErr(status, message) {
  return Object.assign(new Error(message), { status });
}

/**
 * After prod_entry create — apply OK qty to bins.
 * Prefers flow.lines[] (multi). Legacy single start_bin/end_bin still works.
 *
 * START → assign Output · MID → transfer · END → relieve Input
 */
async function applyOneLine(mode, line, base, fallbackQty) {
  const qty = Math.max(0, Number(line.qty ?? fallbackQty) || 0);
  if (!(qty > 0)) throw httpErr(400, "OK qty must be greater than 0 for bin.");

  const row = { ...base, qty, remark: `${base.remark} ${qty}` };
  const startBin = Number(line.start_bin) > 0 ? Number(line.start_bin) : null;
  const endBin = Number(line.end_bin) > 0 ? Number(line.end_bin) : null;

  if (mode === "assign") {
    if (!endBin) throw httpErr(400, "Output bin required.");
    return assignBin({ ...row, end_bin: endBin, bin_role: "start" });
  }
  if (mode === "transfer") {
    if (!startBin || !endBin) throw httpErr(400, "Input and output bins required.");
    return transferBin({ ...row, start_bin: startBin, end_bin: endBin, mode: "partial" });
  }
  if (mode === "relieve") {
    if (!startBin) throw httpErr(400, "Input bin required.");
    return relieveBin({ ...row, end_bin: startBin });
  }
  throw httpErr(400, "Invalid bin mode.");
}

export async function applyEntryBinFlow(flow = {}, { docno = null, actor = null } = {}) {
  const mode = String(flow.mode || "").trim().toLowerCase();
  const pjobcardno = String(flow.pjobcardno || flow.jc || "").trim();
  if (!pjobcardno) throw httpErr(400, "Job card required for bin.");

  const pe = Number(docno) > 0 ? Number(docno) : Number(flow.docno) > 0 ? Number(flow.docno) : null;
  const mac = Number(flow.machine) > 0 ? Number(flow.machine) : null;
  const st = Number(flow.stage) > 0 ? Number(flow.stage) : null;

  const base = {
    pjobcardno,
    remark: pe ? `Production Entry #${pe} · OK qty` : `Production Entry · OK qty`,
    actor,
    source: "prod_entry",
    ...(pe ? { docno: pe } : {}),
    ...(mac ? { machine: mac } : {}),
    ...(st ? { stage: st } : {}),
  };

  const multi = Array.isArray(flow.lines) ? flow.lines.filter(Boolean) : [];
  const lines = multi.length
    ? multi
    : [{ start_bin: flow.start_bin, end_bin: flow.end_bin, qty: flow.qty }];

  const results = [];
  for (const line of lines) {
    results.push(await applyOneLine(mode, line, base, flow.qty));
  }
  return results.length === 1 ? results[0] : results;
}
