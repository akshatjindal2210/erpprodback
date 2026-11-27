/**
 * Job Card Board — queue order + live system dates
 * -------------------------------------------------
 *
 * queue_seq (API key; DB col prod_plan.seq NUMERIC)
 *   Board column order per machine. Smaller = higher on the board.
 *   Drag updates ONE open row only via (before + after) / 2.
 *   0 is reserved for Complete. Open rows stay > 0 (no minus).
 *
 * sys_start / sys_end
 *   Not stored. Filled on every list/get by applyLiveSystemDates().
 *   So drag only touches queue_seq — dates refresh on the next read.
 *
 * setup_min / run_min = machine estimate when maccode set (DB: setupmin / runmin)
 * Manpower window = calendar occupancy (not on prod_plan)
 * act_start / act_end = real Running / Complete timestamps (DB: actstart / actend)
 * Row keys here are the legacy API aliases mapped in plan.model.js.
 *
 * Live pack order: Running first → open by queue_seq ASC → Complete last.
 */

/** Local calendar day — never UTC ISO slice (IST midnight drift). */
function localYmdFromDate(d) {
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) return null;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function ymd(value) {
  if (!value) return null;
  if (value instanceof Date) return localYmdFromDate(value);
  const s = String(value).trim().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}

function todayYmd() {
  return localYmdFromDate(new Date());
}

function addDays(ymdStr, n) {
  if (!ymdStr) return null;
  const d = new Date(`${ymdStr}T12:00:00`);
  d.setDate(d.getDate() + (Number(n) || 0));
  return localYmdFromDate(d);
}

function maxYmd(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return a >= b ? a : b;
}

function statusOf(row) {
  return String(row?.status || "").toLowerCase().trim();
}

function seqOf(row) {
  const n = Number(row?.queue_seq);
  return Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER;
}

function jcKey(row) {
  return String(row?.pjobcardno || row?.job_card_no || "").trim();
}

function stageNo(row) {
  const n = Number(row?.stage_no);
  return Number.isFinite(n) ? n : 1;
}

/** Same order as board column: Running → open by queue_seq → Complete. */
function cmpQueue(a, b) {
  const sa = statusOf(a);
  const sb = statusOf(b);
  if (sa === "complete" && sb !== "complete") return 1;
  if (sb === "complete" && sa !== "complete") return -1;
  if (sa === "running" && sb !== "running") return -1;
  if (sb === "running" && sa !== "running") return 1;
  const qa = seqOf(a);
  const qb = seqOf(b);
  if (qa !== qb) return qa - qb;
  return (Number(a.docno) || 0) - (Number(b.docno) || 0);
}

/** Earliest live start per JC+stage — used as floor for the next stage. */
function prevStageStartMap(rows) {
  const map = new Map();
  for (const row of rows) {
    const jc = jcKey(row);
    const st = stageNo(row);
    const start = ymd(row.sys_start);
    if (!jc || !start) continue;
    const key = `${jc}:${st}`;
    const cur = map.get(key);
    if (!cur || start < cur) map.set(key, start);
  }
  return map;
}

/**
 * Pack machine queue into sys_start / sys_end.
 * `est_shifts` = calendar days from Machine day_min × plan_pct (e.g. 10h×80%=8h/day).
 * Not Shift Master “shifts per day”.
 */
function packMachine(group, today, floorOf) {
  group.sort(cmpQueue);
  let cursor = today;

  for (const row of group) {
    const st = statusOf(row);
    const jcDate = ymd(row.jobcarddt);
    const days = Math.max(1, Math.floor(Number(row.est_shifts) || 1));
    const floor = ymd(floorOf?.(row)) || today;

    if (st === "complete") {
      const actS = ymd(row.act_start);
      const actE = ymd(row.act_end);
      row.sys_start = actS || null;
      row.sys_end = actE || actS || null;
      continue;
    }

    // Running keeps act_start when set; otherwise packs from today/floor.
    // Hold packs from today (EST remain) — calendar paint uses act_start via cardPlanStartDate.
    const actS = ymd(row.act_start);
    let start =
      st === "running"
        ? actS || maxYmd(today, floor)
        : maxYmd(cursor, floor);
    /** Don't push Running past its real act_start just because jobcarddt is later. */
    if (jcDate && !(st === "running" && actS)) start = maxYmd(start, jcDate);

    const end = addDays(start, days - 1) || start;
    row.sys_start = start;
    row.sys_end = end;
    cursor = addDays(end, 1) || end;
  }
}

