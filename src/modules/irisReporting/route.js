const express = require("express");
const multer  = require("multer");
const auth    = require("../../middlewares/auth");
const { isSuperAdmin } = require("../../middlewares/auth");
const { buildFileFilter } = require("../../utils/uploadFilter");
const ctrl    = require("./controller");

const router = express.Router();

const upload = multer({
  // Browsers send file names in UTF-8; the default (latin1) garbles accents and dashes.
  defParamCharset: "utf8",
  storage: multer.memoryStorage(),
  limits:  { fileSize: 10 * 1024 * 1024 }, // 10 MB
  // Mirrors the `accept` list on the evidence-upload input in the UI.
  fileFilter: buildFileFilter([
    "pdf", "doc", "docx", "xls", "xlsx", "png", "jpg", "jpeg", "zip", "csv",
  ]),
});

// All IRIS routes require valid JWT + admin userType
const guard = [auth(), isSuperAdmin()];

// Cron-triggered routes have no logged-in user — guarded by a shared secret
// (CRON_SECRET env var) instead. Vercel Cron sends it as a Bearer token
// automatically once that env var is set on the project.
const verifyCronSecret = (req, res, next) => {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    if (process.env.NODE_ENV === "production") {
      return res.status(500).json({ success: false, message: "CRON_SECRET not configured" });
    }
    return next(); // dev convenience — allow unauthenticated local testing
  }
  if (req.headers.authorization !== `Bearer ${secret}`) {
    return res.status(401).json({ success: false, message: "Unauthorized" });
  }
  next();
};

router
  // Overview + report pack
  .get("/overview",     ...guard, ctrl.getOverview)
  .get("/report-pack",  ...guard, ctrl.getReportPack)

  // Legislation library — pre-loaded FMA/SD/AASB references
  .get("/legislation-library", ...guard, ctrl.getLegislationLibrary)

  // Where the company operates — decides which obligations apply
  .get("/location", ...guard, ctrl.getLocation)
  .put("/location", ...guard, ctrl.setLocation)

  // Obligation CRUD
  .post("/requirements",                      ...guard, ctrl.createRequirement)
  .patch("/requirements/:requirementId",      ...guard, ctrl.updateRequirement)
  .delete("/requirements/:requirementId",     ...guard, ctrl.deleteRequirement)

  // Bulk import obligations from the legislation library
  .post("/requirements/bulk-import",          ...guard, ctrl.bulkImportFromLibrary)

  // Dry-run validation
  .post("/requirements/validate",                          ...guard, ctrl.validateRequirement)
  .post("/requirements/:requirementId/validate",           ...guard, ctrl.validateRequirement)

  // Approval workflow
  .patch("/requirements/:requirementId/steps/:stepId/decision", ...guard, ctrl.decideApprovalStep)

  // Comments
  .post("/requirements/:requirementId/comments",              ...guard, ctrl.addComment)
  .delete("/requirements/:requirementId/comments/:commentId", ...guard, ctrl.deleteComment)

  // Evidence files
  .post("/requirements/:requirementId/files",             ...guard, upload.single("file"), ctrl.uploadEvidenceFile)
  .get("/requirements/:requirementId/files/:fileId",      ...guard, ctrl.downloadEvidenceFile)
  .delete("/requirements/:requirementId/files/:fileId",   ...guard, ctrl.deleteEvidenceFile)

  // Due-date reminder emails — called by Vercel Cron, not a logged-in user
  .get("/cron/due-date-reminders", verifyCronSecret, ctrl.sendDueDateReminders);

module.exports = router;
