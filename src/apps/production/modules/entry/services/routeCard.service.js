/**
 * Gather the root card from each source, then hand it to printRouteCard.
 */
import { canonicalCode, getImsMapsSafe } from "../../../../ims/lib/utils/erp-api/lookup/imsLookup.js";
import { findPrimeIdsByItems, loadStages, PROCESS_TYPE } from "../../../../engineering/modules/item-process/models/itemProcess.model.js";
import { PROCESS_STATUS_LABELS } from "../../jc/processPlanStatus.js";
import { printRouteCard } from "../../../lib/sticker/entryRouteCardPrint.js";
import { scanBin } from "../../bin-manage/models/binTrayLive.model.js";
import { runningJcs } from "./entry.service.js";
import { findCardEntry, findCoilHead, findJobCard, findMachineByCode, findMachinePlanJcs, findPeRunProcs, findPlanRows } from "../models/routeCard.model.js";
import { findCoilByUid, resolveEffectiveShopFloorLockAssignment } from "../../../../rmstore/modules/coil/models/coil.model.js";

const RANK = ["complete", "pending", "planning", "hold", "running"];

/**
 * Root card print payload.
 * Qty only when from Production Entry (`includeQty`). Machine/bin scan → blank qty.
 * Optional entryDocno pins one PE row for OK qty (oqty).
 */
export async function getPrintedRouteCard(jcId, printedBy, { entryDocno = null, includeQty = false } = {}) {
  const id = String(jcId || "").trim();
  if (!id) throw Object.assign(new Error("Job card is required."), { status: 400 });

  const jc = await findJobCard(id);
  if (!jc?.pjobcardno) throw Object.assign(new Error("Job card not found."), { status: 404 });

  const [planRows, coil, ims, entry, peRunProcs] = await Promise.all([
    findPlanRows(jc.pjobcardno),
    findCoilHead(jc.pjobcardno),
    getImsMapsSafe(),
    findCardEntry(jc.pjobcardno, entryDocno),
    findPeRunProcs(jc.pjobcardno),
  ]);
  // OK qty of that entry (0 when blank); no entry → planqty below.
  const peOkQty = entry ? (Number.isFinite(Number(entry.oqty)) ? Number(entry.oqty) : 0) : null;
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
      stage = { proccode, stage_no: Number(r.stage_no) || null, process: String(r.process_name || "").trim() || String(proccode), machines: [], maccodes: [], status };
      byKey.set(key, stage);
      grouped.push(stage);
    }
    if (RANK.indexOf(status) > RANK.indexOf(stage.status)) stage.status = status;
    const machine = String(r.machine_name || "").trim() || (Number(r.maccode) > 0 ? String(r.maccode) : "");
    if (machine && !stage.machines.includes(machine)) stage.machines.push(machine);
    if (Number(r.maccode) > 0 && !stage.maccodes.includes(Number(r.maccode))) stage.maccodes.push(Number(r.maccode));
  }

  const primeId = (await findPrimeIdsByItems([primeDcode], { approvedOnly: false })).get(Number(primeDcode)) || null;
  const prime = primeId ? (await loadStages([primeId], PROCESS_TYPE.PRIME)).get(Number(primeId)) : null;
  const connectId = Number(prime?.connecting_process_id);
  const connectName = String(prime?.connecting_process_name || "").trim();
  if (connectId > 0 && connectName && !grouped.some((s) => s.proccode === connectId)) {
    grouped.push({ proccode: connectId, stage_no: null, process: connectName, machines: [], maccodes: [], status: "pending" });
  }
  if (!grouped.length) throw Object.assign(new Error("No process stages found for this job card."), { status: 404 });

  // Status ✓ + DATE from PE rproc (not plan Done/Running): proc1 PE → tick+date; proc2 later → same.
  // A process in more than one stage → each stage ticks from its own PE; else any PE of the process.
  const uses = new Map();
  for (const s of grouped) uses.set(s.proccode, (uses.get(s.proccode) || 0) + 1);
  const stages = grouped.map((s) => {
    const peDate = peRunProcs.get(s.proccode, uses.get(s.proccode) > 1 ? s.stage_no : null);
    return {
      proccode: s.proccode,
      process: s.process,
      machine: s.machines.join(", ") || "—",
      status: s.status === "complete" ? "Done" : PROCESS_STATUS_LABELS[s.status] || "Pending",
      checked: peDate !== undefined,
      date: peDate || "",
    };
  });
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
  // PE print only: OK qty (oqty), else planqty. Machine/bin scan → blank.
  let qtyText = "";
  if (includeQty) {
    const qty = peOkQty != null && Number.isFinite(Number(peOkQty)) ? Number(peOkQty) : Number(jc.planqty);
    qtyText = Number.isFinite(qty) ? String(Math.round(qty * 1000) / 1000) : "";
  }

  // QR label: jobcard_machine_PEdocno (machine = maccode of that entry). No entry → jobcard_runmachine.
  const jobcardno = jc.jobcardno != null ? String(jc.jobcardno).trim() : "";
  const labelMac = Number(entry?.machine) || grouped[runAt]?.maccodes?.[0] || null;
  const qrLabel = jobcardno ? [jobcardno, labelMac, entry ? Number(entry.docno) || null : null].filter(Boolean).join("_") : "";

  const card = {
    jc: {
      jc_no: String(jc.pjobcardno).trim(),
      qr_label: qrLabel,
      item_code: String(item.item_code || "").trim() || null,
      item_name: String(item.item_desc || "").trim() || null,
      mrn_uid: coil.mrn_uid || null,
      date: day ? `${day[3]}/${day[2]}/${day[1]}` : "—",
      qty: qtyText,
      show_qty: includeQty,
      run_machine: machineOf(run),
      next_machine: next ? machineOf(next) : "-",
      run_process: run.process || "—",
      next_process: next ? next.process : "-",
    },
    stages,
  };
  return { ...card, ...(await printRouteCard(card, printedBy)) };
}

