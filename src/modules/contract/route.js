const express = require("express");
const auth = require("../../middlewares/auth");
const { isSuperAdmin } = require("../../middlewares/auth");
const multer = require("multer");
const { buildFileFilter } = require("../../utils/uploadFilter");
const ctrl = require("./controller");

// The document the recipient reads before signing. PDF or Word only — the
// sign page has to be able to show or hand over whatever arrives here.
const upload = multer({
  // Browsers send file names in UTF-8; the default (latin1) garbles accents and dashes.
  defParamCharset: "utf8",
  storage: multer.memoryStorage(),
  limits:  { fileSize: 10 * 1024 * 1024 }, // 10 MB
  fileFilter: buildFileFilter(["pdf", "doc", "docx"]),
});

const router = express.Router();

const guard = [auth(), isSuperAdmin()];

router
  // Admin only — sender's side. Reading was open to any signed-in member, so
  // an Editor or Viewer could list every contract and download its document.
  .post("/",                  ...guard, upload.single("document"), ctrl.createContract)
  .get("/",                   ...guard, ctrl.listContracts)
  .get("/:contractId",        ...guard, ctrl.getContract)
  .get("/:contractId/document", ...guard, ctrl.getContractDocument)
  .get("/:contractId/signed-copy", ...guard, ctrl.getSignedCopy)
  .patch("/:contractId",      ...guard, upload.single("document"), ctrl.updateContract)
  .delete("/:contractId",     ...guard, ctrl.deleteContract)

  // Public — the signer never logs in, the link token is the authorization
  .get("/public/:token",         ctrl.getPublicContract)
  .get("/public/:token/document", ctrl.getPublicDocument)
  .get("/public/:token/signed-copy", ctrl.getPublicSignedCopy)
  .post("/public/:token/sign",   ctrl.signContract);

module.exports = router;
