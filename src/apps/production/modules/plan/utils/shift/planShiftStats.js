/**
 * Board shifts / hours display stats (not calendar FIFO paint).
 * FIFO paint + mp window → utils/occupancy/planOccupancy.js
 */
import { SHIFT_HOURS } from "../../../jc/jobCard.config.js";

/**
 * @param {{ needShifts?: number, needHours?: number, plannedShifts?: number, plannedHours?: number }} p
 * @returns {{ shifts: number|null, hours: number|null, source: "manpower"|"partial"|"estimate" }}
 */
export function resolveShiftStats({ needShifts, needHours, plannedShifts, plannedHours } = {}) {
  const needS = Number(needShifts) > 0 ? Number(needShifts) : 0;
  const needH = Number(needHours) > 0 ? Number(needHours) : 0;
  const pS = Number(plannedShifts) > 0 ? Number(plannedShifts) : 0;
  const pH = Number(plannedHours) > 0 ? Number(plannedHours) : 0;

  if (pS > 0) {
    const avg = pH > 0 ? pH / pS : SHIFT_HOURS;
    if (needS > 0 && pS < needS) {
      return { shifts: needS, hours: Math.round(avg * needS * 10) / 10, source: "partial" };
    }
    return { shifts: pS, hours: Math.round((pH > 0 ? pH : avg * pS) * 10) / 10, source: "manpower" };
  }

  if (needS > 0 || needH > 0) {
    return {
      shifts: needS || null,
      hours: Math.round((needH > 0 ? needH : needS * SHIFT_HOURS) * 10) / 10,
      source: "estimate",
    };
  }
  return { shifts: null, hours: null, source: "estimate" };
}
