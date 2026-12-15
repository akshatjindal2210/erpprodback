import * as Service from "../services/recruitment.service.js";
import { createHrmsActivityLogger } from "../../../lib/utils/activity/logHrmsActivity.js";

/** Activity log for every write (named action + docno); detailed history stays in hrms_job_comment. */
const logRecruit = createHrmsActivityLogger("hrms_job_opening");
const logApp = createHrmsActivityLogger("hrms_job_application");
const docnoOf = (req) => Number(req.body?.docno) || null;

function sendError(res, err, where) {
  if (err.status) {
    const body = { success: false, message: err.message };
    if (err.field) body.field = err.field;
    return res.status(err.status).json(body);
  }
  console.error(`[HRMS] recruitment ${where}:`, err);
  return res.status(500).json({ success: false, message: "Server error." });
}

export async function listJobs(req, res) {
  try {
    const rows = await Service.listJobs(Service.accessOf(req), req.body?.filters || {});
    return res.json({ success: true, data: rows, total: rows.length });
  } catch (err) {
    return sendError(res, err, "listJobs");
  }
}

export async function listJobsForApplications(req, res) {
  try {
    const rows = await Service.listJobsForApplications(Service.accessOf(req));
    return res.json({ success: true, data: rows, total: rows.length });
  } catch (err) {
    return sendError(res, err, "listJobsForApplications");
  }
}

export async function getJob(req, res) {
  try {
    const data = await Service.getJobDetail(Service.accessOf(req), req.body?.docno);
    return res.json({ success: true, data });
  } catch (err) {
    return sendError(res, err, "getJob");
  }
}

export async function createJob(req, res) {
  try {
    const docno = await Service.createJob(Service.accessOf(req), req.body || {}, req.files || []);
    logRecruit(req, "create", docno, { record: "job", title: req.body?.title, cloned_from: Number(req.body?.clonefrom) || null });
    return res.json({ success: true, message: "Job saved and sent for approval.", data: { docno } });
  } catch (err) {
    return sendError(res, err, "createJob");
  }
}

export async function updateJob(req, res) {
  try {
    await Service.updateJob(Service.accessOf(req), req.body?.docno, req.body || {}, req.files || []);
    logRecruit(req, "update", docnoOf(req), { record: "job", title: req.body?.title });
    return res.json({ success: true, message: "Job updated." });
  } catch (err) {
    return sendError(res, err, "updateJob");
  }
}

export async function approveJob(req, res) {
  try {
    await Service.approveJob(Service.accessOf(req), req.body?.docno, req.body || {});
    logRecruit(req, req.body?.action === "approve" ? "approve" : "reject", docnoOf(req), { record: "job", remark: req.body?.remark || null });
    return res.json({ success: true, message: req.body?.action === "reject" ? "Job rejected." : "Job approved and published." });
  } catch (err) {
    return sendError(res, err, "approveJob");
  }
}

export async function closeJob(req, res) {
  try {
    await Service.closeJob(Service.accessOf(req), req.body?.docno, req.body || {});
    logRecruit(req, "close", docnoOf(req), { record: "job", remark: req.body?.remark || null });
    return res.json({ success: true, message: "Job closed." });
  } catch (err) {
    return sendError(res, err, "closeJob");
  }
}

export async function cloneJob(req, res) {
  try {
    const docno = await Service.cloneJob(Service.accessOf(req), req.body?.docno);
    logRecruit(req, "create", docno, { record: "job", cloned_from: docnoOf(req) });
    return res.json({ success: true, message: "Job cloned and sent for approval.", data: { docno } });
  } catch (err) {
    return sendError(res, err, "cloneJob");
  }
}

export async function deleteJob(req, res) {
  try {
    await Service.deleteJob(Service.accessOf(req), req.body?.docno);
    logRecruit(req, "delete", docnoOf(req), { record: "job" });
    return res.json({ success: true, message: "Job deleted." });
  } catch (err) {
    return sendError(res, err, "deleteJob");
  }
}

export async function reopenJob(req, res) {
  try {
    await Service.reopenJob(Service.accessOf(req), req.body?.docno, req.body || {});
    logRecruit(req, "reopen", docnoOf(req), { record: "job", remark: req.body?.remark || null });
    return res.json({ success: true, message: "Job reopened." });
  } catch (err) {
    return sendError(res, err, "reopenJob");
  }
}

export async function getAppThread(req, res) {
  try {
    const data = await Service.getAppThread(Service.accessOf(req), req.body || {});
    return res.json({ success: true, data });
  } catch (err) {
    return sendError(res, err, "getAppThread");
  }
}

