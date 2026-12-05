/**
 * Calendar / Board occupancy — JC on manpower cells (FE only displays).
 *
 * Tables:
 *   • PAST duration / multi-JC same day → prod_plan_log (+ prod_plan)
 *     action · ts · plandoc · mpdocno (min = Extend/Activity Log only — not past paint)
 *     mpdocno → prod_plan_mp (operator + shift + ss/se clocks)
 *   • Calendar cells / operators → prod_plan_mp (+ prod_plan_mp_log for MP register)
 *   • FUTURE remain → FIFO on open queue (Planning / Running / Hold)
 *
 * Key exports: buildPlanRunSessions, hoursPaintedBySession, buildAttributedOccupancy,
 *              buildOccupiedMapFromRows, planRowsToFifoCards.
 */
import { SHIFT_HOURS } from "../../../jc/jobCard.config.js";
import { isShiftActiveOnDate } from "../../models/planManpower.model.js";
import { resolveBoardSchedule } from "../live-dates/planLiveDates.js";

/** Single source for next-JC leftover threshold (FE mirrors for add UX only). */
export const MIN_NEXT_JC_HOURS = 1;

function localYmdFromDate(d) {
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) return null;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function ymd(value) {
  if (!value) return null;
  if (value instanceof Date) return localYmdFromDate(value);
  const s = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}T/.test(s) || /^\d{4}-\d{2}-\d{2}\s+\d/.test(s)) {
    const d = new Date(s);
    if (!Number.isNaN(d.getTime())) return localYmdFromDate(d);
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : localYmdFromDate(d);
}

function todayYmd(optsToday) {
  return ymd(optsToday) || ymd(new Date());
}

function jcNeedHours(card) {
  const setup = Math.max(0, Number(card?.est_setup_seconds) || 0);
  const run = Math.max(0, Number(card?.est_run_seconds) || 0);
  if (setup + run > 0) return Math.round(((setup + run) / 3600) * 100) / 100;
  const hours = Number(card?.est_hours);
  if (hours > 0) return hours;
  const sh = Math.max(0, Math.floor(Number(card?.est_shifts) || 0));
  return sh > 0 ? sh * SHIFT_HOURS : 0;
}

function jcRemainHours(card) {
  const need = jcNeedHours(card);
  const logged = Math.max(0, Number(card?.logged_hours) || 0);
  return Math.max(0, Math.round((need - logged) * 100) / 100);
}

function cmpQueueSeq(a, b) {
  const qa = Number(a?.queue_seq);
  const qb = Number(b?.queue_seq);
  const aOk = Number.isFinite(qa);
  const bOk = Number.isFinite(qb);
  if (aOk && bOk && qa !== qb) return qa - qb;
  if (aOk && !bOk) return -1;
  if (!aOk && bOk) return 1;
  return (Number(a?.docno) || 0) - (Number(b?.docno) || 0);
}

function sortPlanFifo(cards = []) {
  return [...cards].sort((a, b) => {
    const aDone = String(a.status || "").toLowerCase() === "complete" ? 1 : 0;
    const bDone = String(b.status || "").toLowerCase() === "complete" ? 1 : 0;
    if (aDone !== bDone) return aDone - bDone;
    return cmpQueueSeq(a, b);
  });
}

function planFifoQueue(cards = [], machineId) {
  const key = String(machineId ?? "");
  return sortPlanFifo(
    (cards || []).filter((c) => String(c.machine_id ?? c.maccode ?? "") === key)
  );
}

/**
 * Earliest day this open line may paint JC hours on manpower cells.
 *
 * Past (forDay < today):
 *   Running/Hold + real Start (act/log) → that Start day
 *   No Start yet → today (past stays operators only / "No JC yet")
 * Today + future: act || log || sys || jobcarddt
 *
 * @param {{ today?: string, forDay?: string }} opts
 */
function cardPlanStartDate(card, opts = {}) {
  const act = ymd(card?.act_start);
  const logStart = ymd(card?.log_start);
  const sys = ymd(card?.sys_start);
  const jcDt = ymd(card?.jobcarddt);
  const st = String(card?.status || "").toLowerCase();
  const today = ymd(opts.today);
  const forDay = ymd(opts.forDay);

  if (today && forDay && forDay < today) {
    if ((st === "running" || st === "hold") && (act || logStart)) {
      /** Earliest real Start — not jobcarddt/sys (booked-but-not-started past stays blank JC). */
      const candidates = [logStart, act].filter(Boolean).sort();
      return candidates[0] || act || logStart;
    }
    /** Manpower planned before Start → no JC paint on past. */
    return today;
  }
  return act || logStart || sys || jcDt;
}

