import { accessControl } from "../../../../core/lib/middleware/accessControl.js";

/**
 * Lets another page load Job Openings data with its own permission (body { permission_module, permission_action }).
 * jobs: job list for Job Applications · masters: departments, interviewers, options, limits, suggestions
 */
const OPENING = "hrms_job_opening";
const APPLICATION = "hrms_job_application";

const ALLOWED = {
  jobs: { [APPLICATION]: ["view", "add", "edit"] },
  masters: {
    [OPENING]: ["view", "add", "edit", "authorize"],
    [APPLICATION]: ["view", "add", "edit"],
  },
};

export function jobOpeningHelperAccess(helper) {
  return (req, res, next) => {
    const page = req.body?.permission_module;
    const action = req.body?.permission_action;
    if (!page || !action) {
      return res.status(400).json({ success: false, message: "permission_module and permission_action required" });
    }
    if (!ALLOWED[helper]?.[page]?.includes(action)) {
      return res.status(403).json({ success: false, message: "Not allowed." });
    }
    // The calling page's own permission (super admin passes).
    return accessControl(page, action)(req, res, next);
  };
}
