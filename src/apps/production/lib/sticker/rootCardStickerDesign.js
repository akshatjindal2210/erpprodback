/**
 * Production ROOT CARD (plan shift) — own 65×85 mm sticker (cloned layout, not RM coil file).
 * Coil stickers stay in rmstore/coilStickerDesign.js — do not share / edit that from here.
 *
 * Flow: plan.route → printRootCardStickers → buildRootCardStickerDocs (here) → HTML
 * Labels: JC No · Operator · Item Code · Item · QR `?root_card=`
 */
import fs from "fs";
import path from "path";
import QRCode from "qrcode";
import dbQuery from "../../../../config/db/db.js";
import { PRODUCTION_TABLES as T } from "../../../../config/db/dbTables.js";
import { resolveRootCardQrPayload } from "../../../core/lib/utils/qr/publicQrUrl.js";
import { getImsMapsSafe, canonicalCode } from "../../../ims/lib/utils/erp-api/lookup/imsLookup.js";

/** Change ROOT CARD print size here only (not RM coil). */
const W = 65;
const H = 85;
const FOOTER_MM = 1.7;
const QR_MM = 22;
const EMPTY = "—";

export function rootCardStickerSizeText() {
  return `${W}×${H} mm`;
}

const esc = (s) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const txt = (v) => {
  const s = v == null ? "" : String(v).trim();
  return s && s !== EMPTY ? s : "";
};
const show = (v) => txt(v) || EMPTY;

function fmtDate(v) {
  const s = v == null ? "" : String(v).trim();
  if (!s) return EMPTY;
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[3]}/${iso[2]}/${iso[1]}`;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return EMPTY;
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()}`;
}