function canPlanOnDate(card, dateYmd, opts = {}) {
  const day = String(ymd(dateYmd) || dateYmd || "").slice(0, 10);
  if (!day) return true;
  const start = cardPlanStartDate(card, { ...opts, forDay: day });
  if (!start) return true;
  return day >= start;
}

function cellBookedHours(segs, shiftFullHrs = SHIFT_HOURS) {
  const list = Array.isArray(segs) ? segs.filter(Boolean) : segs ? [segs] : [];
  if (!list.length) return 0;
  const full = Number(shiftFullHrs) > 0 ? Number(shiftFullHrs) : SHIFT_HOURS;
  let sum = 0;
  let any = false;
  for (const s of list) {
    const h = Number(s?.hours ?? s?.h);
    if (h > 0) {
      any = true;
      sum += h;
    }
  }
  if (any) return Math.round(sum * 100) / 100;
  return full;
}

function mergeCellOperators(segs = []) {
  const list = Array.isArray(segs) ? segs.filter(Boolean) : [];
  if (!list.length) return null;
  const codes = [];
  const names = [];
  const seen = new Set();
  for (const s of list) {
    const cs = String(s.emp_code || s.e || "")
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);
    const ns = String(s.emp_name || s.n || "")
      .split(",")
      .map((x) => x.trim());
    if (cs.length) {
      cs.forEach((code, i) => {
        if (seen.has(code)) return;
        seen.add(code);
        codes.push(code);
        names.push(ns[i] || ns[0] || code);
      });
    } else {
      ns.forEach((name) => {
        if (!name || seen.has(name)) return;
        seen.add(name);
        codes.push("");
        names.push(name);
      });
    }
  }
  return {
    ...list[0],
    emp_code: codes.filter(Boolean).join(",") || String(list[0].emp_code || list[0].e || ""),
    emp_name: names.filter(Boolean).join(", ") || String(list[0].emp_name || list[0].n || ""),
    e: codes.filter(Boolean).join(",") || String(list[0].e || list[0].emp_code || ""),
    n: names.filter(Boolean).join(", ") || String(list[0].n || list[0].emp_name || ""),
  };
}

/**
 * Build occupied Map key=`mac:date:shift` from compact shift-op rows `{m,d,s,i,e,n}`.
 */
export function buildOccupiedMapFromRows(rows = []) {
  const next = new Map();
  for (const r of rows || []) {
    const mac = r.m ?? r.maccode;
    const d = String(r.d || r.plan_date || "").slice(0, 10);
    const shiftNo = Number(r.s ?? r.shift_no ?? r.shift);
    if (!d || mac == null || !Number.isFinite(shiftNo)) continue;
    const seg = {
      pjobcardno: String(r.j || r.pjobcardno || "").trim(),
      emp_name: r.n || r.emp_name || "",
      emp_code: r.e || r.emp_code || "",
      hours: r.h != null ? Number(r.h) : r.hours != null ? Number(r.hours) : null,
      fifoHours: r.fh != null ? Number(r.fh) : null,
      id: Number(r.i ?? r.id) || null,
      actTotalHrs: r.ath != null ? Number(r.ath) : null,
      ss: r.ss || null,
      se: r.se || null,
    };
    const key = `${mac}:${d}:${shiftNo}`;
    const cur = next.get(key);
    if (cur?.segments) cur.segments.push(seg);
    else {
      next.set(key, {
        pjobcardno: seg.pjobcardno,
        emp_name: seg.emp_name,
        emp_code: seg.emp_code,
        hours: seg.hours,
        segments: [seg],
      });
    }
  }
  return next;
}

/** Map plan table rows → FIFO card shape. */
export function planRowsToFifoCards(rows = []) {
  return (rows || []).map((r) => ({
    docno: Number(r.docno) || null,
    job_card_no: String(r.pjobcardno || r.job_card_no || "").trim(),
    machine_id: r.maccode != null ? Number(r.maccode) : r.machine_id != null ? Number(r.machine_id) : null,
    maccode: r.maccode != null ? Number(r.maccode) : null,
    status: String(r.status || "").toLowerCase(),
    queue_seq: r.queue_seq != null ? Number(r.queue_seq) : null,
    jobcarddt: ymd(r.jobcarddt),
    sys_start: ymd(r.sys_start),
    sys_end: ymd(r.sys_end),
    act_start: r.act_start || null,
    act_end: r.act_end || null,
    /** Earliest Start from prod_plan_log — FIFO start floor. */
    log_start: r.log_start || null,
    est_setup_seconds: r.est_setup_seconds,
    est_run_seconds: r.est_run_seconds,
    est_hours: r.est_hours,
    est_shifts: r.est_shifts,
    logged_hours: r.logged_hours,
  }));
}

