/**
 * Pure Job Card Board scheduling helpers (testable, no DB).
 * Planning only — produced/processed qty is passed in from Production Entry when needed.
 *
 * Config:
 *   shiftsPerDay     — default 6
 *   shiftHours       — hours per shift (default 4)
 *   startAtNextBoundary — after previous end, start next shift (default true)
 */

export const SCHEDULE_DEFAULTS = {
  shiftsPerDay: 6,
  shiftHours: 4,
  startAtNextBoundary: true,
};

export const STAGE_STATUS = {
  PLANNED: "planning", // UI "Planned" maps to planning
  PENDING: "pending",
  RUNNING: "running",
  HOLD: "hold",
  COMPLETED: "complete",
};

const UNLOCK_PREV = new Set([STAGE_STATUS.RUNNING, STAGE_STATUS.HOLD, STAGE_STATUS.COMPLETED]);
const BLOCK_PREV = new Set([STAGE_STATUS.PLANNED, STAGE_STATUS.PENDING]);

function normStatus(s) {
  const v = String(s || "").toLowerCase().trim();
  if (v === "planned") return STAGE_STATUS.PLANNED;
  if (v === "completed") return STAGE_STATUS.COMPLETED;
  return v;
}

function ymdParts(ymd) {
  const [y, m, d] = String(ymd).slice(0, 10).split("-").map(Number);
  return { y, m, d };
}

export function addDaysYmd(ymd, days) {
  const { y, m, d } = ymdParts(ymd);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + Number(days || 0));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(dt.getUTCDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}

/** Advance (date, shift) by `n` shifts (1-based shifts). */
export function addShifts(dateYmd, shift, n, shiftsPerDay = SCHEDULE_DEFAULTS.shiftsPerDay) {
  const spd = Math.max(1, Number(shiftsPerDay) || 1);
  let day = String(dateYmd).slice(0, 10);
  let sh = Math.max(1, Math.min(spd, Number(shift) || 1));
  let left = Math.max(0, Number(n) || 0);
  while (left > 0) {
    const room = spd - sh + 1;
    if (left < room) {
      sh += left;
      left = 0;
    } else {
      left -= room;
      day = addDaysYmd(day, 1);
      sh = 1;
    }
  }
  return { date: day, shift: sh };
}

/** Slot immediately after an inclusive end (date, shift). */
export function nextSlotAfterEnd(endDate, endShift, shiftsPerDay = SCHEDULE_DEFAULTS.shiftsPerDay) {
  return addShifts(endDate, endShift, 1, shiftsPerDay);
}

/**
 * est_hours = qty / machineRate (qty per hour).
 * est_shifts = ceil(est_hours / shiftHours).
 */
export function estimateShifts({ qty, machineRate, shiftHours = SCHEDULE_DEFAULTS.shiftHours }) {
  const q = Math.max(0, Number(qty) || 0);
  const rate = Number(machineRate);
  const sh = Math.max(0.0001, Number(shiftHours) || SCHEDULE_DEFAULTS.shiftHours);
  if (!(rate > 0) || !(q > 0)) return { est_hours: 0, est_shifts: 0 };
  const est_hours = q / rate;
  return { est_hours, est_shifts: Math.ceil(est_hours / sh) };
}

/**
 * Inclusive end slot for a card occupying `est_shifts` starting at start.
 * 6 shifts starting day1/s1 → end day1/s6.
 */
export function endSlotFromStart(startDate, startShift, estShifts, shiftsPerDay = SCHEDULE_DEFAULTS.shiftsPerDay) {
  const n = Math.max(0, Number(estShifts) || 0);
  if (n <= 0) return { date: startDate, shift: startShift };
  return addShifts(startDate, startShift, n - 1, shiftsPerDay);
}

/**
 * Recalc machine queue in order.
 * cards: [{ id, qty, produced_qty, status, machine_rate, forced_start? }]
 * Returns cards with planned_start/end date+shift, est_hours, est_shifts, overlap flags.
 */
