/**
 * Production Entry routes — /api/production/entry
 * ACL module: production_entry
 */
import express from "express";
import { authenticate } from "../../../../core/lib/middleware/auth.js";
import { accessControl } from "../../../../core/lib/middleware/accessControl.js";
import { getPlanningEmployeesHelper, getPlanningShiftOp, getPlanningShifts } from "../../plan/controllers/plan.controller.js";
import { approveProductionEntry, createProductionEntry, deleteProductionEntry, getProductionEntry, getProductionEntryIndustry40Qty, getProductionEntryInputSettings, getProductionEntryJcPlan, listProductionEntries,
  listProductionEntryBinOptions, listProductionEntryBins, listProductionEntryCoilOptions, listProductionEntryJcsByMachine, listProductionEntryLinkedBins, listProductionEntryRunningJcs, scanProductionEntryBin, 
  scanProductionEntryCoil, updateProductionEntry,
} from "../controllers/entry.controller.js";
import { getRouteCard, scanRouteCard } from "../controllers/routeCard.controller.js";

const router = express.Router();
const MOD = "production_entry";

router.get("/route-card/:jcId", authenticate, accessControl(MOD, "view"), getRouteCard);
router.post("/route-card/scan", authenticate, accessControl(MOD, "view"), scanRouteCard);
router.post("/list", authenticate, accessControl(MOD, "view"), listProductionEntries);
router.post("/get", authenticate, accessControl(MOD, "view"), getProductionEntry);

router.post("/shifts", authenticate, accessControl(MOD, "view"), getPlanningShifts);
router.post("/shift-ops", authenticate, accessControl(MOD, "view"), getPlanningShiftOp);
router.post("/employees", authenticate, accessControl(MOD, "view"), getPlanningEmployeesHelper);
router.post("/jc-plan", authenticate, accessControl(MOD, "view"), getProductionEntryJcPlan);
router.post("/jcs-running", authenticate, accessControl(MOD, "view"), listProductionEntryRunningJcs);
router.post("/jcs-by-machine", authenticate, accessControl(MOD, "view"), listProductionEntryJcsByMachine);

router.post("/bin-scan", authenticate, accessControl(MOD, "view"), scanProductionEntryBin);
router.post("/linked-bins", authenticate, accessControl(MOD, "view"), listProductionEntryLinkedBins);
router.post("/bin-options", authenticate, accessControl(MOD, "view"), listProductionEntryBinOptions);
router.post("/input-settings", authenticate, accessControl(MOD, "view"), getProductionEntryInputSettings);
router.post("/coil-options", authenticate, accessControl(MOD, "view"), listProductionEntryCoilOptions);
router.post("/coil-scan", authenticate, accessControl(MOD, "view"), scanProductionEntryCoil);
router.post("/bins", authenticate, accessControl(MOD, "view"), listProductionEntryBins);
router.post("/i4qty", authenticate, accessControl(MOD, "view"), getProductionEntryIndustry40Qty);

router.post("/create", authenticate, accessControl(MOD, "add"), createProductionEntry);
router.post("/update", authenticate, accessControl(MOD, "edit"), updateProductionEntry);
router.post("/approve", authenticate, accessControl(MOD, "edit"), approveProductionEntry);
router.post("/delete", authenticate, accessControl(MOD, "delete"), deleteProductionEntry);

export default router;
