import express from "express";
import { authenticate } from "../../../../core/lib/middleware/auth.js";
import { accessControlAny } from "../../../../core/lib/middleware/accessControl.js";
import { approvePlanExtend, deletePendingPlanExtend, deletePlanningLine, getPendingPlanExtends, getPlanningEmployeesHelper, getPlanningLine, getPlanningShiftOp, getPlanningShifts, getPlanningTable,
  getPlanLog, getMpLog, rejectPlanExtend, reorderPlanningQueue, requestPlanExtend, printRootCardStickers, savePlanningShiftOp, updatePendingPlanExtend, updatePlanningShiftOp, deletePlanningShiftOp, updatePlanningLine,
} from "../controllers/plan.controller.js";

const router = express.Router();
/** Sequence · Manpower · Table */
const PLAN_MODS = ["production_sequence", "production_manpower", "production_table"];
/** Merge flags so Edit on Table and Add on Sequence both count. One flag does not grant the others. */
const planGate = (actions) =>
  accessControlAny(
    PLAN_MODS.map((moduleName) => ({ moduleName, actions })),
    { merge: true }
  );

/** Board / Calendar / Table — all read/write prod_plan (not prod_jc). */
router.post("/table", authenticate, planGate("view"), getPlanningTable);
router.post("/get", authenticate, planGate("view"), getPlanningLine);

/** Status: Start/Complete → Add · Hold → Edit · machine move → Edit (service enforces). */
router.post("/update", authenticate, planGate(["add", "edit"]), updatePlanningLine);
router.post("/reorder", authenticate, planGate("edit"), reorderPlanningQueue);
router.post("/delete", authenticate, planGate("delete"), deletePlanningLine);
router.post("/log", authenticate, planGate("view"), getPlanLog);
router.post("/mp-log", authenticate, planGate("view"), getMpLog);

/** Extend hours: Edit request → pending (or approve-on-save) → Authorize approve/reject. */
router.post("/extend", authenticate, planGate("edit"), requestPlanExtend);
router.post("/extend/pending", authenticate, planGate("view"), getPendingPlanExtends);
router.post("/extend/approve", authenticate, planGate("authorize"), approvePlanExtend);
router.post("/extend/reject", authenticate, planGate("authorize"), rejectPlanExtend);
router.post("/extend/update", authenticate, planGate("edit"), updatePendingPlanExtend);
router.post("/extend/delete", authenticate, planGate("delete"), deletePendingPlanExtend);

/** Calendar shifts (Settings) + machine/shift operator (light). */
router.post("/shifts", authenticate, planGate("view"), getPlanningShifts);
router.post("/shift-op/get", authenticate, planGate("view"), getPlanningShiftOp);

/**
 * Manpower mutate — module action required (add/edit/delete).
 * Special calendar_mp_today only unlocks **today** (date gate in service); does not replace CRUD.
 */
router.post("/shift-op/save", authenticate, planGate("add"), savePlanningShiftOp);
router.post("/shift-op/update", authenticate, planGate("edit"), updatePlanningShiftOp);
router.post("/shift-op/delete", authenticate, planGate("delete"), deletePlanningShiftOp);
router.post("/employees/helper", authenticate, planGate("view"), getPlanningEmployeesHelper);

/** ROOT CARD stickers — backend builds HTML + QR. */
router.post("/root-card/print", authenticate, planGate("view"), printRootCardStickers);

export default router;