export function recalcMachineQueue(cards = [], opts = {}) {
  const shiftsPerDay = Number(opts.shiftsPerDay) || SCHEDULE_DEFAULTS.shiftsPerDay;
  const shiftHours = Number(opts.shiftHours) || SCHEDULE_DEFAULTS.shiftHours;
  const startAtNextBoundary = opts.startAtNextBoundary !== false;
  const list = (Array.isArray(cards) ? cards : []).map((c, i) => ({ ...c, queue_position: i + 1 }));

  let cursor = null; // { date, shift } = next free start
  const out = [];

  for (const card of list) {
    const status = normStatus(card.status);
    const plannedQty = Math.max(0, Number(card.qty) || 0);
    const produced = Math.max(0, Number(card.produced_qty) || 0);
    let remain = plannedQty - produced;
    if (status === STAGE_STATUS.COMPLETED) remain = 0;
    if (status === STAGE_STATUS.HOLD || status === STAGE_STATUS.RUNNING) {
      remain = Math.max(0, plannedQty - produced);
    }
    // Cap by available_qty from previous stage when provided.
    if (card.available_qty != null && Number.isFinite(Number(card.available_qty))) {
      remain = Math.min(remain, Math.max(0, Number(card.available_qty)));
    }

    const rate = Number(card.machine_rate) || 0;
    const { est_hours, est_shifts } = estimateShifts({ qty: remain, machineRate: rate, shiftHours });

    let startDate;
    let startShift;
    if (card.forced_start?.date) {
      startDate = String(card.forced_start.date).slice(0, 10);
      startShift = Number(card.forced_start.shift) || 1;
    } else if (!cursor) {
      startDate = String(card.planned_start_date || card.start_date || "").slice(0, 10);
      startShift = Number(card.planned_start_shift || card.start_shift) || 1;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate)) {
        startDate = new Date().toISOString().slice(0, 10);
      }
    } else if (startAtNextBoundary) {
      ({ date: startDate, shift: startShift } = cursor);
    } else {
      ({ date: startDate, shift: startShift } = cursor);
    }

    const end = endSlotFromStart(startDate, startShift, Math.max(est_shifts, remain > 0 ? 1 : 0) || 0, shiftsPerDay);
    // If zero remain and not first, keep a zero-length marker at start.
    const planned_end_date = est_shifts > 0 ? end.date : startDate;
    const planned_end_shift = est_shifts > 0 ? end.shift : startShift;

    const overlap = Boolean(
      cursor &&
        !card.forced_start &&
        (startDate < cursor.date || (startDate === cursor.date && startShift < cursor.shift))
    );

    const row = {
      ...card,
      status,
      remain_qty: remain,
      est_hours,
      est_shifts,
      planned_start_date: startDate,
      planned_start_shift: startShift,
      planned_end_date,
      planned_end_shift,
      overlap,
      partial: card.available_qty != null && Number(card.available_qty) < plannedQty - produced,
    };
    out.push(row);

    if (est_shifts > 0) {
      cursor = startAtNextBoundary
        ? nextSlotAfterEnd(planned_end_date, planned_end_shift, shiftsPerDay)
        : { date: planned_end_date, shift: planned_end_shift };
    } else if (!cursor) {
      cursor = nextSlotAfterEnd(startDate, startShift, shiftsPerDay);
    }
  }

  return out;
}

/**
 * available_qty for Stage N = produced(N-1) - processed(N).
 */
export function getAvailableQty(prevStage, thisStage) {
  const produced = Math.max(0, Number(prevStage?.produced_qty) || 0);
  const processed = Math.max(0, Number(thisStage?.processed_qty) || 0);
  return Math.max(0, produced - processed);
}

/**
 * Start gate (Board / updatePlanLine).
 * Stage 1: free. Stage N: previous must be Running | Hold | Complete
 * (parallel work OK — Complete not required to Start).
 */
export function canStart(stage, prevStage = null) {
  const st = normStatus(stage?.status);
  const stageNo = Number(stage?.stage_no) || 1;
  const prevNo = Number(prevStage?.stage_no) || stageNo - 1;

  if (stageNo > 1 && prevStage) {
    const prev = normStatus(prevStage.status);
    if (BLOCK_PREV.has(prev) || !UNLOCK_PREV.has(prev)) {
      return {
        ok: false,
        blocked: true,
        reason: `Stage ${prevNo} must be Running, Hold, or Complete first`,
        dependency: [prevNo, stageNo],
      };
    }
  }

  if (st !== STAGE_STATUS.PLANNED && st !== STAGE_STATUS.HOLD) {
    return { ok: false, blocked: false, reason: "Start only from Planning or Hold." };
  }

  if (stageNo <= 1 || !prevStage) {
    return { ok: true, blocked: false, reason: null };
  }

  const avail = getAvailableQty(prevStage, stage);
  return { ok: true, blocked: false, reason: null, available_qty: avail };
}

/**
 * Full JC invariant: no Complete stage may sit above an incomplete earlier stage.
 * Blocks both early Complete and demoting Stage 1 while Stage 2+ stays Complete.
 * @param {{ stage_no?: number, status?: string }[]} rows
 * @returns {{ ok: boolean, reason: string|null }}
 */
