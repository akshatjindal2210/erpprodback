/**
 * ═══════════════════════════════════════════════════════════
 *  HRMS ATTENDANCE — ALL FORMULAS (change HERE only)
 *  List / View / Approve / Save / Add live: computeAttendanceDerived()
 *  Frontend only displays those numbers (POST /attendance/calc while typing)
 *  Docs: frontend/readme/module-flow/formula.md Section 5
 * ═══════════════════════════════════════════════════════════
 *
 * CUTOFFS (IST)
 *   Night start = 17:00   (NIGHT_SHIFT_FROM)
 *   Day start   = Settings → Application Configuration → Day start (day_start)
 *                 forced night Out when missing; same-day punch before it = previous night
 *   Lunch       = punch ≥ 4 hours → deduct 30 min
 *   OT buffer   = Settings → HRMS → hrms_overtime_buffer_minutes
 *                 (default 30, range 10–120) — Full day only
 *
 * SHIFT / PUNCH
 *   First punch ≥ 17:00 → Shift B (Night)
 *     In  = that punch
 *     Out = next-day first punch before next night start (NIGHT_SHIFT_FROM)
 *           else force Out = next day Day start (HR can Edit)
 *     That Out punch is NOT reused as next day's In
 *   First punch < 17:00 → Shift A (Day)
 *     In / Out = same calendar day (first / last punch)
 *     Manual / edit: Out may go to next day (24h+ work) — max next day NIGHT_SHIFT_FROM
 *   Same-day punch before Day start → ignore (belongs to previous night)
 *
 * HOURS
 *   total_minutes  = In → Out
 *   lunch          = true if total ≥ 240 (−30 when true)
 *   worked_minutes = total − lunch
 *   default        = default_in → default_out (FD); HD = half of that + 30 lunch
 *   normal         = min(worked, default − lunch)
 *
 * OT (ot_minutes)
 *   extra after default_out (late)
 *     > buffer  → OT = full extra, Adjust = 0
 *     1..buffer → OT = 0, Adjust = those leftover minutes (e.g. 25 min extra, no OT)
 *     ≤ 0       → OT = 0, Adjust = 0
 *   Half (HD) = excess over Normal only (no buffer, Adjust = 0)
 *   + OT → OT Approval pending (ot_approved: 0 pending | 1 approved | 2 rejected)
 *   After approve/reject → only super_admin may change decision
 *
 * DEFAULTS (TIMESTAMPTZ)
 *   default_in / default_out from emp master times + attendance_date
 *   Shift B: default_out always next calendar day (night crosses midnight)
 *   Shift A: next day only when Out clock < In clock
 *   Normal uses clock span (HH:MM), not timestamp distance — so day-pattern
 *   master times on Shift B still cap Normal at e.g. 8.5h, not ~32h
 *
 * ── EXAMPLE (FD, buffer 30) ──
 *
 *   A) Default 08:30–18:30 = 600 min.  In 08:36  Out 18:31
 *      Total   = 18:31 − 08:36           = 595 min  (9 hr 55 min)
 *      Lunch   = 595 ≥ 240               =  30 min
 *      Worked  = 595 − 30                = 565 min  (9 hr 25 min)
 *      Normal  = min(565, 600 − 30)      = 565 min
 *      Late    = 18:31 − 18:30           =   1 min
 *      OT      = 1 ≤ 30                  =   0 min
 *      Adjust  =                         =   1 min
 *
 *   B) Default 09:00–18:30 = 570 min.  In 08:37  Out 18:57
 *      Total   = 18:57 − 08:37           = 620 min  (10 hr 20 min)
 *      Lunch   =  30 min
 *      Worked  = 590 min
 *      Normal  = min(590, 570 − 30)      = 540 min  (9 hr 0 min)
 *      Late    = 18:57 − 18:30           =  27 min
 *      OT      = 27 ≤ 30                 =   0 min   (not 27 − 30 = −3)
 *      Adjust  =                         =  27 min  (extra, no OT)
 *
 *   C) Same default as B.  Out 19:01
 *      Late    =  31 min  > 30
 *      OT      =  31 min  (full extra, not 31 − 30 = 1)
 *      Adjust  =   0 min
 *
 *   D) HD, default 600, worked 400
 *      Expected = (600 − 30) / 2 + 30    = 315 min
 *      Normal   = 315 − 30               = 285 min
 *      OT       = max(0, 400 − 285)      = 115 min  (no buffer)
 *
 * KEY FUNCTIONS
 *   buildLogDailyPunchSql      punch → In / Out / Shift
 *   applyNightDefaultOut       missing night Out → next day Day start
 *   buildDefaultInOutTimestamps
 *   computeAttendanceDerived   total + lunch + worked + default + normal + OT
 *   computeOtMinutes           OT only (buffer / half-day)
 *   buildAttendanceParams      pack for DB save
 * ═══════════════════════════════════════════════════════════
 */

