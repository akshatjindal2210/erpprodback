/**
 * Production app routes — mounted at `/api/production`.
 *
 * | Prefix    | Module              | Tables        |
 * |-----------|---------------------|---------------|
 * | `/jc`     | Maintain Job Card   | mjcnew, prod_jc |
 * | `/plan`   | Production Planning | prod_plan     |
 * | `/master` | Production masters  | (ERP helpers) |
 * | `/shortage`, `/tooling` | Shortage & tooling queues | ims_shortage, prod_jc |
 */
import { Router } from "express";
import masterRoutes from "../modules/master/routes/master.routes.js";
import shortageRoutes from "../modules/shortage/routes/shortage.route.js";
import toolingRoutes from "../modules/tooling/routes/tooling.route.js";
import jcRoutes from "../modules/jc/routes/jc.route.js";
import planRoutes from "../modules/plan/routes/plan.route.js";
import entryRoutes from "../modules/entry/routes/entry.route.js";
import binRoutes from "../modules/bin/routes/binMaster.routes.js";
import binManageRoutes from "../modules/bin-manage/routes/binManage.route.js";
import locationRoutes from "../modules/location/routes/productionLocationMaster.routes.js";

const router = Router();

router.use("/master", masterRoutes);
router.use("/locations", locationRoutes);
router.use("/shortage", shortageRoutes);
router.use("/tooling", toolingRoutes);
router.use("/jc", jcRoutes);
router.use("/plan", planRoutes);
router.use("/entry", entryRoutes);
router.use("/bins", binRoutes);
router.use("/bin-manage", binManageRoutes);

export default router;