function fmtTs(v = Date.now()) {
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return EMPTY;
  const p = (n) => String(n).padStart(2, "0");
  const h24 = d.getHours();
  return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()} ${p(h24 % 12 || 12)}:${p(d.getMinutes())} ${h24 >= 12 ? "PM" : "AM"}`;
}

/** MP_{mac}_{YYYY-MM-DD}_{shift} */
export function buildRootCardUid(s = {}) {
  const mac = txt(s.maccode) || txt(s.machineLabel || s.machine_label).toUpperCase() || "X";
  const day = String(s.date || "").slice(0, 10);
  const sh =
    s.shift != null && Number.isFinite(Number(s.shift))
      ? String(Number(s.shift))
      : txt(s.shiftCode || s.shift_code) || "0";
  return `MP_${mac}_${day}_${sh}`.replace(/\s+/g, "");
}

function hrsLabel(h) {
  const n = Number(h);
  return Number.isFinite(n) && n > 0 ? `${Math.round(n * 10) / 10} H` : "";
}

function opNames(ops) {
  return (Array.isArray(ops) ? ops : [])
    .map((o) => txt(o?.emp_name || o?.name))
    .filter(Boolean)
    .join(", ");
}

async function itemsByJc(jobCards = []) {
  const nos = [...new Set(jobCards.map((v) => txt(v).toUpperCase()).filter(Boolean))];
  const map = new Map();
  if (!nos.length) return map;

  const rows = await dbQuery(
    `SELECT pjobcardno, itemdcode FROM ${T.JC}
      WHERE COALESCE(is_deleted, false) = false
        AND UPPER(TRIM(pjobcardno)) = ANY($1::text[])`,
    [nos]
  );

  let itemMap = new Map();
  try {
    ({ itemMap } = await getImsMapsSafe());
  } catch {
    /* empty */
  }

  for (const r of rows || []) {
    const jc = txt(r.pjobcardno).toUpperCase();
    if (!jc) continue;
    const d = Number(r.itemdcode);
    const info = d > 0 ? itemMap.get(canonicalCode(d)) || {} : {};
    map.set(jc, {
      item_code: txt(info.item_code) || (d > 0 ? String(d) : ""),
      item_desc: txt(info.item_desc),
    });
  }
  return map;
}

let logoB64 = null;
try {
  for (const p of [path.join(process.cwd(), "logo.png"), path.join(process.cwd(), "backend", "logo.png")]) {
    if (fs.existsSync(p)) {
      logoB64 = `data:image/png;base64,${fs.readFileSync(p).toString("base64")}`;
      break;
    }
  }
} catch {
  /* logo N/A */
}

const CSS = `
#html-content-holder.root-sticker{
  display:grid;
  grid-template-rows:5.4mm 7.4mm 7.4mm 7.4mm 7.4mm 7.4mm 7.4mm 29.6mm 4mm;
  height:${H}mm;max-height:${H}mm;padding:0.8mm;margin:0 auto;border:none;box-sizing:border-box;
}
#html-content-holder.root-sticker *{box-sizing:border-box;font-family:Arial,Helvetica,sans-serif}
.root-sticker .st-row{display:flex;align-items:stretch;min-height:0;max-height:100%;overflow:hidden;width:100%}
.root-sticker .st-row.rm-field{align-items:center;flex-wrap:nowrap}
.root-sticker .st-row.st-footer{overflow:visible;max-height:none;align-items:center}
.root-sticker .st-box{border-left:.4px solid #000;border-right:.4px solid #000;border-bottom:.4px solid #000;border-top:none;overflow:hidden;width:100%;min-height:0;background:#fff}
.root-sticker .st-box.first{border-top:.4px solid #000}
.root-sticker .st-label{
  display:block;flex:0 0 auto;margin:0;padding:0;
  font-size:2mm;line-height:1.15;font-weight:700;
  text-transform:uppercase;letter-spacing:.02em;color:#000;
  -webkit-print-color-adjust:exact;print-color-adjust:exact;
}
.root-sticker .st-val,.root-sticker .st-val-wrap,.root-sticker .st-condition,.root-sticker .st-mid,.root-sticker .st-ts{
  display:block;flex:0 0 auto;margin:0;padding:0;color:#000;
  white-space:nowrap;overflow:visible;line-height:1.15;
}
.root-sticker .st-val,.root-sticker .st-val-wrap,.root-sticker .st-mid,.root-sticker .st-condition{font-size:2.7mm}
.root-sticker .st-val,.root-sticker .st-val-wrap,.root-sticker .st-mid{font-weight:700}
.root-sticker .st-val.st-condition{font-weight:900;-webkit-text-stroke:.35px #000}
.root-sticker .st-val-wrap{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis}
.root-sticker .st-ts{font-size:2mm;font-weight:800;line-height:1.1}
.rm-field,.rm-half-field,.root-sticker .st-left-cell{
  display:flex;flex-direction:row;align-items:center;gap:.5mm;
  padding:0 1mm;min-width:0;width:100%;height:100%;overflow:hidden;
}
.root-sticker .st-split{display:flex;width:100%;height:100%;min-width:0;align-items:stretch}
.root-sticker .st-split .rm-half-field{padding:0 .7mm}
.root-sticker .st-col6{width:50%;min-width:0;overflow:hidden;display:flex;align-items:center}
.root-sticker .st-col6.l{border-right:.4px solid #000}
.rm-header{align-items:center;padding:0;overflow:hidden}
.rm-logo,.rm-header-spacer{width:12mm;flex-shrink:0;height:100%}
.rm-logo{display:flex;align-items:center;justify-content:center;padding:.15mm}
.rm-logo img{max-width:10.5mm;max-height:4mm;object-fit:contain;filter:grayscale(1) brightness(0)}
.rm-logo-fallback{font-weight:900;font-size:2.6mm;line-height:1;color:#000}
.rm-title{
  flex:1;display:flex;align-items:center;justify-content:center;
  font-size:2.9mm;font-weight:900;letter-spacing:.05em;text-transform:uppercase;
  color:#000;line-height:1;min-width:0;height:100%;padding:0 .3mm;
  overflow:hidden;white-space:nowrap;
}
.root-sticker .st-bottom{display:flex;height:100%;width:100%;min-height:0}
.root-sticker .st-left{
  width:50%;border-right:.4px solid #000;
  display:grid;grid-template-rows:repeat(4,7.4mm);
  min-height:0;align-content:stretch;
}
.root-sticker .st-left-cell{
  min-height:0;height:7.4mm;max-height:7.4mm;overflow:hidden;
  display:flex;flex-direction:row;align-items:center;gap:.5mm;padding:0 1mm;
}
.root-sticker .st-left-cell + .st-left-cell{border-top:.4px solid #000}
.root-sticker .st-right{
  width:50%;padding:.3mm;
  display:flex;flex-direction:column;align-items:center;justify-content:center;
  min-height:0;gap:.2mm;
}
.root-sticker .st-qr-wrap{flex:0 0 auto;display:flex;align-items:center;justify-content:center;width:100%;overflow:hidden}
.root-sticker .st-qr-wrap img{display:block;width:${QR_MM}mm;height:${QR_MM}mm;object-fit:contain}
.root-sticker .st-qr-uid{
  font-size:8.5px;font-weight:700;font-family:monospace;
  line-height:1.5;word-break:break-all;text-align:center;color:#000;
  margin:0;max-width:100%;overflow:hidden;max-height:5mm;flex-shrink:0;
}
.root-sticker .st-footer{
  border:none !important;background:transparent;
  display:flex;align-items:center;justify-content:space-between;gap:1mm;
  padding:.25mm .5mm .2mm;width:100%;min-height:0;overflow:visible;max-height:none;
}
.root-sticker .st-footer .st-meta-item{display:inline-flex;flex-direction:row;align-items:center;gap:.35mm;min-width:0;overflow:visible;line-height:1.15}
.root-sticker .st-footer .st-meta-left-block{flex:1 1 auto;justify-content:flex-start;text-align:left}
.root-sticker .st-footer .st-meta-right-block{flex:0 0 auto;justify-content:flex-end;text-align:right;margin-left:auto}
.root-sticker .st-footer .st-label{
  display:inline;text-transform:none;font-size:${FOOTER_MM}mm;font-weight:700;
  flex-shrink:0;color:#000;letter-spacing:0;line-height:1.15;
}
.root-sticker .st-footer .st-val,
.root-sticker .st-footer .st-ts{
  display:inline;flex:0 1 auto;min-width:0;margin-top:0;
  font-size:${FOOTER_MM}mm;font-weight:800;line-height:1.15;color:#000;
}
`;

function cell(label, value, { wrap = false, cls = "" } = {}) {
  const vCls = ["st-val", wrap ? "st-val-wrap" : "", cls].filter(Boolean).join(" ");
  return `<span class="st-label">${esc(label)}:</span><span class="${vCls}">${value}</span>`;
}

function buildCardHtml(f) {
  const logo = logoB64
    ? `<img src="${logoB64}" alt="" />`
    : `<div class="rm-logo-fallback">JFL</div>`;
  const qr = f.qrUrl
    ? `<img src="${f.qrUrl}" alt="${esc(f.uid)}" />`
    : `<div style="width:${QR_MM}mm;height:${QR_MM}mm;border:1px solid #000;display:flex;align-items:center;justify-content:center;font-size:7px;">QR N/A</div>`;

  return `<div id="html-content-holder" class="root-sticker" style="background:#fff;width:${W}mm;height:${H}mm;max-height:${H}mm;border:none;overflow:hidden;box-sizing:border-box;">
    <div class="st-row st-box first rm-header">
      <div class="rm-logo">${logo}</div>
      <div class="rm-title">${esc(f.title)}</div>
      <div class="rm-header-spacer" aria-hidden="true"></div>
    </div>
    <div class="st-row st-box st-split">
      <div class="st-col6 l rm-half-field">${cell("Condition", f.condition, { cls: "st-condition" })}</div>
      <div class="st-col6 rm-half-field">${cell("Color", f.conditionColor)}</div>
    </div>
    <div class="st-row st-box st-split">
      <div class="rm-half-field" style="flex:0 0 33%;width:33%;border-right:.4px solid #000">${cell("Grade", f.grade, { cls: "st-condition" })}</div>
      <div class="rm-half-field" style="flex:0 0 31%;width:31%;border-right:.4px solid #000">${cell("Color", f.gradeColor)}</div>
      <div class="rm-half-field" style="flex:0 0 36%;width:36%">${cell("Shift", f.size)}</div>
    </div>
    <div class="st-row st-box rm-field">${cell("JC No", f.jcNo)}</div>
    <div class="st-row st-box rm-field">${cell("Operator", f.operator, { wrap: true })}</div>
    <div class="st-row st-box rm-field">${cell("Item Code", f.itemCode)}</div>
    <div class="st-row st-box rm-field">${cell("Item", f.itemDesc, { wrap: true })}</div>
    <div class="st-row st-box st-bottom">
      <div class="st-left">
        <div class="st-left-cell">${cell("UID", f.mrnUid, { cls: "st-mid" })}</div>
        <div class="st-left-cell">${cell("Date", f.mrnDate, { cls: "st-mid" })}</div>
        <div class="st-left-cell">${cell("Machine", f.machine, { cls: "st-mid" })}</div>
        <div class="st-left-cell">${cell("Hours", f.qty, { cls: "st-mid" })}</div>
      </div>
      <div class="st-right">
        <div class="st-qr-wrap">${qr}</div>
        <div class="st-qr-uid">${esc(f.uid)}</div>
      </div>
    </div>
    <div class="st-row st-footer">
      <span class="st-meta-item st-meta-left-block">
        <span class="st-val st-ts">${f.createdBy}</span>
        <span class="st-label st-ts">||</span>
        <span class="st-val st-ts">${f.timestamp}</span>
      </span>
    </div>
  </div>`;
}

async function buildCard(row) {
  const uid = txt(row.uid) || "MP";
  let qrUrl = "";
  try {
    const payload = await resolveRootCardQrPayload({ root_card: uid });
    if (payload) {
      qrUrl = await QRCode.toDataURL(payload, {
        width: 320,
        margin: 0,
        color: { dark: "#000000", light: "#ffffff" },
      });
    }
  } catch {
    /* QR N/A */
  }

  return buildCardHtml({
    title: "ROOT CARD",
    condition: esc(show(row.condition)),
    conditionColor: esc(show(row.condition_color)),
    grade: esc(show(row.grade)),
    gradeColor: esc(show(row.grade_color)),
    size: esc(show(row.shift_code)),
    jcNo: esc(show(row.jc_no)),
    operator: esc(show(row.operator)),
    itemCode: esc(show(row.item_code)),
    itemDesc: esc(show(row.item_desc)),
    mrnUid: esc(show(uid)),
    mrnDate: esc(fmtDate(row.doc_dt)),
    machine: esc(show(row.machine)),
    qty: esc(show(row.hours_label)),
    uid,
    qrUrl,
    createdBy: esc(show(row.printed_by)),
    timestamp: esc(fmtTs(row.printed_at)),
  });
}

function toPrintRow(slot = {}, { item = {}, printedBy, printedAt } = {}) {
  const sh =
    slot.shift != null && Number.isFinite(Number(slot.shift)) ? Number(slot.shift) : null;
  const shiftCode = txt(
    slot.shiftCode || slot.shift_code || (sh != null ? `S${sh}` : "")
  ).toUpperCase();
  const hrs = hrsLabel(slot.hours);
  const day = String(slot.date || "").slice(0, 10);
  const uid = buildRootCardUid({ ...slot, shift: sh, shiftCode });
  const machine = txt(slot.machineLabel || slot.machine_label || slot.maccode).toUpperCase();

  return {
    uid,
    doc_dt: /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : null,
    jc_no: txt(slot.jc || slot.job_card_no),
    operator: opNames(slot.operators),
    item_code: txt(item.item_code || slot.item_code || slot.prime_item_code),
    item_desc: txt(item.item_desc || slot.item_desc || slot.prime_item_desc),
    shift_code: shiftCode || "1",
    machine,
    hours_label: hrs || "0",
    condition: "TEST",
    condition_color: "",
    grade: "TEST",
    grade_color: "",
    printed_by: txt(printedBy) || "PLAN",
    printed_at: printedAt || new Date().toISOString(),
  };
}

function buildPrintDocument(cards = [], print_title = "ROOT CARD") {
  return `<html><head><title>${esc(print_title)}</title><style>
@page{margin:0;size:${W}mm ${H}mm}
html,body{margin:0;padding:0;width:${W}mm;font-family:Arial,sans-serif;background:#fff;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.sticker-wrap{margin:0;padding:0;width:${W}mm}
.sticker-card{page-break-inside:avoid;break-inside:avoid;width:${W}mm;height:${H}mm;max-height:${H}mm;overflow:hidden;box-sizing:border-box}
.sticker-card:not(:last-child){page-break-after:always;break-after:page}
.sticker-card:last-child{page-break-after:avoid;break-after:avoid}
${CSS}</style></head><body><div class="sticker-wrap">${cards
    .map((c) => `<div class="sticker-card">${c}</div>`)
    .join("")}</div></body></html>`;
}

/** slots → HTML. Frontend only prints. */
export async function buildRootCardStickerDocs(slots = [], { printedBy } = {}) {
  const list = (Array.isArray(slots) ? slots : []).filter(Boolean);
  if (!list.length) throw Object.assign(new Error("No slots to print."), { statusCode: 400 });

  const byJc = await itemsByJc(list.map((s) => s.jc || s.job_card_no));
  const printedAt = new Date().toISOString();
  const cards = [];

  for (const slot of list) {
    const key = txt(slot.jc || slot.job_card_no).toUpperCase();
    cards.push(
      await buildCard(toPrintRow(slot, { item: byJc.get(key) || {}, printedBy, printedAt }))
    );
  }

  const print_title = cards.length === 1 ? "ROOT CARD" : `ROOT CARD × ${cards.length}`;
  return {
    html: buildPrintDocument(cards, print_title),
    print_title,
    total: cards.length,
    size_text: rootCardStickerSizeText(),
  };
}