/**
 * Sorted MP day capacities from mpRange.by_day (ymd → hours that day).
 * Same day A+B (8+8) → one entry 16h — not flat plan_day_hrs.
 */
function mpDayCaps(mpRange, fromYmd) {
  const raw = mpRange?.by_day;
  if (!raw || typeof raw !== "object") return [];
  const from = ymd(fromYmd);
  return Object.keys(raw)
    .map((d) => ({ d: ymd(d), h: Math.max(0, Number(raw[d]) || 0) }))
    .filter((x) => x.d && x.h > 0.05 && (!from || x.d >= from))
    .sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : 0));
}

/**
 * Walk remain on MP day caps, then dayAvg for pending (unplanned) hours.
 * Extension never starts before `today` (Actual Start + no future MP → slides forward).
 */
function endByMpCapacity(remain, dayCaps, dayAvg, today) {
  let left = Math.max(0, Number(remain) || 0);
  if (!(left > 0.05)) return ymd(today);
  let last = null;
  for (const { d, h } of dayCaps || []) {
    left -= h;
    last = d;
    if (left <= 0.05) return d;
  }
  if (!(left > 0.05)) return last || ymd(today);
  /** Pending after last planned MP day → Machine day average (8h/day). */
  const startExt = maxYmd(last ? addDays(last, 1) : null, today);
  if (!startExt) return last || ymd(today);
  const extra = Math.max(1, Math.ceil(left / Math.max(0.1, dayAvg)));
  return addDays(startExt, extra - 1) || startExt;
}

function flatEndFrom(anchor, remain, dayAvg, estDays, doneH) {
  const a = ymd(anchor);
  if (!a) return null;
  const days = doneH < 0.05 && estDays > 0 ? estDays : Math.max(1, Math.ceil(remain / Math.max(0.1, dayAvg)));
  return addDays(a, days - 1) || a;
}

/**
 * System End — three cases:
 *
 * 1) No MP, no Actual Start → Machine dayAvg / est_shifts from System start (e.g. 5×8h).
 * 2) MP planned → from MP days: use by_day hours (day3 A+B=16h, day4 A=8h); pending
 *    leftover after last MP day → dayAvg; Pl. Dt = MP start.
 * 3) Actual Start, no MP → waste until MP; System End slides from **today** + remain/dayAvg
 *    (keeps moving forward if MP never booked). When MP appears → case 2 capacity + Consume.
 *
 * Done cover = Consume minutes only. After Start, only future MP days (from today) count as capacity.
 */
export function liveSystemEndDate(row = {}, mpRange = null, opts = {}) {
  const packedEnd = ymd(row.sys_end);
  const actE = ymd(row.act_end);
  if (actE) return actE;

  const today = ymd(opts.today) || todayYmd();
  const actS = ymd(row.act_start);
  const mpS = ymd(mpRange?.start ?? mpRange);
  const mpE = ymd(mpRange?.end);
  const sysS = ymd(row.sys_start) || ymd(row.jobcarddt);

  const need = Math.max(0, Number(row.est_hours) || 0);
  const dayAvg = Math.max(0.1, Number(row.plan_day_hrs) || 8);
  const doneMin = Math.max(0, Number(row.log_done_min ?? row.done_min) || 0);
  const doneH = doneMin / 60;
  const remain = need > 0 ? Math.max(0, need - doneH) : 0;
  const estDays = Math.max(0, Math.floor(Number(row.est_shifts) || 0));

  if (!(remain > 0.05)) return mpE || actS || packedEnd || sysS;

  /**
   * Capacity walk from:
   *   • Running/Hold (actS) → today forward (past MP already only via Consume)
   *   • Planning + MP → MP start forward
   */
  const capFrom = actS ? maxYmd(today, actS) : mpS || today;
  const dayCaps = mpDayCaps(mpRange, capFrom);

  if (dayCaps.length) {
    return endByMpCapacity(remain, dayCaps, dayAvg, today) || packedEnd || capFrom;
  }

  /** Case 3: Actual Start, no MP → slide from today (not frozen on act_start). */
  if (actS) {
    return flatEndFrom(maxYmd(today, actS), remain, dayAvg, 0, doneH) || actS;
  }

  /** Case 1: no MP, no actual → system pack / dayAvg from sys start. */
  if (sysS) return flatEndFrom(sysS, remain, dayAvg, estDays, doneH) || packedEnd || sysS;
  return packedEnd;
}