/** Scan → job card(s). First match wins: JC no · machine (its running JCs) · bin · RM coil. */
async function jcsFromScan(text) {
  const qr = new URLSearchParams(text.split("?")[1] || "");
  // Prefer route_card / machine_no; coil_no_uid only when no bin QR params (tray_code / id).
  const hasBinQr = Boolean(qr.get("tray_code") || qr.get("tray") || qr.get("id"));
  const value = (
    qr.get("route_card") ||
    qr.get("machine_no") ||
    (!hasBinQr ? qr.get("coil_no_uid") : null) ||
    text
  ).trim();

  // Scan: JC number only (normalized). Do not match prod_jc.docno — a plain number is often a machine/bin/coil.
  const jc = await findJobCard(value, { byDocno: false });
  if (jc) return [jc.pjobcardno];

  // Machine (number or name): its running job cards; none running → any job card planned on it, latest first.
  const machine = await findMachineByCode(value);
  if (machine) {
    const running = (await runningJcs({ maccode: machine.maccode })).data.map((r) => r.pjobcardno);
    if (running.length) return running;
    const planned = await findMachinePlanJcs(machine.maccode);
    if (planned.length) return planned;
    throw Object.assign(new Error(`No job card is planned on machine ${machine.macname || machine.macno}.`), { status: 404 });
  }

  const bin = await scanBin(text).catch(() => null); // reads bin QR (tray_code / id) itself
  if (bin) {
    // Bin matched but empty of JC → stop (do not fall through to coil on the same scan text).
    return bin.pjobcardno ? [bin.pjobcardno] : [];
  }

  const coil = await findCoilByUid(value);
  // After reassign, use balance / target JC — not store-out issue JC.
  const coilJc = resolveEffectiveShopFloorLockAssignment(coil).pjobcardno;
  return coilJc ? [coilJc] : [];
}

/**
 * Generate Root Card (RM Store → In-Process Request).
 * { code } = raw scan, or { jc } = job card picked when a machine runs more than one.
 */
export async function scanRootCard({ code, jc } = {}, printedBy = "") {
  const text = String(code ?? "").trim();
  const picked = String(jc ?? "").trim();
  if (!picked && !text) throw Object.assign(new Error("Scan a root card, machine, bin or coil."), { status: 400 });

  const jcs = picked ? [picked] : await jcsFromScan(text);
  if (!jcs.length) throw Object.assign(new Error("No job card found for this scan."), { status: 404 });
  if (jcs.length > 1) return { choices: jcs };

  const card = await getPrintedRouteCard(jcs[0], printedBy);
  return { jc: card.jc.jc_no, html: card.html, print_title: card.print_title };
}