export function assertStageCompleteOrder(rows = []) {
  const list = Array.isArray(rows) ? rows : [];
  const byStage = new Map();
  for (const r of list) {
    const n = Number(r?.stage_no);
    if (!Number.isFinite(n) || n <= 0) continue;
    if (!byStage.has(n)) byStage.set(n, []);
    byStage.get(n).push(r);
  }
  const stages = [...byStage.keys()].sort((a, b) => a - b);
  for (const stageNo of stages) {
    if (stageNo <= 1) continue;
    const lines = byStage.get(stageNo) || [];
    const anyComplete = lines.some((r) => normStatus(r?.status) === STAGE_STATUS.COMPLETED);
    if (!anyComplete) continue;
    for (const prevNo of stages.filter((n) => n < stageNo)) {
      const prevLines = byStage.get(prevNo) || [];
      if (!prevLines.length) {
        return {
          ok: false,
          reason: `Stage ${prevNo} must be Complete before Stage ${stageNo} can be Complete`,
        };
      }
      const allDone = prevLines.every((r) => normStatus(r?.status) === STAGE_STATUS.COMPLETED);
      if (!allDone) {
        const held = prevLines.some((r) => normStatus(r?.status) === STAGE_STATUS.HOLD);
        return {
          ok: false,
          reason: held
            ? `Stage ${prevNo} is on Hold — Complete it before Stage ${stageNo} can stay Complete`
            : `Stage ${prevNo} must be Complete before Stage ${stageNo} can be Complete`,
        };
      }
    }
  }
  return { ok: true, reason: null };
}

/**
 * Complete gate (Rule 4A) — stricter than Start.
 * Stage N Complete only when every previous-stage line is Complete.
 * Hold / Running on previous → block (message calls out Hold when present).
 * Does not auto-complete later stages — only unlocks next to Planning.
 *
 * prevStages: all plan lines for stage N-1 (multi-machine same stage).
 */
export function canComplete(stage, prevStage = null, prevStages = null) {
  const stageNo = Number(stage?.stage_no) || 1;
  if (stageNo <= 1) {
    return { ok: true, blocked: false, reason: null };
  }
  const prevNo = stageNo - 1;
  const list = Array.isArray(prevStages) && prevStages.length
    ? prevStages
    : prevStage
      ? [prevStage]
      : [];
  if (!list.length) {
    return {
      ok: false,
      blocked: true,
      reason: `Stage ${prevNo} must be Complete before completing this stage`,
      dependency: [prevNo, stageNo],
    };
  }
  const allDone = list.every((r) => normStatus(r?.status) === STAGE_STATUS.COMPLETED);
  if (allDone) return { ok: true, blocked: false, reason: null };
  const held = list.some((r) => normStatus(r?.status) === STAGE_STATUS.HOLD);
  return {
    ok: false,
    blocked: true,
    reason: held
      ? `Stage ${prevNo} is on Hold — Complete it first`
      : `Stage ${prevNo} must be Complete before completing this stage`,
    dependency: [prevNo, stageNo],
  };
}

/** Running stage can process only up to available_qty from previous stage. */
export function canProduce(stage, prevStage = null) {
  const stageNo = Number(stage?.stage_no) || 1;
  if (stageNo <= 1 || !prevStage) {
    const remain = Math.max(0, (Number(stage?.qty) || 0) - (Number(stage?.produced_qty) || 0));
    return { ok: remain > 0, reason: remain > 0 ? null : "No remaining qty", available_qty: remain };
  }
  const avail = getAvailableQty(prevStage, stage);
  if (avail <= 0) {
    return { ok: false, reason: "No qty available from previous stage", available_qty: 0 };
  }
  return { ok: true, reason: null, available_qty: avail };
}

/** Transitive block: if stage K blocked, K+1… also blocked. */
export function blockChain(stages = []) {
  const sorted = [...stages].sort((a, b) => (Number(a.stage_no) || 0) - (Number(b.stage_no) || 0));
  const byNo = new Map(sorted.map((s) => [Number(s.stage_no), s]));
  const out = [];
  let blockedFrom = null;
  for (const s of sorted) {
    const n = Number(s.stage_no) || 0;
    const prev = n > 1 ? byNo.get(n - 1) : null;
    const gate = canStart(s, prev);
    let blocked = gate.blocked;
    let reason = gate.reason;
    if (blockedFrom != null && n > blockedFrom) {
      blocked = true;
      reason = `Stage ${blockedFrom} must be Running, Hold, or Complete first`;
    }
    if (blocked && blockedFrom == null) blockedFrom = n > 1 ? n - 1 : n;
    out.push({ ...s, blocked, can_start: gate.ok && !blocked, block_reason: reason });
  }
  return out;
}

/** Same calendar day allowed for Stage N when N-1 is Running (Rule 2). */
export function sameDayStartAllowed(prevStatus) {
  return UNLOCK_PREV.has(normStatus(prevStatus));
}
