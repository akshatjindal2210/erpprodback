/**
 * GET /api/production/entry/route-card/:jcId — HTTP only.
 * Data and print: services/routeCard.service.js
 */
import { auditUserName } from "../../../../core/lib/utils/auth/approval.js";
import { getPrintedRouteCard } from "../services/routeCard.service.js";

export async function getRouteCard(req, res) {
  try {
    const data = await getPrintedRouteCard(req.params.jcId, auditUserName(req));
    return res.json({ success: true, ...data });
  } catch (err) {
    const status = err.status || err.statusCode || 500;
    if (status === 500) console.error("getRouteCard:", err);
    return res.status(status).json({
      success: false,
      message: status === 500 ? "Could not build the root card." : err.message,
    });
  }
}