/** Hours → 1 decimal. */
function q1h(h) {
  return Math.round(Math.max(0, Number(h) || 0) * 10) / 10;
}

function cellAtOrAfter(cell, date, shift) {
  if (!date) return true;
  if (cell.date > date) return true;
  if (cell.date < date) return false;
  return !(shift > 0) || Number(cell.shift) >= Number(shift);
}

function cellAtOrBefore(cell, date, shift) {
  if (!date) return true;
  if (cell.date < date) return true;
  if (cell.date > date) return false;
  return !(shift > 0) || Number(cell.shift) <= Number(shift);
}

function clockMs(ymdStr, clock) {
  const m = String(clock || "").trim().match(/(\d{1,2}):(\d{2})/);
  if (!m || !ymdStr) return null;
  const d = new Date(`${ymdStr}T${String(m[1]).padStart(2, "0")}:${m[2]}:00`);
  return Number.isNaN(d.getTime()) ? null : d.getTime();
}

/** {a,b} ms window; overnight if end ≤ start. */
function winFromClocks(ymdStr, start, end) {
  const a = clockMs(ymdStr, start);
  let b = clockMs(ymdStr, end);
  if (a == null || b == null) return null;
  if (b <= a) b += 24 * 3600 * 1000;
  return { a, b };
}

/** MP snapshot clocks (ss/se) from a cell or its segments. */
function snapClocks(src) {
  const row = Array.isArray(src) ? src.find((x) => x?.ss || x?.se) || {} : src || {};
  return { ss: row.ss || null, se: row.se || null };
}

/** Prefer MP snapshot hours; else fallback (live shift hours). */
function fullHrs(ss, se, fallback) {
  const w = winFromClocks("1970-01-01", ss, se);
  if (!w) return fallback;
  const h = (w.b - w.a) / 3600000;
  return h > 0 ? q1h(h) : fallback;
}

/** Prefer cell ss/se; else live shift master. */
function shiftWin(shiftList, ymdStr, shId, clocks = null) {
  const snap = winFromClocks(ymdStr, clocks?.ss, clocks?.se);
  if (snap) return snap;
  const meta = (shiftList || []).find((x) => Number(x.id) === Number(shId));
  if (!meta) return null;
  return winFromClocks(
    ymdStr,
    meta.start_time || meta.start || meta.from_time,
    meta.end_time || meta.end || meta.to_time
  );
}

/** Hours of [a0,a1] inside a shift cell — real elapsed (no 0.1h / 6 min floor). */
function sliceHrs(shiftList, range, day, shId, full, clocks = null) {
  if (!range) return 0;
  const win = shiftWin(shiftList, day, shId, clocks);
  if (win) {
    const lo = Math.max(win.a, range.a0);
    const hi = Math.min(win.b, range.a1);
    if (!(hi > lo)) return 0;
    return (hi - lo) / 3600000;
  }
  const s = ymd(new Date(range.a0));
  const e = ymd(new Date(Math.max(range.a0, range.a1 - 1)));
  return s && day >= s && day <= (e || s) ? q1h(Number(full) || 0) : 0;
}

/** Round hours so minutes keep 2 decimals (prod_plan_log.min). */
function hoursToMinPrecision(h) {
  return Math.round(Math.max(0, Number(h) || 0) * 6000) / 6000;
}

/**
 * Done / past paint: sum Start→Hold/Complete ∩ each manpower shift window.
 * Do NOT use wall-clock as a budget that fills full cells (that inflated past hrs).
 */
