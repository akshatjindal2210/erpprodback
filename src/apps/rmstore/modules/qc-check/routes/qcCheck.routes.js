import express from "express";
import { getQcChecks, getQcCheckById, prepareQcCheck, submitQcCheck, approveQcCheck, reopenQcCheck, deleteQcCheck, saveQcExtraSpecs } from "../controllers/qcCheck.controller.js";
import { authenticate } from "../../../lib/middleware/auth.js";
import { accessControl } from "../../../../core/lib/middleware/accessControl.js";
import { docUpload } from "../../../../../lib/documents/index.js";
import { helperAccess } from "../../../lib/config/views/helperViews.js";

const router = express.Router();
const MODULE = "rm_qc_check";

router.post("/list", authenticate, accessControl(MODULE, "view"), getQcChecks);
router.post("/get", authenticate, accessControl(MODULE, "view"), getQcCheckById);
router.post("/prepare", authenticate, accessControl(MODULE, "view"), prepareQcCheck);
router.post("/submit", authenticate, accessControl(MODULE, ["add", "edit"]), docUpload(MODULE).any(), submitQcCheck);
router.post("/approve", authenticate, accessControl(MODULE, "authorize"), docUpload(MODULE).any(), approveQcCheck);
router.post("/reopen", authenticate, accessControl(MODULE, "edit"), reopenQcCheck);
router.post("/delete", authenticate, accessControl(MODULE, "delete"), deleteQcCheck);
router.post("/extra-specs", authenticate, accessControl(MODULE, "view"), docUpload(MODULE).any(), saveQcExtraSpecs);

router.post("/helper", authenticate, helperAccess("qcCheck"), getQcCheckById);

export default router;
