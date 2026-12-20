const express = require("express");
const auth    = require("../../middlewares/auth");
const { isSuperAdmin } = require("../../middlewares/auth");
const ctrl    = require("./controller");

const router = express.Router();

const guard = [auth(), isSuperAdmin()];

router
  .post("/send", ...guard, ctrl.sendInvoice)
  .get("/", ...guard, ctrl.listInvoices)
  .patch("/:invoiceId/status", ...guard, ctrl.setInvoiceStatus);

module.exports = router;