export function hoursPaintedBySession(session, cells = [], shiftList = []) {
  if (!session) return 0;
  const range = { a0: Number(session.a0), a1: Number(session.a1) };
  if (!(Number.isFinite(range.a0) && Number.isFinite(range.a1) && range.a1 > range.a0)) return 0;

  const shiftHrsOf = (n) => {
    const s = (shiftList || []).find((x) => Number(x.id) === Number(n));
    return Number(s?.hours) > 0 ? Number(s.hours) : SHIFT_HOURS;
  };

  const list = [...(cells || [])]
    .map((c) => {
      const date = String(c.date || c.d || "").slice(0, 10);
      const shift = Number(c.shift ?? c.s ?? c.shift_no);
      if (!date || !(shift > 0)) return null;
      const { ss, se } = snapClocks(c);
      const full =
        Number(c.full ?? c.capacity) > 0
          ? Number(c.full ?? c.capacity)
          : fullHrs(ss, se, shiftHrsOf(shift));
      return { date, shift, full, ss, se };
    })
    .filter(Boolean)
    .sort((a, b) => String(a.date).localeCompare(String(b.date)) || a.shift - b.shift);
  if (!list.length) return 0;

  const startDate = session.startDate || ymd(new Date(range.a0));
  const endDate = session.endDate || ymd(new Date(range.a1));
  const startShift = session.startShift > 0 ? Number(session.startShift) : null;
  const endShift = session.endShift > 0 ? Number(session.endShift) : null;

  let painted = 0;
  for (const cell of list) {
    if (!cellAtOrAfter(cell, startDate, startShift)) continue;
    if (!cellAtOrBefore(cell, endDate, endShift)) break;
    const take = sliceHrs(shiftList, range, cell.date, cell.shift, cell.full, cell);
    if (take > 0) painted += take;
  }
  return hoursToMinPrecision(painted);
}

/**
 * prod_plan_log Start → Hold/Complete sessions from timestamps only.
 * Open Start (no Hold/Complete yet) runs to `now`. Hold→next Start gap is never a session.
 * Stored log.min is ignored here (Extend / Activity Log only).
 */
export function buildPlanRunSessions(events = [], now = new Date()) {
  const nowDt = now instanceof Date ? now : new Date(now);
  const nowMs = Number.isNaN(nowDt.getTime()) ? Date.now() : nowDt.getTime();

  const byPlan = new Map();
  for (const e of events || []) {
    const plandoc = Number(e?.plandoc);
    const at = e?.at ? new Date(e.at).getTime() : NaN;
    const jc = String(e?.pjobcardno || "").trim();
    const mac = Number(e?.maccode);
    const action = String(e?.action || "").toLowerCase();
    /** Null / invalid ts → skip (no crash). */
    if (!(plandoc > 0) || !Number.isFinite(at) || !jc || !(mac > 0)) continue;
    if (action !== "start" && action !== "hold" && action !== "complete") continue;
    const mpDate = e?.mp_date ? String(e.mp_date).slice(0, 10) : null;
    const mpShift = Number(e?.mp_shift) > 0 ? Number(e.mp_shift) : null;
    if (!byPlan.has(plandoc)) byPlan.set(plandoc, []);
    byPlan.get(plandoc).push({ action, at, jc, mac, plandoc, mpDate, mpShift });
  }

  const sessions = [];
  const close = (open, endAt, endEv = null) => {
    const endMs = Number(endAt);
    /** Invalid end → zero-length (filtered by a1 > a0 callers). */
    const a1 = Number.isFinite(endMs) ? Math.max(open.a0, endMs) : open.a0;
    const durationMin = Math.round(((a1 - open.a0) / 60000) * 100) / 100;
    sessions.push({
      mac: open.mac,
      jc: open.jc,
      plandoc: open.plandoc,
      a0: open.a0,
      a1,
      durationMin,
      startDate: ymd(new Date(open.a0)),
      startShift: null,
      endDate: ymd(new Date(a1)),
      endShift: null,
      /** Anchors (debug / optional) — paint uses a0/a1 ∩ shift clocks. */
      startMpDate: open.mpDate || null,
      startMpShift: open.mpShift ?? null,
      endMpDate: endEv?.mpDate || null,
      endMpShift: endEv?.mpShift ?? null,
    });
  };

  for (const evs of byPlan.values()) {
    evs.sort((a, b) => a.at - b.at || a.plandoc - b.plandoc);
    let open = null;
    for (const e of evs) {
      if (e.action === "start") {
        if (open) close(open, e.at, null);
        open = {
          mac: e.mac,
          jc: e.jc,
          plandoc: e.plandoc,
          a0: e.at,
          mpDate: e.mpDate,
          mpShift: e.mpShift,
        };
      } else if (open) {
        close(open, e.at, e);
        open = null;
      }
    }
    if (open) close(open, nowMs, { mpDate: ymd(nowDt), mpShift: null });
  }
  return sessions;
}

