import { Router } from "express";
import masterRoutes from "../modules/master/routes/master.routes.js";
import shortageRoutes from "../modules/shortage/routes/shortage.route.js";
import scheduleRoutes from "../modules/schedule/routes/schedule.route.js";

const router = Router();

router.use("/master", masterRoutes);
router.use("/shortage", shortageRoutes);
router.use("/schedule", scheduleRoutes);

export default router;
