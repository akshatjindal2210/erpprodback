import express from "express";
import { authenticate } from "../../../../core/lib/middleware/auth.js";
import { accessControl } from "../../../../core/lib/middleware/accessControl.js";
import { approvePlanExtend, deletePlanningLine, getPendingPlanExtends, getPlanningEmployeesHelper, getPlanningLine, getPlanningShiftOp, getPlanningShifts, getPlanningTable,
  getPlanLog, getMpLog, rejectPlanExtend, reorderPlanningQueue, requestPlanExtend, savePlanningShiftOp, updatePlanningShiftOp, deletePlanningShiftOp, updatePlanningLine,
} from "../controllers/plan.controller.js";

const router = express.Router();
const MOD = "production_planning";

/** Board / Calendar / Table — all read/write prod_plan (not prod_jc). */
router.post("/table", authenticate, accessControl(MOD, "view"), getPlanningTable);
router.post("/get", authenticate, accessControl(MOD, "view"), getPlanningLine);

/** Status Start/Hold → add/edit · Complete → authorize · machine move → edit (enforced in controller). */
router.post("/update", authenticate, accessControl(MOD, ["add", "edit", "authorize"]), updatePlanningLine);
router.post("/reorder", authenticate, accessControl(MOD, "edit"), reorderPlanningQueue);
router.post("/delete", authenticate, accessControl(MOD, "delete"), deletePlanningLine);
router.post("/log", authenticate, accessControl(MOD, "view"), getPlanLog);
router.post("/mp-log", authenticate, accessControl(MOD, "view"), getMpLog);

/** Extend hours: request → pending tray → authorize approve/reject → then run_min. */
router.post("/extend", authenticate, accessControl(MOD, ["add", "edit"]), requestPlanExtend);
router.post("/extend/pending", authenticate, accessControl(MOD, "view"), getPendingPlanExtends);
router.post("/extend/approve", authenticate, accessControl(MOD, "authorize"), approvePlanExtend);
router.post("/extend/reject", authenticate, accessControl(MOD, "authorize"), rejectPlanExtend);

/** Calendar shifts (Settings) + machine/shift operator (light). */
router.post("/shifts", authenticate, accessControl(MOD, "view"), getPlanningShifts);
router.post("/shift-op/get", authenticate, accessControl(MOD, "view"), getPlanningShiftOp);

/**
 * Manpower mutate — module action required (add/edit/delete).
 * Special calendar_mp_today only unlocks **today** (date gate in service); does not replace CRUD.
 */
router.post("/shift-op/save", authenticate, accessControl(MOD, "add"), savePlanningShiftOp);
router.post("/shift-op/update", authenticate, accessControl(MOD, "edit"), updatePlanningShiftOp);
router.post("/shift-op/delete", authenticate, accessControl(MOD, "delete"), deletePlanningShiftOp);
router.post("/employees/helper", authenticate, accessControl(MOD, "view"), getPlanningEmployeesHelper);

export default router;