/**
 * Paint JC on occupied cells.
 * opts.sessions = plan_log run sessions (past/today); FIFO fills today leftover + future.
 */
export function attributeFifoJcToOccupied(occupiedMap, cards = [], shiftList = [], opts = {}) {
  if (!occupiedMap?.size) return occupiedMap || new Map();
  const MIN_NEXT_H = Number(MIN_NEXT_JC_HOURS) >= 0 ? Number(MIN_NEXT_JC_HOURS) : 1;
  const shiftHrsOf = (n) => {
    const s = (shiftList || []).find((x) => Number(x.id) === Number(n));
    return Number(s?.hours) > 0 ? Number(s.hours) : SHIFT_HOURS;
  };
  const cellAllowsNext = (date, shiftNo) => {
    const s = (shiftList || []).find((x) => Number(x.id) === Number(shiftNo));
    if (!s?.setting_allow) return false;
    return isShiftActiveOnDate(s, date);
  };

  const out = new Map();
  occupiedMap.forEach((v, key) => {
    const segs = Array.isArray(v?.segments) && v.segments.length ? v.segments : [v];
    out.set(key, {
      ...v,
      pjobcardno: "",
      segments: segs.map((s) => ({ ...s, pjobcardno: "", fifoHours: null, hours: null })),
    });
  });

  const macs = new Set();
  out.forEach((_, key) => {
    const mac = String(key).split(":")[0];
    if (mac) macs.add(mac);
  });

  const todayYmdOpen = todayYmd(opts.today);
  const sessions = Array.isArray(opts.sessions) ? opts.sessions : [];
  /** `${mac}:${jc}` hours already painted from plan_log (FIFO remain subtracts this). */
  const sessionPainted = new Map();

  /** Past + today ← plan_log sessions on MP cells; future ← FIFO below. */
  if (todayYmdOpen && sessions.length) {
    for (const mac of macs) {
      const logCells = [];
      out.forEach((v, key) => {
        if (!String(key).startsWith(`${mac}:`)) return;
        const parts = String(key).split(":");
        const date = parts[1];
        const shift = Number(parts[2]);
        if (!date || date > todayYmdOpen) return;
        const segs = Array.isArray(v.segments) && v.segments.length ? v.segments : [];
        const { ss, se } = snapClocks(segs);
        const full = fullHrs(ss, se, shiftHrsOf(shift));
        const hasExplicit = segs.some((s) => Number(s?.hours) > 0);
        const capacity = q1h(
          hasExplicit
            ? segs.reduce((a, s) => a + (Number(s?.hours) > 0 ? Number(s.hours) : 0), 0)
            : full
        );
        logCells.push({ key, date, shift, full, capacity, left: capacity, parent: v, segs, paints: [], ss, se });
      });
      logCells.sort((a, b) => String(a.date).localeCompare(String(b.date)) || a.shift - b.shift);
      if (!logCells.length) continue;

      /** Paint from Start/Hold ts ∩ shift clocks — ignore stored wall-clock min. */
      const macSessions = sessions
        .filter((s) => String(s.mac) === String(mac) && Number(s.a1) > Number(s.a0))
        .map((s) => ({
          jc: String(s.jc || "").trim(),
          a0: Number(s.a0),
          a1: Number(s.a1),
          startDate: s.startDate || ymd(new Date(s.a0)),
          startShift: s.startShift > 0 ? Number(s.startShift) : null,
          endDate: s.endDate || ymd(new Date(s.a1)),
          endShift: s.endShift > 0 ? Number(s.endShift) : null,
          painted: 0,
        }))
        .filter((s) => s.jc)
        .sort((a, b) => a.a0 - b.a0);
      if (!macSessions.length) continue;

      for (const job of macSessions) {
        for (const cell of logCells) {
          if (!(cell.left > 0.05)) continue;
          if (!cellAtOrAfter(cell, job.startDate, job.startShift)) continue;
          if (!cellAtOrBefore(cell, job.endDate, job.endShift)) break;

          const partial = sliceHrs(shiftList, { a0: job.a0, a1: job.a1 }, cell.date, cell.shift, cell.full, cell);
          const take = q1h(Math.min(cell.left, partial > 0 ? partial : 0));
          if (!(take > 0.05)) continue;

          cell.paints.push({ jc: job.jc, hours: take });
          cell.left = q1h(Math.max(0, cell.left - take));
          job.painted = q1h(job.painted + take);
          const sk = `${mac}:${job.jc}`;
          sessionPainted.set(sk, q1h((sessionPainted.get(sk) || 0) + take));
        }
      }

      const totalByJc = new Map();
      for (const job of macSessions) {
        if (job.painted > 0) totalByJc.set(job.jc, job.painted);
      }
      for (const cell of logCells) {
        if (!cell.paints.length) continue;
        const baseSeg = mergeCellOperators(cell.segs) || cell.segs[0] || {};
        const outSegs = cell.paints.map((p) => ({
          ...baseSeg,
          pjobcardno: p.jc,
          fifoHours: p.hours,
          hours: p.hours,
          actTotalHrs: totalByJc.get(p.jc) || null,
        }));
        if (cell.left > 0.05) {
          outSegs.push({ ...baseSeg, pjobcardno: "", fifoHours: null, hours: cell.left });
        }
        cell.parent.segments = outSegs;
        cell.parent.pjobcardno = cell.paints[0].jc;
        out.set(cell.key, cell.parent);
      }
    }
  }

  /** Today leftover + future — FIFO. */
  for (const mac of macs) {
    const cells = [];
    out.forEach((v, key) => {
      if (!String(key).startsWith(`${mac}:`)) return;
      const parts = String(key).split(":");
      const date = parts[1];
      const shift = Number(parts[2]);
      /** Past = log sessions only — do not FIFO-fill history. */
      if (todayYmdOpen && date && date < todayYmdOpen) return;
      const segs = v.segments || [];
      const { ss, se } = snapClocks(segs);
      const full = fullHrs(ss, se, shiftHrsOf(shift));
      const booked = cellBookedHours(segs, full);
      const usedByLog = q1h(
        segs.reduce((a, s) => a + (String(s?.pjobcardno || "").trim() && Number(s?.hours) > 0 ? Number(s.hours) : 0), 0)
      );
      const hrs = Math.max(0, q1h(booked - usedByLog));
      cells.push({ date, shift, hrs, parent: v, segs, full, usedByLog });
    });
    cells.sort((a, b) => String(a.date).localeCompare(String(b.date)) || a.shift - b.shift);

    const queue = planFifoQueue(cards, mac);
    let qi = 0;
    let remain = 0;
    let lastPaintDate = null;
    let requireAllowToStart = false;
    let startedCurrent = false;
    const arm = () => {
      while (qi < queue.length) {
        const c = queue[qi];
        const done = String(c?.status || "").toLowerCase() === "complete";
        const jc = String(c?.job_card_no || "").trim();
        const sk = `${mac}:${jc}`;
        const need = Math.max(0, q1h(jcRemainHours(c) - (sessionPainted.get(sk) || 0)));
        if (done || !(need > 0)) {
          qi += 1;
          continue;
        }
        remain = need;
        startedCurrent = false;
        break;
      }
    };
    arm();

    for (const cell of cells) {
      if (!(cell.hrs > 0.05)) continue;

      const hasExplicit = cell.segs.some((s) => Number(s?.hours) > 0);
      /** Keep log-painted segs; only burn leftover capacity. */
      const kept = (cell.segs || []).filter((s) => String(s?.pjobcardno || "").trim());
      const slices = hasExplicit
        ? cell.segs
            .filter((seg) => !String(seg?.pjobcardno || "").trim())
            .map((seg) => {
              const h = Number(seg.hours) > 0 ? Number(seg.hours) : 0;
              return { seg, left: Math.round(h * 100) / 100 };
            })
            .filter((x) => x.left > 0.05)
        : cell.usedByLog > 0
          ? [
              {
                seg: mergeCellOperators(cell.segs) || cell.segs[0],
                left: cell.hrs,
              },
            ]
          : [{ seg: mergeCellOperators(cell.segs) || cell.segs[0], left: cell.full }];

      const outSegs = [...kept];
      let firstJc = String(kept[0]?.pjobcardno || "").trim();
      let cellLeft = cell.hrs;

      while (cellLeft > 0.05) {
        while (qi < queue.length && !(remain > 0.05)) {
          qi += 1;
          arm();
        }
        const card = queue[qi] || null;
        if (!card || !(remain > 0.05)) break;

        if (!canPlanOnDate(card, cell.date, { today: todayYmdOpen })) {
          const cont = lastPaintDate && String(cell.date) >= String(lastPaintDate);
          if (!cont) break;
        }

        const jc = String(card.job_card_no || "").trim();
        if (firstJc && jc !== firstJc) {
          if (!cellAllowsNext(cell.date, cell.shift)) break;
          if (cellLeft < MIN_NEXT_H) break;
        } else if (!startedCurrent && requireAllowToStart) {
          if (!cellAllowsNext(cell.date, cell.shift)) break;
        }
        if (!firstJc) firstJc = jc;

        let needAssign = Math.round(Math.min(cellLeft, remain) * 100) / 100;
        if (!(needAssign > 0.05)) break;

        for (const sl of slices) {
          if (!(needAssign > 0.05) || !(sl.left > 0.05) || !(cellLeft > 0.05)) continue;
          const use = Math.round(Math.min(sl.left, needAssign, cellLeft) * 100) / 100;
          if (!(use > 0.05)) continue;
          outSegs.push({
            ...sl.seg,
            pjobcardno: jc,
            fifoHours: use,
            hours: use,
          });
          sl.left = Math.max(0, Math.round((sl.left - use) * 100) / 100);
          needAssign = Math.max(0, Math.round((needAssign - use) * 100) / 100);
          cellLeft = Math.max(0, Math.round((cellLeft - use) * 100) / 100);
          remain = Math.max(0, Math.round((remain - use) * 100) / 100);
          startedCurrent = true;
          lastPaintDate = cell.date;
          if (!(remain > 0.05)) requireAllowToStart = true;
        }
      }

      for (const sl of slices) {
        if (!(sl.left > 0.05)) continue;
        outSegs.push({
          ...sl.seg,
          pjobcardno: "",
          fifoHours: null,
          hours: sl.left,
        });
      }

      cell.parent.segments = outSegs.length ? outSegs : cell.segs;
      cell.parent.pjobcardno = firstJc;
      cell.segs = cell.parent.segments;
    }
  }

  return out;
}