export const HRMS_ATTENDANCE_TZ = "Asia/Kolkata";
export const NIGHT_SHIFT_FROM = "17:00";
export const LUNCH_MINUTES = 30;
export const LUNCH_THRESHOLD_MINUTES = 4 * 60;
/** Day shift: last punch within this many minutes of first = double tap, not Out. */
export const MIN_OUT_GAP_MINUTES = 5;
export const ATT_COL_IN = '"in"';
export const ATT_COL_OUT = '"out"';

export const LOG_DATE_SQL = `(event_timestamp AT TIME ZONE '${HRMS_ATTENDANCE_TZ}')::date`;

const LOG_VALID = `
  employee_code IS NOT NULL AND TRIM(employee_code) <> ''
  AND event_timestamp IS NOT NULL AND deleted_at IS NULL
  AND COALESCE(status, '') NOT ILIKE '%failed%' AND COALESCE(status, '') NOT ILIKE '%mismatch%'
  AND COALESCE(event_name, '') NOT ILIKE '%failed%' AND COALESCE(event_name, '') NOT ILIKE '%mismatch%'
`;

export function rowInTime(row) { return row?.in ?? null; }
export function rowOutTime(row) { return row?.out ?? null; }

export function istTs(column) {
  return `(to_char(${column} AT TIME ZONE '${HRMS_ATTENDANCE_TZ}', 'YYYY-MM-DD"T"HH24:MI:SS') || '+05:30')`;
}

export function ymd(value) {
  const s = String(value ?? "").trim().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : "";
}

export function istNowDate() {
  return new Date(Date.now() + 330 * 60 * 1000).toISOString().slice(0, 10);
}

export function isFutureAttendanceDate(value) {
  const d = ymd(value);
  return Boolean(d && d > istNowDate());
}

