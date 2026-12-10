/**
 * Gather the root card from each source, then hand it to printRouteCard.
 */
import { canonicalCode, getImsMapsSafe } from "../../../../ims/lib/utils/erp-api/lookup/imsLookup.js";
import { findPrimeIdsByItems, loadStages, PROCESS_TYPE } from "../../../../engineering/modules/item-process/models/itemProcess.model.js";
import { PROCESS_STATUS_LABELS } from "../../jc/processPlanStatus.js";
import { printRouteCard } from "../../../lib/sticker/entryRouteCardPrint.js";
import { findCoilHead, findJobCard, findPlanRows } from "../models/routeCard.model.js";

const RANK = ["complete", "pending", "planning", "hold", "running"];

export async function getPrintedRouteCard(jcId, printedBy) {
  const id = String(jcId || "").trim();
  if (!id) throw Object.assign(new Error("Job card is required."), { status: 400 });

  const jc = await findJobCard(id);
  if (!jc?.pjobcardno) throw Object.assign(new Error("Job card not found."), { status: 404 });

  const [planRows, coil, ims] = await Promise.all([
    findPlanRows(jc.pjobcardno),
    findCoilHead(jc.pjobcardno),
    getImsMapsSafe(),
  ]);
  const item = ims.itemMap.get(canonicalCode(jc.itemdcode)) || {};
  const primeDcode = Number(item.primitemdcode) || Number(jc.itemdcode);

  const grouped = [];
  const byKey = new Map();
  for (const r of planRows || []) {
    const proccode = Number(r.proccode);
    if (!(proccode > 0)) continue;
    const key = `${r.stage_no ?? ""}:${proccode}`;
    let stage = byKey.get(key);
    const status = RANK.includes(String(r.status || "").trim().toLowerCase()) ? String(r.status).trim().toLowerCase() : "pending";
    if (!stage) {
      stage = { proccode, process: String(r.process_name || "").trim() || String(proccode), machines: [], status };
      byKey.set(key, stage);
      grouped.push(stage);
    }
    if (RANK.indexOf(status) > RANK.indexOf(stage.status)) stage.status = status;
    const machine = String(r.machine_name || "").trim() || (Number(r.maccode) > 0 ? String(r.maccode) : "");
    if (machine && !stage.machines.includes(machine)) stage.machines.push(machine);
  }

  const primeId = (await findPrimeIdsByItems([primeDcode], { approvedOnly: false })).get(Number(primeDcode)) || null;
  const prime = primeId ? (await loadStages([primeId], PROCESS_TYPE.PRIME)).get(Number(primeId)) : null;
  const connectId = Number(prime?.connecting_process_id);
  const connectName = String(prime?.connecting_process_name || "").trim();
  if (connectId > 0 && connectName && !grouped.some((s) => s.proccode === connectId)) {
    grouped.push({ proccode: connectId, process: connectName, machines: [], status: "pending" });
  }
  if (!grouped.length) throw Object.assign(new Error("No process stages found for this job card."), { status: 404 });

  const stages = grouped.map((s) => ({
    proccode: s.proccode,
    process: s.process,
    machine: s.machines.join(", ") || "—",
    status: s.status === "complete" ? "Done" : PROCESS_STATUS_LABELS[s.status] || "Pending",
  }));
  let runAt = -1;
  for (const label of ["Running", "Hold", "Planning", "Pending"]) {
    runAt = stages.findIndex((s) => s.status === label);
    if (runAt >= 0) break;
  }
  if (runAt < 0) runAt = stages.length - 1;
  const run = stages[runAt] || {};
  const next = stages[runAt + 1];
  const machineOf = (s) => (s?.machine && s.machine !== "—" ? s.machine : "—");
  const day = String(jc.jobcarddt || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  const qty = Number(jc.planqty);

  const card = {
    jc: {
      jc_no: String(jc.pjobcardno).trim(),
      jobcardno: jc.jobcardno != null && String(jc.jobcardno).trim() !== "" ? String(jc.jobcardno).trim() : "",
      docno: jc.docno != null && String(jc.docno).trim() !== "" ? String(jc.docno).trim() : "",
      item_code: String(item.item_code || "").trim() || null,
      item_name: String(item.item_desc || "").trim() || null,
      coil: coil.mrn,
      inspector: coil.inspector,
      date: day ? `${day[3]}/${day[2]}/${day[1]}` : "—",
      qty: Number.isFinite(qty) ? String(Math.round(qty * 1000) / 1000) : "—",
      run_machine: machineOf(run),
      next_machine: next ? machineOf(next) : "-",
      run_process: run.process || "—",
      next_process: next ? next.process : "-",
    },
    stages,
  };
  return { ...card, ...(await printRouteCard(card, printedBy)) };
}
