const httpStatus = require("http-status");
const catchAsync = require("../../utils/catchAsync");
const svc = require("./service");

const workspaceId = (req) => req.user?.workspaceId || req.user?.workspace?._id;
const ok = (res, body, status = httpStatus.OK) => res.status(status).json({ success: true, ...body });

module.exports = {
  // ── Donor ──────────────────────────────────────────────────────────────────
  signupDonor: catchAsync(async (req, res) => ok(res, await svc.signupDonor(req.body), httpStatus.CREATED)),
  donorMe: catchAsync(async (req, res) => ok(res, { profile: await svc.getDonorMe(req.user._id) })),
  updateDonorMe: catchAsync(async (req, res) => ok(res, { profile: await svc.updateDonorMe(req.user._id, req.body) })),
  donorKyc: catchAsync(async (req, res) => ok(res, { profile: await svc.submitDonorKyc(req.user._id, req.files) })),
  donorKycDocument: catchAsync(async (req, res) => ok(res, { links: await svc.donorKycDocumentLinks(req.user._id, req.params.docId) })),
  donorRequests: catchAsync(async (req, res) => ok(res, { requests: await svc.listDonorRequests(req.user._id) })),
  donorReply: catchAsync(async (req, res) => ok(res, { request: await svc.donorReply(req.user._id, req.params.requestId, req.body) })),
  donorRequestDocument: catchAsync(async (req, res) =>
    ok(res, { links: await svc.donorDocumentLinks(req.user._id, req.params.requestId, req.params.docId) })),

  // ── Company ────────────────────────────────────────────────────────────────
  companyVerification: catchAsync(async (req, res) => ok(res, { kyc: await svc.getCompanyVerification(workspaceId(req)) })),
  companyKyc: catchAsync(async (req, res) => ok(res, { kyc: await svc.submitCompanyKyc(workspaceId(req), req.files) })),
  companyKycDocument: catchAsync(async (req, res) => ok(res, { links: await svc.companyKycDocumentLinks(workspaceId(req), req.params.docId) })),
  companyMatches: catchAsync(async (req, res) => ok(res, { donors: await svc.companyMatches(req.body) })),
  companyRequests: catchAsync(async (req, res) => ok(res, { requests: await svc.listCompanyRequests(workspaceId(req)) })),
  createRequest: catchAsync(async (req, res) =>
    ok(res, { request: await svc.createRequest(workspaceId(req), req.user, req.body, req.files) }, httpStatus.CREATED)),
  companyRequestDocument: catchAsync(async (req, res) =>
    ok(res, { links: await svc.companyDocumentLinks(workspaceId(req), req.params.requestId, req.params.docId) })),

  // ── Admin ──────────────────────────────────────────────────────────────────
  adminOverview: catchAsync(async (req, res) => ok(res, await svc.adminOverview())),
  adminRequests: catchAsync(async (req, res) => ok(res, { requests: await svc.adminListRequests(req.query) })),
  adminRequestMatches: catchAsync(async (req, res) => ok(res, { matches: await svc.adminRequestMatches(req.params.requestId) })),
  adminDecideRequest: catchAsync(async (req, res) => {
    await svc.adminDecideRequest(req.params.requestId, req.user, req.body);
    ok(res, {});
  }),
  adminDecideReply: catchAsync(async (req, res) => {
    await svc.adminDecideReply(req.params.requestId, req.params.donorId, req.params.index, req.body);
    ok(res, {});
  }),
  adminDonors: catchAsync(async (req, res) => ok(res, { donors: await svc.adminListDonors() })),
  adminDonorKyc: catchAsync(async (req, res) => {
    await svc.adminDecideDonorKyc(req.params.donorId, req.user, req.body);
    ok(res, {});
  }),
  adminInviteDonor: catchAsync(async (req, res) => ok(res, await svc.adminInviteDonor(req.user, req.body), httpStatus.CREATED)),
  adminResendDonorInvite: catchAsync(async (req, res) => ok(res, await svc.adminResendDonorInvite(req.params.donorId))),
  adminDonorSuspend: catchAsync(async (req, res) => {
    await svc.adminSetDonorSuspended(req.params.donorId, req.body?.suspended);
    ok(res, {});
  }),
  adminCompanies: catchAsync(async (req, res) => ok(res, { companies: await svc.adminListCompanies() })),
  adminCompanyKyc: catchAsync(async (req, res) =>
    ok(res, { kyc: await svc.adminDecideCompanyKyc(req.params.workspaceId, req.user, req.body) })),
  adminDocument: catchAsync(async (req, res) =>
    ok(res, { links: await svc.adminDocumentLinks(req.params.kind, req.params.id, req.params.docId) })),
  adminSettings: catchAsync(async (req, res) => ok(res, { settings: await svc.getSettings() })),
  adminUpdateSettings: catchAsync(async (req, res) => ok(res, { settings: await svc.updateSettings(req.body) })),
};
