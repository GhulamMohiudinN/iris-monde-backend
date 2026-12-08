const express = require("express");
const auth = require("../../middlewares/auth");
const { isSuperAdmin } = require("../../middlewares/auth");
const ctrl = require("./controller");

const router = express.Router();

// Admin only, like invoices and contracts: donor contacts and amounts are
// commercially sensitive.
const guard = [auth(), isSuperAdmin()];

router
  .get("/donors", ...guard, ctrl.listDonors)
  .post("/donors", ...guard, ctrl.createDonor)
  .patch("/donors/:donorId", ...guard, ctrl.updateDonor)
  .delete("/donors/:donorId", ...guard, ctrl.deleteDonor)

  .get("/needs", ...guard, ctrl.listNeeds)
  .post("/needs", ...guard, ctrl.createNeed)
  .patch("/needs/:needId", ...guard, ctrl.updateNeed)
  .delete("/needs/:needId", ...guard, ctrl.deleteNeed)
  .get("/needs/:needId/matches", ...guard, ctrl.matchesForNeed);

module.exports = router;