export async function addChat(req, res) {
  try {
    const data = await Service.addChat(Service.accessOf(req), req.body || {}, req.files || []);
    const appdocno = Number(req.body?.appdocno) || null;
    logRecruit(req, "create", Number(req.body?.jobdocno) || null, {
      record: appdocno ? "application_discussion" : "job_discussion", appdocno, files: (req.files || []).length,
    });
    return res.json({ success: true, data });
  } catch (err) {
    return sendError(res, err, "addChat");
  }
}

export async function deleteChat(req, res) {
  try {
    const data = await Service.deleteChat(Service.accessOf(req), req.body || {});
    logRecruit(req, "delete", docnoOf(req), { record: "job_discussion_message" });
    return res.json({ success: true, data });
  } catch (err) {
    return sendError(res, err, "deleteChat");
  }
}

export async function updateApplication(req, res) {
  try {
    await Service.updateApplication(Service.accessOf(req), req.body?.docno, req.body || {});
    logApp(req, "update", docnoOf(req), { record: "application", name: req.body?.name });
    return res.json({ success: true, message: "Application updated." });
  } catch (err) {
    return sendError(res, err, "updateApplication");
  }
}

export async function deleteApplication(req, res) {
  try {
    await Service.deleteApplication(Service.accessOf(req), req.body?.docno, req.body || {});
    logApp(req, "delete", docnoOf(req), { record: "application", reason: req.body?.reason || null });
    return res.json({ success: true, message: "Application deleted." });
  } catch (err) {
    return sendError(res, err, "deleteApplication");
  }
}

export async function listApplications(req, res) {
  try {
    const rows = await Service.listApplications(Service.accessOf(req), req.body?.filters || {});
    return res.json({ success: true, data: rows, total: rows.length });
  } catch (err) {
    return sendError(res, err, "listApplications");
  }
}

export async function getApplication(req, res) {
  try {
    const data = await Service.getApplicationDetail(Service.accessOf(req), req.body?.docno);
    return res.json({ success: true, data });
  } catch (err) {
    return sendError(res, err, "getApplication");
  }
}

export async function createApplication(req, res) {
  try {
    const docno = await Service.createApplication(Service.accessOf(req), req.body || {}, req.files || []);
    logApp(req, "create", docno, { record: "application", job: Number(req.body?.jobdocno) || null, name: req.body?.name });
    return res.json({ success: true, message: "Candidate added.", data: { docno } });
  } catch (err) {
    return sendError(res, err, "createApplication");
  }
}

export async function changeStage(req, res) {
  try {
    await Service.changeStage(Service.accessOf(req), req.body?.docno, req.body || {});
    logApp(req, "update", docnoOf(req), { record: "application", stage: req.body?.stage, reason: req.body?.reason || null });
    return res.json({ success: true, message: "Stage updated." });
  } catch (err) {
    return sendError(res, err, "changeStage");
  }
}

export async function scheduleInterview(req, res) {
  try {
    await Service.scheduleInterview(Service.accessOf(req), req.body || {});
    logApp(req, "create", Number(req.body?.appdocno) || null, { record: "interview", mode: req.body?.mode, interviewer: req.body?.interviewer });
    return res.json({ success: true, message: "Interview scheduled." });
  } catch (err) {
    return sendError(res, err, "scheduleInterview");
  }
}

export async function submitFeedback(req, res) {
  try {
    await Service.submitFeedback(Service.accessOf(req), req.body || {});
    logApp(req, "update", docnoOf(req), { record: "interview_feedback", result: req.body?.result, rating: req.body?.rating });
    return res.json({ success: true, message: "Feedback saved." });
  } catch (err) {
    return sendError(res, err, "submitFeedback");
  }
}

export async function getMasters(req, res) {
  try {
    return res.json({ success: true, data: await Service.getMasters() });
  } catch (err) {
    return sendError(res, err, "getMasters");
  }
}

export async function listPublicJobs(req, res) {
  try {
    return res.json({ success: true, data: await Service.listPublicJobs() });
  } catch (err) {
    return sendError(res, err, "listPublicJobs");
  }
}

export async function getPublicJob(req, res) {
  try {
    return res.json({ success: true, data: await Service.getPublicJob(req.params.slug) });
  } catch (err) {
    return sendError(res, err, "getPublicJob");
  }
}

export async function applyPublic(req, res) {
  try {
    const result = await Service.applyPublic(req.params.slug, req.body || {}, req.files || []);
    // Public response: application number only (no internal docno).
    const appno = result?.appno ?? null;
    return res.json({ success: true, message: "Application submitted. Thank you!", data: { appno } });
  } catch (err) {
    return sendError(res, err, "applyPublic");
  }
}
