import express from "express";
import {
  acceptShortage, completeScheduleById, deleteScheduleById, getNewShortage, getScheduleActivity,
  getSchedules, rejectShortage, resetShortage, saveScheduleById,
} from "../controllers/schedule.controller.js";
import { authenticate } from "../../../../core/lib/middleware/auth.js";
import { accessControl } from "../../../../core/lib/middleware/accessControl.js";

/** Purchase → BOP Shortage (Register / Pending Shortage). Permission module purchase_bop_shortage. */
const router = express.Router();
const MOD = "purchase_bop_shortage";

router.post("/new-shortage", authenticate, accessControl(MOD, "view"), getNewShortage);
router.post("/accept", authenticate, accessControl(MOD, "authorize"), acceptShortage);
router.post("/reject", authenticate, accessControl(MOD, "authorize"), rejectShortage);
router.post("/reset", authenticate, accessControl(MOD, "authorize"), resetShortage);
router.post("/list", authenticate, accessControl(MOD, "view"), getSchedules);
router.post("/activity", authenticate, accessControl(MOD, "view"), getScheduleActivity);
router.post("/save", authenticate, accessControl(MOD, ["add", "edit"]), saveScheduleById);
router.post("/complete", authenticate, accessControl(MOD, "authorize"), completeScheduleById);
router.post("/delete", authenticate, accessControl(MOD, "delete"), deleteScheduleById);

export default router;
