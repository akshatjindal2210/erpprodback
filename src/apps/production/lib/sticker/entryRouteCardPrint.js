/**
 * Production Entry root card print. Pass a finished card; this file does not read the database.
 * card = { jc, stages }
 */
import QRCode from "qrcode";
import { getStickerCompanyInfo } from "../../../core/configuration/models/appConfig.model.js";
import { getPrintLogoDataUrl } from "../../../core/lib/utils/print/printLogo.js";
import { resolveRouteCardQrPayload } from "../../../core/lib/utils/qr/publicQrUrl.js";
import { RM_STICKER_HEIGHT_MM, RM_STICKER_WIDTH_MM } from "../../../rmstore/lib/sticker/coilStickerDesign.js";

const W = RM_STICKER_WIDTH_MM;
const H = RM_STICKER_HEIGHT_MM;
const FORM_CODE = "QA/F/52 - 02";
const FORM_REV = "19/12/2026";
const PER_CARD = 7;
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const CSS = `
@page{margin:0;size:${W}mm ${H}mm}
html,body,.sticker-wrap,.sticker-card{
  width:${W}mm !important;height:${H}mm !important;
  max-width:${W}mm !important;max-height:${H}mm !important;
  margin:0;padding:0;box-sizing:border-box;
}
#html-content-holder.rm-sticker.route-card{
  display:flex;flex-direction:column;grid-template-rows:none;
  width:100% !important;height:100% !important;
  max-width:100% !important;max-height:100% !important;min-height:0 !important;
  box-sizing:border-box;padding:0.6mm;background:#fff;overflow:hidden;
}
.route-card .rc-sheet{
  flex:1;min-height:0;display:flex;flex-direction:column;
  border:1px solid #000;overflow:hidden;background:#fff;
}
.route-card .rc-co{
  position:relative;display:flex;align-items:center;justify-content:center;
  text-align:center;min-height:7.4mm;
  padding:0.6mm 1mm;border-bottom:1px solid #000;flex:0 0 auto;
}
.route-card .rc-logo{
  position:absolute;left:0.6mm;top:50%;transform:translateY(-50%);
  width:8mm;height:6.2mm;
  display:flex;align-items:center;justify-content:center;
}
.route-card .rc-logo img{max-width:7.6mm;max-height:5.8mm;object-fit:contain;filter:grayscale(1) brightness(0)}
.route-card .rc-co-text{width:100%;padding:0 9mm;min-width:0;text-align:center}
.route-card .rc-co-name{
  font-size:2.7mm;font-weight:900;letter-spacing:.02em;line-height:1.05;
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
}
.route-card .rc-co-addr{
  margin-top:0.25mm;font-size:1.5mm;font-weight:700;line-height:1.1;
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
}
.route-card .rc-banner{
  text-align:center;font-size:2.6mm;font-weight:900;letter-spacing:.12em;
  border-bottom:1px solid #000;padding:0.5mm 1mm;flex:0 0 auto;
}
.route-card .rc-id{display:flex;flex-direction:column;flex:0 0 auto}
.route-card .rc-top{display:flex;align-items:stretch}
.route-card .rc-top .rc-meta{flex:1;min-width:0;border-bottom:none}
.route-card .rc-qr{
  width:18mm;flex:0 0 18mm;border-left:1px solid #000;box-sizing:border-box;
  display:flex;flex-direction:column;align-items:center;justify-content:center;
  padding:1.4mm;gap:0.8mm;min-width:0;
}
.route-card .rc-qr .st-qr-wrap{
  width:13.2mm;height:13.2mm;display:flex;align-items:center;justify-content:center;
}
.route-card .rc-qr .st-qr-wrap img{width:13.2mm;height:13.2mm;display:block}
.route-card .rc-qr .st-qr-uid{
  font-family:Arial,Helvetica,sans-serif;font-size:1.85mm;font-weight:700;
  line-height:1.1;letter-spacing:0;text-align:center;width:100%;
}
.route-card .rc-meta{width:100%;border-collapse:collapse;table-layout:fixed}
.route-card .rc-meta th,.route-card .rc-meta td,
.route-card .rc-pair th,.route-card .rc-pair td{
  box-sizing:border-box;
  font-family:Arial,Helvetica,sans-serif;
  font-size:1.85mm;font-weight:700;line-height:1.1;
  padding:0.7mm 1mm;text-align:left;vertical-align:middle;
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:#000;background:#fff;
}
.route-card .rc-meta th.rc-desc-h,
.route-card .rc-meta td.rc-desc{
  white-space:normal;overflow:hidden;text-overflow:ellipsis;
  line-height:1.2;vertical-align:top;height:7mm;
  /* rowspan cells are not :last-child — drop bottom so it does not stack on .rc-pair */
  border-bottom:none !important;
}
.route-card .rc-meta tr.rc-desc-pad{height:3.5mm;border:none}
.route-card .rc-meta tr.rc-after-desc th,
.route-card .rc-meta tr.rc-after-desc td{
  border-top:1px solid #000;
}
.route-card .rc-meta td.rc-mrn{
  white-space:normal;overflow:hidden;text-overflow:ellipsis;
  line-height:1.15;vertical-align:top;
}
.route-card .rc-meta th,.route-card .rc-meta td{border-bottom:1px solid #000;border-right:1px solid #000}
.route-card .rc-meta col.rc-c1,.route-card .rc-pair col.rc-c1{width:18mm}
/* Meta / pair seam: only one 1px line (pair first row top) */
.route-card .rc-meta tr:last-child th,.route-card .rc-meta tr:last-child td{border-bottom:none}
.route-card .rc-pair{width:100%;border-collapse:collapse;table-layout:fixed;border-spacing:0}
.route-card .rc-pair col.rc-c3{width:6.2mm}
.route-card .rc-pair col.rc-c4{width:11mm}
.route-card .rc-pair col.rc-c5{width:15mm}
/* Single horizontal rules — bottom only (avoids bold double top+bottom in print) */
.route-card .rc-pair th,.route-card .rc-pair td{
  border-top:none;border-bottom:1px solid #000;border-right:1px solid #000;
}
.route-card .rc-pair tr:first-child th,.route-card .rc-pair tr:first-child td{border-top:1px solid #000}
.route-card .rc-pair td:last-child,.route-card .rc-pair th:last-child{border-right:none}
.route-card .rc-pair td.rc-datehead{text-align:center}
.route-card .rc-stage td{height:4.5mm;text-align:center}
.route-card .rc-stage .rc-name{text-align:left}
.route-card .rc-stage .rc-tick{padding-left:0.3mm;padding-right:0.3mm}
.route-card .rc-meta td:last-child,.route-card .rc-meta th:last-child{border-right:none}
.route-card .rc-box{
  display:inline-flex;align-items:center;justify-content:center;
  width:2.2mm;height:2.2mm;border:1px solid #000;
  font-size:1.7mm;font-weight:700;line-height:1;
}
.route-card .st-footer{
  flex:0 0 auto;width:100%;box-sizing:border-box;
  display:flex;align-items:center;justify-content:space-between;gap:1mm;
  padding:0.25mm 0.4mm 0;overflow:hidden;
}
.route-card .st-footer .st-meta-item{
  display:inline-flex;flex-direction:row;align-items:center;gap:0.35mm;
  min-width:0;line-height:1.15;white-space:nowrap;
}
.route-card .st-footer .st-meta-left-block{flex:1 1 auto;justify-content:flex-start}
.route-card .st-footer .st-meta-right-block{flex:0 0 auto;justify-content:flex-end;margin-left:auto}
.route-card .st-footer .st-label,
.route-card .st-footer .st-val{
  font-family:Arial,Helvetica,sans-serif;font-size:1.7mm;font-weight:700;
  line-height:1.15;color:#000;letter-spacing:0;
}
@media print{
  .route-card,.route-card .rc-sheet,.route-card th,.route-card td{
    -webkit-print-color-adjust:exact;print-color-adjust:exact;
  }
}
`;

