import { Router } from "express";
import { applyPublic, getPublicJob, listPublicJobs } from "../controllers/recruitment.controller.js";
import { publicApplyBodyGuard, publicApplyLimit, publicSlugGuard } from "../middleware/recruitmentRateLimit.js";
import { docUpload } from "../../../../../lib/documents/index.js";

/** Public careers pages (no login). */
const router = Router();

router.get("/", listPublicJobs);
router.get("/:slug", publicSlugGuard, getPublicJob);
// Slug format → rate limit → body size / type → upload; the service then checks each file's bytes.
router.post("/:slug/apply", publicSlugGuard, publicApplyLimit, publicApplyBodyGuard, docUpload("hrms_job_application").any(), applyPublic);

export default router;