/**
 * Board Pl. Dt + System End — FE only displays.
 *
 * Pl priority: Final → Actual → Manpower → System
 * System End = remaining after consume / MP (same value as est_dt for board cards).
 *
 * @param {object} row plan row with sys_start, sys_end, act_start, act_end, status
 * @param {{ start?: string, end?: string, hours?: number } | null} mpRange from occupancy mp_by_jc
 */
export function resolveBoardSchedule(row = {}, mpRange = null, opts = {}) {
  const sysS = ymd(row.sys_start) || ymd(row.jobcarddt);
  const mpS = ymd(mpRange?.start ?? mpRange);
  const mpE = ymd(mpRange?.end);
  const actS = ymd(row.act_start);
  const actE = ymd(row.act_end);
  const st = statusOf(row);
  const complete = st === "complete" || Boolean(actS && actE);
  const sysEnd = liveSystemEndDate(row, mpRange, opts);

  if (complete && actS) {
    return {
      pl_dt: actS,
      sys_end: actE || sysEnd || actS,
      est_dt: actE || sysEnd || actS,
      pl_kind: "final",
      mp_start: mpS || null,
      mp_end: mpE || null,
    };
  }
  if (actS) {
    return {
      pl_dt: actS,
      sys_end: sysEnd || null,
      est_dt: sysEnd || null,
      pl_kind: "actual",
      mp_start: mpS || null,
      mp_end: mpE || null,
    };
  }
  if (mpS) {
    return {
      pl_dt: mpS,
      sys_end: sysEnd || null,
      est_dt: sysEnd || null,
      pl_kind: "manpower",
      mp_start: mpS,
      mp_end: mpE || null,
    };
  }
  return {
    pl_dt: sysS || null,
    sys_end: sysEnd || null,
    est_dt: sysEnd || null,
    pl_kind: "system",
    mp_start: null,
    mp_end: null,
  };
}

/**
 * Write pl_dt / System End (sys_end) / est_dt (= sys_end) / pl_kind.
 * Optional mpByJc keyed mac:jc — by_day capacity paces System End.
 */
function mpLookup(mpMap, mac, jc) {
  if (!mpMap || !jc) return null;
  const n = Number(mac);
  const keys = Number.isFinite(n) && n > 0 ? [`${n}:${jc}`, `${String(n)}:${jc}`] : [];
  for (const k of keys) {
    const hit = mpMap[k] || mpMap.get?.(k);
    if (hit) return hit;
  }
  return null;
}

export function applyBoardSchedule(rows = [], mpByJc = null) {
  const list = Array.isArray(rows) ? rows : [];
  const mpMap = mpByJc && typeof mpByJc === "object" ? mpByJc : null;
  for (const row of list) {
    const mac = Number(row.maccode ?? row.machine_id);
    const jc = jcKey(row);
    const mp = mpLookup(mpMap, mac, jc);
    const sched = resolveBoardSchedule(row, mp);
    row.pl_dt = sched.pl_dt;
    row.sys_end = sched.sys_end || row.sys_end || null;
    row.est_dt = row.sys_end;
    row.pl_kind = sched.pl_kind;
    if (sched.mp_start) row.mp_start = sched.mp_start;
    if (sched.mp_end) row.mp_end = sched.mp_end;
  }
  return list;
}

