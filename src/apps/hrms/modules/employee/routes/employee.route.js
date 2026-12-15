import { Router } from "express";
import { authenticate } from "../../../../core/lib/middleware/auth.js";
import { accessControl } from "../../../../core/lib/middleware/accessControl.js";
import { helperAccess } from "../../../lib/config/views/employeeHelperViews.js";
import { startMachineRefresh } from "../services/employee.service.js";
import { deactivateEmployeeOnMachine, getEmployeePhoto, getEmployeesHelper, getEmployee, listEmployees, syncEmployees, updateEmployeeOnMachine } from "../controllers/employee.controller.js";

const router = Router();

// Machine snapshot: pulled at server start, then every 2 min in the background (and on Sync).
startMachineRefresh();

router.post("/list", authenticate, accessControl("hrms_employee", "view"), listEmployees);
router.post("/sync", authenticate, accessControl("hrms_employee", "view"), syncEmployees);
router.post("/get", authenticate, accessControl("hrms_employee", "view"), getEmployee);
router.get("/photo", authenticate, accessControl("hrms_employee", "view"), getEmployeePhoto);
router.post("/machine/update", authenticate, accessControl("hrms_employee", "add"), updateEmployeeOnMachine);
router.post("/machine/deactivate", authenticate, accessControl("hrms_employee", "add"), deactivateEmployeeOnMachine);
router.post("/helper", authenticate, helperAccess("employees"), getEmployeesHelper);

export default router;
