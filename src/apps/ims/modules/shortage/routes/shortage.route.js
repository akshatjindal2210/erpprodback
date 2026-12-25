import express from "express";
import { getShortages, getShortageById, createShortage, updateShortage, deleteShortage, bulkCreateShortages, previewBulkShortages, createPackingDeviation, autoPackingDeviation, getShortageMasterList, getShortagePrimeList, rejectShortage, completeShortages } from "../controllers/shortage.controller.js";
import { authenticate, authorize } from "../../../lib/middleware/auth.js";
import { accessControl } from "../../../../core/lib/middleware/accessControl.js";

const router = express.Router();
const MOD = "shortage";

router.post("/list", authenticate, accessControl(MOD, "view"), getShortages);
router.post("/master-list", authenticate, accessControl(MOD, "view"), getShortageMasterList);
router.post("/prime-list", authenticate, accessControl(MOD, "view"), getShortagePrimeList);
router.post("/get", authenticate, accessControl(MOD, "view"), getShortageById);
router.post("/create", authenticate, accessControl(MOD, "add"), createShortage);
router.post("/update", authenticate, accessControl(MOD, ["edit", "authorize"]), updateShortage);
router.post("/delete", authenticate, accessControl(MOD, "delete"), deleteShortage);
router.post("/reject", authenticate, accessControl(MOD, "authorize"), rejectShortage);
router.post("/complete", authenticate, accessControl(MOD, "authorize"), completeShortages);
router.post("/bulk-preview", authenticate, authorize("super_admin"), previewBulkShortages);
router.post("/bulk", authenticate, authorize("super_admin"), bulkCreateShortages);
router.post("/packing-deviation", authenticate, accessControl("packing_entry", ["view", "add", "edit"]), createPackingDeviation);
router.post("/auto-packing-deviation", authenticate, accessControl("packing_entry", ["view", "add", "edit"]), autoPackingDeviation);

export default router;
