/**
 * GET /api/production/entry/route-card/:jcId — HTTP only.
 * Data and print: services/routeCard.service.js
 */
import { auditUserName } from "../../../../core/lib/utils/auth/approval.js";
import { getPrintedRouteCard, scanRootCard } from "../services/routeCard.service.js";

export async function getRouteCard(req, res) {
  try {
    const entryDocno = req.query?.docno ?? req.query?.entry_docno ?? null;
    // Production Entry print → show Qty. Machine/bin scan uses scanRouteCard (no qty).
    const data = await getPrintedRouteCard(req.params.jcId, auditUserName(req), { entryDocno, includeQty: true });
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

/**
 * POST /api/production/entry/route-card/scan
 * Body: { code } raw scan (root card / machine / bin / RM coil), or { jc } picked from a machine's list.
 */
export async function scanRouteCard(req, res) {
  try {
    const data = await scanRootCard(req.body || {}, auditUserName(req));
    return res.json({ success: true, ...data });
  } catch (err) {
    const status = err.status || err.statusCode || 500;
    if (status === 500) console.error("scanRouteCard:", err);
    return res.status(status).json({
      success: false,
      message: status === 500 ? "Could not open the root card." : err.message,
    });
  }
}