/** Flatten attributed map → compact API rows (+ j/h/fh/ath). */
export function occupiedMapToApiRows(occupiedMap) {
  const rows = [];
  if (!occupiedMap?.forEach) return rows;
  occupiedMap.forEach((v, key) => {
    const parts = String(key).split(":");
    const mac = Number(parts[0]);
    const d = parts[1];
    const s = Number(parts[2]);
    const segs = Array.isArray(v?.segments) && v.segments.length ? v.segments : v ? [v] : [];
    for (const seg of segs) {
      const out = {
        m: mac,
        d,
        s,
        i: Number(seg.id) || undefined,
        e: String(seg.emp_code || seg.e || "").trim(),
      };
      const name = String(seg.emp_name || seg.n || "").trim();
      if (name) out.n = name;
      const jc = String(seg.pjobcardno || "").trim();
      if (jc) out.j = jc;
      if (Number(seg.hours) > 0) out.h = Number(seg.hours);
      if (Number(seg.fifoHours) > 0) out.fh = Number(seg.fifoHours);
      if (Number(seg.actTotalHrs) > 0) out.ath = Number(seg.actTotalHrs);
      if (seg.ss) out.ss = seg.ss;
      if (seg.se) out.se = seg.se;
      rows.push(out);
    }
  });
  rows.sort((a, b) => String(a.d).localeCompare(String(b.d)) || a.s - b.s || (a.i || 0) - (b.i || 0));
  return rows;
}