export async function printRouteCard(card, printedBy) {
  const jc = card?.jc;
  const stages = card?.stages || [];
  if (!jc?.jc_no || !stages.length) {
    throw Object.assign(new Error("No process stages found for this job card."), { status: 404 });
  }

  const company = await getStickerCompanyInfo();
  const logoSrc = getPrintLogoDataUrl();
  let qrUrl = "";
  try {
    const payload = await resolveRouteCardQrPayload({ jc_no: jc.jc_no });
    if (payload) {
      qrUrl = await QRCode.toDataURL(payload, {
        width: 320,
        margin: 0,
        color: { dark: "#000000", light: "#ffffff" },
      });
    }
  } catch {
    qrUrl = "";
  }
  const now = new Date();
  const p = (n) => String(n).padStart(2, "0");
  const h = now.getHours();
  const printedAt = `${p(now.getDate())}/${p(now.getMonth() + 1)}/${now.getFullYear()} ${p(h % 12 || 12)}:${p(now.getMinutes())} ${h >= 12 ? "PM" : "AM"}`;
  const cell = (label, value, tdClass = "", trClass = "") =>
    `<tr${trClass ? ` class="${trClass}"` : ""}><th>${esc(label)}</th><td${tdClass ? ` class="${tdClass}"` : ""}>${esc(value || "—")}</td></tr>`;
  const pair = (a, av, b, bv, { blankB = false } = {}) => {
    const right = blankB ? esc(bv ?? "") : esc(bv || "—");
    return `<tr><th>${esc(a)}</th><td>${esc(av || "—")}</td><th colspan="2">${esc(b)}</th><td>${right}</td></tr>`;
  };
  const showQty = Boolean(jc.show_qty);

  const pages = [];
  for (let i = 0; i < stages.length; i += PER_CARD) {
    const rows = stages.slice(i, i + PER_CARD).map((s) => `<tr class="rc-stage">
        <td class="rc-name" colspan="2">${esc(s.process)}</td>
        <td class="rc-tick"><span class="rc-box">${s.checked ? "✓" : ""}</span></td>
        <td></td>
        <td class="rc-datehead">${esc(s.date || "")}</td>
      </tr>`).join("");
    pages.push(`<div id="html-content-holder" class="rm-sticker route-card" style="background:#fff;width:100%;height:100%;box-sizing:border-box;overflow:hidden;">
    <div class="rc-sheet">
      <div class="rc-co">
        <div class="rc-logo">${logoSrc ? `<img src="${logoSrc}" alt="" />` : ""}</div>
        <div class="rc-co-text">
          <div class="rc-co-name">${esc(company.name)}</div>
          <div class="rc-co-addr">${esc(company.address)}</div>
        </div>
      </div>
      <div class="rc-banner">ROOT CARD</div>
      <div class="rc-id">
        <div class="rc-top">
          <table class="rc-meta">
            <colgroup><col class="rc-c1"><col></colgroup>
            ${cell("Job Card No", jc.jc_no)}
            ${cell("Item Code", jc.item_code)}
            <tr>
              <th rowspan="2" class="rc-desc-h">Item Desc</th>
              <td rowspan="2" class="rc-desc">${esc(jc.item_name || "—")}</td>
            </tr>
            <tr class="rc-desc-pad"></tr>
            ${jc.mrn_uid ? cell("MRN UID", jc.mrn_uid, "rc-mrn", "rc-after-desc") : ""}
          </table>
          <div class="rc-qr">
            <div class="st-qr-wrap">${qrUrl ? `<img src="${qrUrl}" alt="${esc(jc.jc_no)}" />` : ""}</div>
            ${jc.qr_label ? `<div class="st-qr-uid">${esc(jc.qr_label)}</div>` : ""}
          </div>
        </div>
        <table class="rc-pair">
          <colgroup><col class="rc-c1"><col><col class="rc-c3"><col class="rc-c4"><col class="rc-c5"></colgroup>
          ${pair("Date", jc.date, "Qty", jc.qty, { blankB: !showQty })}
          ${pair("Run Machine", jc.run_machine, "Next Machine", jc.next_machine)}
          ${pair("Run Process", jc.run_process, "Next Process", jc.next_process)}
          <tr>
            <th colspan="2">Process</th>
            <th colspan="2" class="rc-datehead">Status</th>
            <td class="rc-datehead">DATE</td>
          </tr>
          ${rows}
        </table>
      </div>
    </div>
    <div class="st-row st-footer">
      <span class="st-meta-item st-meta-left-block">
        <span class="st-val st-ts">${esc(printedBy)}</span>
        <span class="st-label st-ts">||</span>
        <span class="st-val st-ts">${esc(printedAt)}</span>
      </span>
      <span class="st-meta-item st-meta-right-block">
        <span class="st-val st-ts">${esc(FORM_CODE)}</span>
        <span class="st-label st-ts">||</span>
        <span class="st-val st-ts">${esc(FORM_REV)}</span>
      </span>
    </div>
  </div>`);
  }

  const print_title = `ROOT CARD ${jc.jc_no}`;
  return {
    html: `<html><head><title>${esc(print_title)}</title><style>
@page{margin:0;size:${W}mm ${H}mm}
html,body{margin:0;padding:0;width:${W}mm;font-family:Arial,sans-serif;background:#fff;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.sticker-wrap{margin:0;padding:0;width:${W}mm}
.sticker-card{page-break-inside:avoid;break-inside:avoid;width:${W}mm;height:${H}mm;max-height:${H}mm;overflow:hidden;box-sizing:border-box}
.sticker-card:not(:last-child){page-break-after:always;break-after:page}
.sticker-card:last-child{page-break-after:avoid;break-after:avoid}
@media print{html,body{background:#fff}}
${CSS}</style></head><body><div class="sticker-wrap">${pages.map((c) => `<div class="sticker-card">${c}</div>`).join("")}</div></body></html>`,
    print_title,
    pages: pages.length,
  };
}
