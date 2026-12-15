import { createAttendanceLogTable } from "../tables/attendance-log/attendance_log.table.js";
import { createAttendanceTable } from "../tables/attendance/attendance.table.js";
import { createGatePassTable } from "../tables/gate-pass/gate_pass.table.js";
import { createLeaveTable } from "../tables/leave/leave.table.js";
import { createLoanTable } from "../tables/loan/loan.table.js";
import { createDeductionTable } from "../tables/deduction/deduction.table.js";
import { createRecruitmentTables } from "../tables/recruitment/recruitment.table.js";

export async function initHrmsDB() {
  await createAttendanceLogTable();
  await createAttendanceTable();
  await createGatePassTable();
  await createLeaveTable();
  await createLoanTable();
  await createDeductionTable();
  await createRecruitmentTables();
}