/**
 * Mutates rows with sys_start / sys_end for API responses (never persisted).
 * Call from plan list / get helpers after loading rows + estimates.
 *
 * System suggest (no manpower): Machine Master **day_min × plan_pct** → day average
 * (e.g. 600×80% = 8h/day). `est_shifts` = ceil(job hours / that average) = calendar days.
 * Shift Master day/night count is NOT used here (only manpower cells).
 *
 * Two-pass pack: previous-stage floors so Stage 2 cannot start before Stage 1.
 */
export function applyLiveSystemDates(rows = [], opts = {}) {
  const today = ymd(opts.today) || todayYmd();
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) return list;

  const byMac = new Map();
  for (const row of list) {
    const mac = row.maccode != null && row.maccode !== "" ? Number(row.maccode) : 0;
    if (!byMac.has(mac)) byMac.set(mac, []);
    byMac.get(mac).push(row);
  }

  const packAll = (floorOf) => {
    for (const group of byMac.values()) {
      packMachine(group, today, floorOf);
    }
  };

  packAll(() => today);

  // Up to 6 passes covers long stage chains without infinite loops.
  for (let pass = 0; pass < 6; pass += 1) {
    const prevStarts = prevStageStartMap(list);
    packAll((row) => {
      const st = stageNo(row);
      if (st <= 1) return today;
      return maxYmd(today, prevStarts.get(`${jcKey(row)}:${st - 1}`));
    });

    const after = prevStageStartMap(list);
    let changed = false;
    for (const row of list) {
      const st = stageNo(row);
      if (st <= 1) continue;
      const floor = after.get(`${jcKey(row)}:${st - 1}`);
      const start = ymd(row.sys_start);
      if (floor && start && start < floor) {
        changed = true;
        break;
      }
    }
    if (!changed) break;
  }

  return list;
}

/**
 * Pick the queue_seq for one dragged JC, using its two neighbors.
 *
 * Example machine queue: 1, 2, 3, 4
 *   Drop between 2 and 3 → (2 + 3) / 2 = 2.5   ← only that row changes
 *   Drop at top (above 1) → 1 / 2 = 0.5
 *   Drop at end (below 4) → 4 + 1 = 5
 *   Empty column → 1
 *
 * Rules for debug:
 *   • before / after must be > 0 (0 = Complete, minus = bad data)
 *   • mid must sit strictly between before and after
 *   • return null → reorderMachinePlanQueue renumbers that open list 1,2,3…
 */
export function pickQueueSeq(before, after) {
  const a = before == null || before === "" ? NaN : Number(before);
  const b = after == null || after === "" ? NaN : Number(after);
  const aOk = Number.isFinite(a) && a > 0;
  const bOk = Number.isFinite(b) && b > 0;

  if (!aOk && !bOk) return 1; // empty column
  if (!aOk) return b / 2; // top
  if (!bOk) return a + 1; // end
  if (b <= a) return null; // no room / out of order → renumber

  const mid = (a + b) / 2;
  return mid > a && mid < b ? mid : null;
}

/**
 * New / moved-to-machine JC lands at the end of that machine's open queue.
 * Ignores Complete (they stay at 0).
 */
export async function nextQueueSeq(runQuery, tableName, maccode, client = null) {
  const mac = Number(maccode) > 0 ? Number(maccode) : null;
  const [row] = await runQuery(
    `SELECT COALESCE(MAX(seq), 0)::numeric AS mx
     FROM ${tableName}
     WHERE COALESCE(maccode, 0) = COALESCE($1::int, 0)
       AND LOWER(COALESCE(status, '')) <> 'complete'`,
    [mac],
    client
  );
  return Math.max(0, Number(row?.mx) || 0) + 1;
}
