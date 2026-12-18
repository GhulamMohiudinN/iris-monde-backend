const express = require("express");
const httpStatus = require("http-status");
const multer = require("multer");
const auth = require("../../middlewares/auth");
const { isSuperAdmin, isPlatformOwner } = require("../../middlewares/auth");
const { buildFileFilter } = require("../../utils/uploadFilter");
const ctrl = require("./controller");

// KYC papers and request attachments: PDF, Word or a photo/scan, 10 MB each.
const upload = multer({
  // Browsers send file names in UTF-8; the default (latin1) garbles accents and dashes.
  defParamCharset: "utf8",
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 5 },
  fileFilter: buildFileFilter(["pdf", "doc", "docx", "png", "jpg", "jpeg"]),
});
const documents = upload.array("documents", 5);

/** Donor accounts only. A donor belongs to no workspace and reaches nothing else. */
const isDonor = () => (req, res, next) => {
  if (req.user?.userType === "donor") return next();
  return res.status(httpStatus.FORBIDDEN).send({ isSuccess: false, message: "This area is for donor accounts" });
};

const donor = [auth(), isDonor()];
// The company's responsible administrator, as with invoices and contracts.
const company = [auth(), isSuperAdmin()];
const admin = [auth(), isPlatformOwner()];

const router = express.Router();

router
  // Public: a donor or investor applies for an account.
  .post("/donor/signup", ctrl.signupDonor)

  .get("/donor/me", ...donor, ctrl.donorMe)
  .patch("/donor/me", ...donor, ctrl.updateDonorMe)
  .post("/donor/kyc", ...donor, documents, ctrl.donorKyc)
  .get("/donor/kyc/documents/:docId", ...donor, ctrl.donorKycDocument)
  .get("/donor/requests", ...donor, ctrl.donorRequests)
  .post("/donor/requests/:requestId/reply", ...donor, ctrl.donorReply)
  .get("/donor/requests/:requestId/documents/:docId", ...donor, ctrl.donorRequestDocument)

  .get("/company/verification", ...company, ctrl.companyVerification)
  .post("/company/verification", ...company, documents, ctrl.companyKyc)
  .get("/company/verification/documents/:docId", ...company, ctrl.companyKycDocument)
  .post("/company/matches", ...company, ctrl.companyMatches)
  .get("/company/requests", ...company, ctrl.companyRequests)
  .post("/company/requests", ...company, documents, ctrl.createRequest)
  .get("/company/requests/:requestId/documents/:docId", ...company, ctrl.companyRequestDocument)

  .get("/admin/overview", ...admin, ctrl.adminOverview)
  .get("/admin/requests", ...admin, ctrl.adminRequests)
  .get("/admin/requests/:requestId/matches", ...admin, ctrl.adminRequestMatches)
  .post("/admin/requests/:requestId/decision", ...admin, ctrl.adminDecideRequest)
  .post("/admin/requests/:requestId/replies/:donorId/:index", ...admin, ctrl.adminDecideReply)
  .get("/admin/donors", ...admin, ctrl.adminDonors)
  .post("/admin/donors/invite", ...admin, ctrl.adminInviteDonor)
  .post("/admin/donors/:donorId/resend-invitation", ...admin, ctrl.adminResendDonorInvite)
  .post("/admin/donors/:donorId/kyc", ...admin, ctrl.adminDonorKyc)
  .post("/admin/donors/:donorId/suspend", ...admin, ctrl.adminDonorSuspend)
  .get("/admin/companies", ...admin, ctrl.adminCompanies)
  .post("/admin/companies/:workspaceId/kyc", ...admin, ctrl.adminCompanyKyc)
  .get("/admin/documents/:kind/:id/:docId", ...admin, ctrl.adminDocument)
  .get("/admin/settings", ...admin, ctrl.adminSettings)
  .patch("/admin/settings", ...admin, ctrl.adminUpdateSettings);

module.exports = router;