export function addDaysYmd(dateStr, days) {
  const base = ymd(dateStr);
  if (!base) return dateStr;
  const d = new Date(`${base}T12:00:00+05:30`);
  if (Number.isNaN(d.getTime())) return base;
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function normalizeShift(value) {
  const s = String(value ?? "").trim().toUpperCase();
  if (s === "B" || s === "NIGHT" || s === "N") return "B";
  if (s === "A" || s === "DAY" || s === "D") return "A";
  return "";
}

export function shiftDisplay(value) {
  const s = normalizeShift(value);
  return s === "B" || s === "A" ? s : "";
}

export function parseEmpDcode(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : null;
}

export function isApprovedStatus(value) {
  return String(value ?? "").trim().toLowerCase() === "approved";
}

/** OT decision: 0 pending | 1 approved | 2 rejected */
export function normalizeOtApprovedFlag(value) {
  const n = Number(value);
  if (n === 1 || value === true || value === "1") return 1;
  if (n === 2 || value === "2") return 2;
  return 0;
}

export function otDecisionLabel(value) {
  const n = normalizeOtApprovedFlag(value);
  if (n === 1) return "Approved";
  if (n === 2) return "Rejected";
  return "Pending";
}

export const DAY_TYPE_MASTER = {
  FD: { name: "Full", value: 1 },
  HD: { name: "Half", value: 0.5 },
};

export function normalizeDayType(value) {
  const s = String(value ?? "").trim().toUpperCase();
  if (s === "HD" || s === "HALF") return "HD";
  if (s === "FD" || s === "FULL" || !s) return "FD";
  return DAY_TYPE_MASTER[s] ? s : "FD";
}

export function dayTypeDisplay(value) {
  // return DAY_TYPE_MASTER[normalizeDayType(value)]?.name || normalizeDayType(value); // comment as it is show table current so comment this line
  return normalizeDayType(value);
}

export function dayTypeValue(value) {
  return Number(DAY_TYPE_MASTER[normalizeDayType(value)]?.value ?? 1);
}

export function normalizeEntryType(value) {
  const s = String(value ?? "").trim().toLowerCase();
  if (s === "manual") return "manual";
  if (s === "automatic_edit") return "automatic_edit";
  return "automatic";
}

export function entryTypeDisplay(value) {
  const s = normalizeEntryType(value);
  if (s === "automatic_edit") return "Automatic Edit";
  if (s === "manual") return "Manual";
  return "Automatic";
}

export function resolveEntryTypeOnUpdate(previous, changed) {
  const prev = normalizeEntryType(previous?.entry_type);
  if (prev === "manual") return "manual";
  if (changed) return "automatic_edit";
  return prev === "automatic_edit" ? "automatic_edit" : "automatic";
}

export function timeKey(value) {
  if (value == null || String(value).trim() === "") return "";
  const s = String(value).trim();
  const iso = s.match(/T(\d{2}):(\d{2})/i);
  if (iso) return `${iso[1]}:${iso[2]}`;
  const plain = s.match(/^(\d{1,2}):(\d{2})/);
  if (plain) return `${String(plain[1]).padStart(2, "0")}:${plain[2]}`;
  return s;
}

export function toIstTimestamp(date, time) {
  if (time == null || String(time).trim() === "") return null;
  const raw = String(time).trim();
  if (/^\d{4}-\d{2}-\d{2}T/.test(raw)) {
    if (/[zZ]$|[+\-]\d{2}:\d{2}$/.test(raw)) return raw;
    return /\d{2}:\d{2}:\d{2}$/.test(raw) ? `${raw}+05:30` : `${raw}:00+05:30`;
  }
  const hm = raw.match(/^(\d{1,2}):(\d{2})/);
  if (!hm || !date) return null;
  return `${date}T${String(hm[1]).padStart(2, "0")}:${hm[2]}:00+05:30`;
}

function hhmm(value) {
  const s = String(value ?? "").trim();
  if (!s) return "";
  const iso = s.match(/(?:T|\s)(\d{2}):(\d{2})/);
  if (iso) return `${iso[1]}:${iso[2]}`;
  const plain = s.match(/^(\d{1,2}):(\d{2})/);
  if (plain) return `${String(plain[1]).padStart(2, "0")}:${plain[2]}`;
  return "";
}

function minutesBetweenTs(a, b) {
  const start = Date.parse(a);
  const end = Date.parse(b);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return Math.round((end - start) / 60000);
}

function asIstTimestamp(value) {
  let s = String(value ?? "").trim();
  if (!s || !/^\d{4}-\d{2}-\d{2}T/.test(s)) return null;
  if (!/[zZ]$|[+\-]\d{2}:\d{2}$/.test(s)) {
    s = /\d{2}:\d{2}:\d{2}/.test(s) ? `${s}+05:30` : `${s}:00+05:30`;
  }
  return s;
}

function dateTimeKey(value) {
  if (value == null || String(value).trim() === "") return "";
  const s = String(value).trim();
  const iso = s.match(/^(\d{4}-\d{2}-\d{2}).*?(\d{2}):(\d{2})/);
  if (iso) return `${iso[1]}T${iso[2]}:${iso[3]}`;
  const hm = timeKey(s);
  return hm ? `T${hm}` : "";
}

/** Device log → In/Out/Shift ($1 = attendance_date, dayStart = company HH:mm) */
export function buildLogDailyPunchSql(logTable, dayStart) {
  if (!/^\d{2}:\d{2}$/.test(String(dayStart))) throw new Error("Invalid day start.");
  const tzTime = `(event_timestamp AT TIME ZONE '${HRMS_ATTENDANCE_TZ}')::time`;
  return `
  WITH next_day_out AS (
    SELECT employee_code, MIN(event_timestamp) AS first_out
    FROM ${logTable}
    WHERE ${LOG_VALID}
      AND ${LOG_DATE_SQL} = ($1::date + 1)
      AND ${tzTime} < TIME '${NIGHT_SHIFT_FROM}'
    GROUP BY employee_code
  ),
  day_eligible AS (
    SELECT employee_code, name, event_timestamp, ${tzTime} AS punch_time
    FROM ${logTable}
    WHERE ${LOG_VALID}
      AND ${LOG_DATE_SQL} = $1::date
      AND ${tzTime} >= TIME '${dayStart}'
      /* if yesterday was night, drop today's first punch before FROM (that punch is yesterday's Out) */
      AND (employee_code, event_timestamp) NOT IN (
        SELECT employee_code, MIN(event_timestamp)
        FROM ${logTable}
        WHERE ${LOG_VALID}
          AND ${LOG_DATE_SQL} = $1::date
          AND ${tzTime} >= TIME '${dayStart}'
          AND ${tzTime} < TIME '${NIGHT_SHIFT_FROM}'
          AND employee_code IN (
            SELECT employee_code FROM ${logTable}
            WHERE ${LOG_VALID}
              AND ${LOG_DATE_SQL} = ($1::date - 1)
              AND ${tzTime} >= TIME '${dayStart}'
            GROUP BY employee_code
            HAVING MIN(${tzTime}) >= TIME '${NIGHT_SHIFT_FROM}'
          )
        GROUP BY employee_code
      )
  ),
  agg AS (
    SELECT employee_code,
      MAX(name) FILTER (WHERE NULLIF(TRIM(name), '') IS NOT NULL) AS name,
      MIN(event_timestamp) AS first_punch,
      MAX(event_timestamp) AS last_punch,
      COUNT(*)::int AS punch_n,
      MIN(punch_time) AS first_time
    FROM day_eligible
    GROUP BY employee_code
  )
  SELECT a.employee_code, a.name,
    ${istTs("a.first_punch")} AS "in",
    ${istTs(`CASE
      WHEN a.first_time >= TIME '${NIGHT_SHIFT_FROM}' THEN n.first_out
      WHEN a.punch_n > 1
        AND a.last_punch - a.first_punch >= INTERVAL '${MIN_OUT_GAP_MINUTES} minutes' THEN a.last_punch
      ELSE NULL
    END`)} AS "out",
    CASE WHEN a.first_time >= TIME '${NIGHT_SHIFT_FROM}' THEN 'B' ELSE 'A' END AS shift
  FROM agg a
  LEFT JOIN next_day_out n USING (employee_code)
`;
}

/** Night B, no Out in next-day window → next day Day start */
export function applyNightDefaultOut(punch, attendanceDate, dayStart) {
  if (normalizeShift(punch?.shift) !== "B" || !rowInTime(punch) || rowOutTime(punch)) return punch;
  const date = ymd(attendanceDate);
  if (!date) return punch;
  return { ...punch, out: `${addDaysYmd(date, 1)}T${dayStart}:00+05:30`, out_defaulted: true };
}

export function resolveInOutTimestamps(attendanceDate, inRaw, outRaw) {
  const date = ymd(attendanceDate);
  const inTs = toIstTimestamp(date, inRaw);
  let outTs = toIstTimestamp(date, outRaw);
  const full = (v) => /^\d{4}-\d{2}-\d{2}T/.test(String(v ?? "").trim());
  if (date && inTs && outTs && !full(inRaw) && !full(outRaw) && timeKey(outTs) <= timeKey(inTs)) {
    outTs = toIstTimestamp(addDaysYmd(date, 1), outRaw);
  }
  return { in: inTs, out: outTs };
}

export function parseAttendanceInOut(raw = {}, previous = {}, date = "") {
  return resolveInOutTimestamps(
    ymd(date) || ymd(previous?.attendance_date),
    raw.in ?? rowInTime(previous),
    raw.out ?? rowOutTime(previous)
  );
}

export function punchFingerprint(row) {
  return [dateTimeKey(rowInTime(row)), dateTimeKey(rowOutTime(row)), normalizeShift(row?.shift) || "A"].join("|");
}

/** Default In/Out TIMESTAMPTZ */
export function buildDefaultInOutTimestamps(attendanceDate, shift, inRaw, outRaw) {
  const date = ymd(attendanceDate);
  const din = hhmm(inRaw);
  const dout = hhmm(outRaw);
  if (!date) return { default_in: null, default_out: null };
  const default_in = din ? `${date}T${din}:00+05:30` : null;
  if (!dout) return { default_in, default_out: null };
  const inMins = din ? Number(din.slice(0, 2)) * 60 + Number(din.slice(3, 5)) : null;
  const outMins = Number(dout.slice(0, 2)) * 60 + Number(dout.slice(3, 5));
  const night = normalizeShift(shift) === "B";
  const cross = inMins != null && outMins < inMins;
  // Shift B: always next day (fixes OT when master is day times e.g. 08:30–17:00)
  const outDate = night || cross ? addDaysYmd(date, 1) : date;
  return { default_in, default_out: `${outDate}T${dout}:00+05:30` };
}

export function defaultOutDateTime(row) {
  return asIstTimestamp(row?.default_out) || buildDefaultInOutTimestamps(row?.attendance_date, row?.shift, row?.default_in, row?.default_out).default_out;
}

/**
 * Default shift length from master In/Out clocks only (dates ignored).
 * Feeds Normal via defaultSpanMinutes — needed when Shift B moves default_out to next day.
 *
 * Example 1 — same day (day master 08:30 → 17:00)
 *   1) din  = "08:30"  → inMins  = 8*60 + 30  = 510
 *   2) dout = "17:00"  → outMins = 17*60 + 0  = 1020
 *   3) outMins > inMins → return 1020 − 510 = 510
 *   4) result = 510 min = 8 hr 30 min
 *
 * Example 2 — overnight (night master 20:00 → 05:00)
 *   1) din  = "20:00"  → inMins  = 20*60 + 0 = 1200
 *   2) dout = "05:00"  → outMins = 5*60 + 0  = 300
 *   3) outMins < inMins → (24*60 − inMins) + outMins = minutes to midnight + minutes after midnight
 *   4) (1440 − 1200) + 300 = 240 + 300 = 540 min (9 hr)
 *
 * Example 3 — same clock (09:00 → 09:00)
 *   1) inMins = outMins = 540
 *   2) not > and not < → return 0
 *
 * Why (Shift B + day master):
 *   default_out date = next day, e.g. 05/11 08:30 → 06/11 17:00
 *   timestamp span ≈ 32 hr (wrong for Normal)
 *   clock span stays 510 → Normal stays ~8 hr
 */
function defaultClockSpanMinutes(inRaw, outRaw) {
  const din = hhmm(inRaw);
  const dout = hhmm(outRaw);
  if (!din || !dout) return null;
  const inMins = Number(din.slice(0, 2)) * 60 + Number(din.slice(3, 5));
  const outMins = Number(dout.slice(0, 2)) * 60 + Number(dout.slice(3, 5));
  if (outMins > inMins) return outMins - inMins;
  if (outMins < inMins) return 24 * 60 - inMins + outMins;
  return 0;
}

export function defaultSpanMinutes(row) {
  const clock = defaultClockSpanMinutes(row?.default_in, row?.default_out);
  if (clock != null) return clock;
  const a = asIstTimestamp(row?.default_in)
    || buildDefaultInOutTimestamps(row?.attendance_date, row?.shift, row?.default_in, row?.default_out).default_in;
  const b = defaultOutDateTime(row);
  return a && b ? minutesBetweenTs(a, b) : null;
}

function expectedDayMinutes(fullDefaultMins, isHalf) {
  if (fullDefaultMins == null) return null;
  if (!isHalf) return fullDefaultMins;
  return Math.max(0, fullDefaultMins - LUNCH_MINUTES) / 2 + LUNCH_MINUTES;
}

export function computeTotalMinutes(row = {}) {
  const a = rowInTime(row);
  const b = rowOutTime(row);
  if (!a || !b) return null;
  return minutesBetweenTs(a, b);
}

export function computeLunch(row = {}) {
  const total = typeof row === "number" ? row : computeTotalMinutes(row);
  return total != null && total >= LUNCH_THRESHOLD_MINUTES;
}

export function computeWorkedMinutes(row = {}) {
  const total = computeTotalMinutes(row);
  if (total == null) return null;
  return Math.max(0, total - (computeLunch(total) ? LUNCH_MINUTES : 0));
}

function lateOutDeltaMinutes(row = {}) {
  const outRaw = rowOutTime(row);
  const defaultOutDt = defaultOutDateTime(row);
  if (!outRaw || !defaultOutDt) return null;
  let outDt = String(outRaw).trim();
  if (!/^\d{4}-\d{2}-\d{2}T/.test(outDt)) {
    const date = ymd(row.attendance_date);
    const hm = hhmm(outDt);
    if (!date || !hm) return null;
    outDt = `${date}T${hm}:00+05:30`;
  } else if (!/[zZ]$|[+\-]\d{2}:\d{2}$/.test(outDt)) {
    outDt = /\d{2}:\d{2}:\d{2}/.test(outDt) ? `${outDt}+05:30` : `${outDt}:00+05:30`;
  }
  return minutesBetweenTs(defaultOutDt, outDt);
}

function otBufferMinutes(overtimeBufferMinutes) {
  const buf = Number(overtimeBufferMinutes);
  return Number.isFinite(buf) && buf > 0 ? buf : 0;
}

/** OT: Full = extra after default Out only if over buffer (then all extra mins); else 0. Half = excess over Normal */
export function computeOtMinutes(row = {}, overtimeBufferMinutes = 0) {
  const buffer = otBufferMinutes(overtimeBufferMinutes);

  if (normalizeDayType(row.day_type) === "HD") {
    const punch = computeTotalMinutes(row);
    if (punch != null) {
      const worked = Math.max(0, punch - (punch >= LUNCH_THRESHOLD_MINUTES ? LUNCH_MINUTES : 0));
      const full = defaultSpanMinutes(row);
      const expected = full == null ? null : Math.max(0, full - LUNCH_MINUTES) / 2 + LUNCH_MINUTES;
      const normalCap = expected == null ? null : Math.max(0, expected - LUNCH_MINUTES);
      if (normalCap != null) {
        const excess = Math.max(0, worked - normalCap);
        if (excess > 0) return Math.round(excess);
      }
    }
  }

  const delta = lateOutDeltaMinutes(row);
  if (delta == null) return null;
  if (delta > buffer) return Math.round(delta);
  return 0;
}

/** Extra after default Out that did not become OT (within buffer). Drawer only. */
export function computeAdjustMinutes(row = {}, overtimeBufferMinutes = 0) {
  if (normalizeDayType(row.day_type) === "HD") return 0;
  const buffer = otBufferMinutes(overtimeBufferMinutes);
  const delta = lateOutDeltaMinutes(row);
  if (delta == null) return null;
  if (delta > 0 && delta <= buffer) return Math.round(delta);
  return 0;
}

/** + OT pending; − OT System auto */
export function resolveOtApprovalState(otMinutes) {
  const n = otMinutes != null && Number.isFinite(Number(otMinutes)) ? Math.round(Number(otMinutes)) : null;
  if (n != null && n < 0) {
    return {
      ot_approved: 1,
      ot_approved_by: "System",
      ot_approved_at: new Date(),
      ot_remarks: "Auto-approved (negative OT)",
    };
  }
  return { ot_approved: 0, ot_approved_by: null, ot_approved_at: null, ot_remarks: null };
}

/** Save + list/view numbers. See file-top EXAMPLE A–D. */
export function computeAttendanceDerived(row = {}, overtimeBufferMinutes = 0) {
  const shift = normalizeShift(row.shift) || "A";
  const dayType = normalizeDayType(row.day_type);
  const defaults = buildDefaultInOutTimestamps(ymd(row.attendance_date), shift, row.default_in, row.default_out);
  const withDefaults = {
    ...row,
    shift,
    day_type: dayType,
    day_value: row.day_value != null && Number.isFinite(Number(row.day_value))
      ? Number(row.day_value)
      : dayTypeValue(dayType),
    default_in: defaults.default_in,
    default_out: defaults.default_out,
  };
  const total_minutes = computeTotalMinutes(withDefaults);
  const lunch = computeLunch(total_minutes);
  const lunch_minutes = total_minutes == null ? null : lunch ? LUNCH_MINUTES : 0;
  const worked_minutes = total_minutes == null ? null : Math.max(0, total_minutes - (lunch ? LUNCH_MINUTES : 0));
  const ot_minutes = computeOtMinutes(withDefaults, overtimeBufferMinutes);
  const adjust_minutes = computeAdjustMinutes(withDefaults, overtimeBufferMinutes);
  const isHalf = dayType === "HD";
  const default_minutes = defaultSpanMinutes(withDefaults);
  const expected = expectedDayMinutes(default_minutes, isHalf);
  const lunchInExpected = isHalf ? LUNCH_MINUTES : lunch_minutes ?? 0;
  const normalCap = expected == null ? null : Math.max(0, expected - lunchInExpected);
  const normal_minutes = worked_minutes == null || normalCap == null ? null : Math.min(worked_minutes, normalCap);
  return {
    ...withDefaults,
    total_minutes,
    lunch,
    lunch_minutes,
    worked_minutes,
    default_minutes: expected,
    full_default_minutes: default_minutes,
    normal_minutes,
    ot_minutes: ot_minutes == null ? null : Math.max(0, Math.round(Number(ot_minutes))),
    adjust_minutes: adjust_minutes == null ? 0 : Math.max(0, Math.round(Number(adjust_minutes))),
    ...resolveOtApprovalState(ot_minutes),
  };
}

/** Pack DB params (row should already be from computeAttendanceDerived) */
export function buildAttendanceParams(row = {}) {
  const empDcode = parseEmpDcode(row.emp_dcode);
  const shift = normalizeShift(row.shift);
  if (!empDcode || !row.attendance_date || !shift) return null;
  const dayType = normalizeDayType(row.day_type);
  return [
    empDcode,
    row.name != null && String(row.name).trim() !== "" ? String(row.name).trim() : null,
    row.attendance_date,
    shift,
    rowInTime(row) ?? null,
    rowOutTime(row) ?? null,
    normalizeEntryType(row.entry_type),
    row.approval_status ?? null,
    row.created_by ?? null,
    row.updated_by ?? null,
    row.approved_by ?? null,
    row.approved_at ?? null,
    dayType,
    row.day_value != null && Number.isFinite(Number(row.day_value)) ? Number(row.day_value) : dayTypeValue(dayType),
    asIstTimestamp(row.default_in) || row.default_in || null,
    asIstTimestamp(row.default_out) || row.default_out || null,
    row.worked_minutes ?? null,
    row.total_minutes ?? null,
    row.lunch === true || row.lunch === 1 || row.lunch === "1" || row.lunch === "t",
    row.ot_minutes ?? null,
    normalizeOtApprovedFlag(row.ot_approved),
    row.ot_approved_by ?? null,
    row.ot_approved_at ?? null,
    row.ot_remarks ?? null,
  ];
}