/** mp window per machine+JC from attributed occupancy. */
export function manpowerPlanRangeByJc(occupiedMap) {
  const map = {};
  if (!occupiedMap?.forEach) return map;
  occupiedMap.forEach((v, key) => {
    const parts = String(key).split(":");
    const macNum = Number(parts[0]);
    const mac = Number.isFinite(macNum) && macNum > 0 ? String(macNum) : parts[0] || "";
    const d = parts[1] || "";
    if (!mac || !d) return;
    const segs = Array.isArray(v?.segments) && v.segments.length ? v.segments : v ? [v] : [];
    const { ss, se } = snapClocks(segs);
    const cellFull = fullHrs(ss, se, SHIFT_HOURS);
    for (const seg of segs) {
      const jc = String(seg?.pjobcardno || "").trim();
      if (!jc) continue;
      let h = Number(seg?.fifoHours ?? seg?.hours);
      if (!(Number.isFinite(h) && h > 0)) h = cellFull > 0 ? cellFull : SHIFT_HOURS;
      const addH = Number.isFinite(h) && h > 0 ? h : 0;
      if (!(addH > 0)) continue;
      const k = `${mac}:${jc}`;
      const cur = map[k];
      if (!cur) {
        map[k] = { start: d, end: d, hours: addH, by_day: { [d]: addH } };
      } else {
        if (d < cur.start) cur.start = d;
        if (d > cur.end) cur.end = d;
        cur.hours = Math.round(((Number(cur.hours) || 0) + addH) * 10) / 10;
        if (!cur.by_day) cur.by_day = {};
        cur.by_day[d] = Math.round(((Number(cur.by_day[d]) || 0) + addH) * 10) / 10;
      }
    }
  });
  return map;
}

