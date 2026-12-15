import { Router } from "express";
import { authenticate } from "../../../../core/lib/middleware/auth.js";
import { accessControl } from "../../../../core/lib/middleware/accessControl.js";
import { docUpload } from "../../../../../lib/documents/index.js";
import { listApplications, getApplication, createApplication, updateApplication, changeStage, deleteApplication, scheduleInterview, submitFeedback } from "../controllers/recruitment.controller.js";

const router = Router();
const MODULE = "hrms_job_application";

router.post("/list", authenticate, accessControl(MODULE, "view"), listApplications);
router.post("/get", authenticate, accessControl(MODULE, "view"), getApplication);
router.post("/create", authenticate, accessControl(MODULE, "add"), docUpload(MODULE).any(), createApplication);
router.post("/update", authenticate, accessControl(MODULE, "edit"), updateApplication);
router.post("/stage", authenticate, accessControl(MODULE, "edit"), changeStage);
router.post("/delete", authenticate, accessControl(MODULE, "delete"), deleteApplication);
router.post("/interviews/schedule", authenticate, accessControl(MODULE, "edit"), scheduleInterview);
router.post("/interviews/feedback", authenticate, accessControl(MODULE, "view"), submitFeedback);

export default router;
