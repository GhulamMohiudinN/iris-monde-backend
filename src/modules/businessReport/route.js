const express = require("express");
const auth = require("../../middlewares/auth");
const { isSuperAdmin } = require("../../middlewares/auth");
const ctrl = require("./controller");

// Workspace admins only: these reports show money and contract details.
const guard = [auth(), isSuperAdmin()];

const router = express.Router();

router
  .get("/", ...guard, ctrl.getReport)
  .get("/export", ...guard, ctrl.exportReport);

module.exports = router;