/**
 * Board Pl / System End per mac:jc — resolveBoardSchedule with MP by_day capacity.
 * sys_end = walk MP day hours (8+8=16) then dayAvg leftover; est_dt = sys_end.
 */
export function boardScheduleByJc(planRows = [], mpByJc = {}, opts = {}) {
  const out = {};
  const mp = mpByJc && typeof mpByJc === "object" ? mpByJc : {};
  const today = opts.today || null;
  for (const r of planRows || []) {
    const mac = Number(r.maccode ?? r.machine_id);
    const jc = String(r.pjobcardno || r.job_card_no || "").trim();
    if (!(Number.isFinite(mac) && mac > 0) || !jc) continue;
    const key = `${mac}:${jc}`;
    const mpRange = mp[key] || mp[`${String(mac)}:${jc}`] || null;
    const sched = resolveBoardSchedule(r, mpRange, today ? { today } : undefined);
    const sysEnd = sched.sys_end || sched.est_dt || null;
    out[key] = {
      pl_dt: sched.pl_dt,
      sys_end: sysEnd,
      est_dt: sysEnd,
      pl_kind: sched.pl_kind,
      start: sched.mp_start || null,
      end: sched.mp_end || null,
      /** Planned MP hours still ahead (for left / debug). */
      mp_hours: mpRange?.hours != null ? Number(mpRange.hours) : null,
    };
  }
  return out;
}

/** YYYY-MM-DD → previous calendar day (local noon). */
export function dayBeforeYmd(ymdStr) {
  const s = String(ymdStr || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(`${s}T12:00:00`);
  d.setDate(d.getDate() - 1);
  return ymd(d);
}

/** YYYY-MM-DD → next calendar day (local noon). */
export function dayAfterYmd(ymdStr) {
  const s = String(ymdStr || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(`${s}T12:00:00`);
  d.setDate(d.getDate() + 1);
  return ymd(d);
}

/**
 * Full pipeline: raw shift-op rows + plan rows + shifts → attributed payload.
 * Pass prefix+visible rows in shiftOpRows so remain burns correctly;
 * visibleFrom/visibleTo trim `data` (mp_by_jc still uses full paint).
 */
export function buildAttributedOccupancy({shiftOpRows = [], planRows = [], shifts = [], today = null, now = null, sessions = null, sessionEvents = null, visibleFrom = null, visibleTo = null} = {}) {
  const rawMap = buildOccupiedMapFromRows(shiftOpRows);
  const cards = planRowsToFifoCards(planRows);
  const at = now || today || new Date();
  const runSessions = Array.isArray(sessions) ? sessions : buildPlanRunSessions(sessionEvents || [], at);
  const attributed = attributeFifoJcToOccupied(rawMap, cards, shifts, {
    today: todayYmd(today),
    sessions: runSessions,
    now: at,
  });
  const from = visibleFrom ? String(visibleFrom).slice(0, 10) : null;
  const to = visibleTo ? String(visibleTo).slice(0, 10) : null;
  let data = occupiedMapToApiRows(attributed);
  if (from || to) {
    data = data.filter((r) => {
      const d = String(r.d || "").slice(0, 10);
      if (from && d < from) return false;
      if (to && d > to) return false;
      return true;
    });
  }
  const mp_by_jc = manpowerPlanRangeByJc(attributed);
  const todayOpt = todayYmd(today) || null;
  return {
    data,
    mp_by_jc,
    /** Board Pl/Est with manpower — Est End from remaining hrs after consume/MP. */
    sched_by_jc: boardScheduleByJc(planRows, mp_by_jc, { today: todayOpt }),
    attributed: true,
  };
}
