import { Router } from "express";
import { authenticate } from "../../../../core/lib/middleware/auth.js";
import { accessControl } from "../../../../core/lib/middleware/accessControl.js";
import { docUpload } from "../../../../../lib/documents/index.js";
import { jobOpeningHelperAccess } from "../../../lib/config/views/jobOpeningHelperViews.js";
import { listJobs, getJob, createJob, cloneJob, updateJob, closeJob, reopenJob, approveJob, deleteJob, addChat, deleteChat, getAppThread, listJobsForApplications, getMasters } from "../controllers/recruitment.controller.js";

const router = Router();
const MODULE = "hrms_job_opening";

router.post("/jobs/list", authenticate, accessControl(MODULE, "view"), listJobs);
router.post("/jobs/get", authenticate, accessControl(MODULE, "view"), getJob);
router.post("/jobs/create", authenticate, accessControl(MODULE, "add"), docUpload("hrms_job").array("attachments", 5), createJob);
router.post("/jobs/clone", authenticate, accessControl(MODULE, "add"), cloneJob);
router.post("/jobs/update", authenticate, accessControl(MODULE, "edit"), docUpload("hrms_job").array("attachments", 5), updateJob);
router.post("/jobs/close", authenticate, accessControl(MODULE, "edit"), closeJob);
router.post("/jobs/reopen", authenticate, accessControl(MODULE, "edit"), reopenJob);
router.post("/jobs/approve", authenticate, accessControl(MODULE, "authorize"), approveJob);
router.post("/jobs/delete", authenticate, accessControl(MODULE, "delete"), deleteJob);
router.post("/jobs/chat/add", authenticate, accessControl(MODULE, "view"), docUpload("hrms_job_comment").array("files", 5), addChat);
router.post("/jobs/chat/app", authenticate, accessControl(MODULE, "view"), getAppThread);
router.post("/jobs/chat/delete",authenticate, accessControl(MODULE, "view"), deleteChat);
router.post("/helper/jobs", authenticate, jobOpeningHelperAccess("jobs"), listJobsForApplications);
router.post("/helper/masters", authenticate, jobOpeningHelperAccess("masters"), getMasters);

export default router;
