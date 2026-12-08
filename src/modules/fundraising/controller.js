const httpStatus = require("http-status");
const catchAsync = require("../../utils/catchAsync");
const svc = require("./service");

const workspaceId = (req) => req.user?.workspaceId || req.user?.workspace?._id;

const listDonors = catchAsync(async (req, res) => {
  const donors = await svc.listDonors({ workspaceId: workspaceId(req) });
  res.status(httpStatus.OK).json({ success: true, donors });
});

const createDonor = catchAsync(async (req, res) => {
  const donor = await svc.createDonor({ workspaceId: workspaceId(req), payload: req.body, actor: req.user });
  res.status(httpStatus.CREATED).json({ success: true, donor });
});

const updateDonor = catchAsync(async (req, res) => {
  const donor = await svc.updateDonor({ workspaceId: workspaceId(req), donorId: req.params.donorId, payload: req.body });
  res.status(httpStatus.OK).json({ success: true, donor });
});

const deleteDonor = catchAsync(async (req, res) => {
  const result = await svc.deleteDonor({ workspaceId: workspaceId(req), donorId: req.params.donorId });
  res.status(httpStatus.OK).json({ success: true, ...result });
});

const listNeeds = catchAsync(async (req, res) => {
  const needs = await svc.listNeeds({ workspaceId: workspaceId(req) });
  res.status(httpStatus.OK).json({ success: true, needs });
});

const createNeed = catchAsync(async (req, res) => {
  const need = await svc.createNeed({ workspaceId: workspaceId(req), payload: req.body, actor: req.user });
  res.status(httpStatus.CREATED).json({ success: true, need });
});

const updateNeed = catchAsync(async (req, res) => {
  const need = await svc.updateNeed({ workspaceId: workspaceId(req), needId: req.params.needId, payload: req.body });
  res.status(httpStatus.OK).json({ success: true, need });
});

const deleteNeed = catchAsync(async (req, res) => {
  const result = await svc.deleteNeed({ workspaceId: workspaceId(req), needId: req.params.needId });
  res.status(httpStatus.OK).json({ success: true, ...result });
});

const matchesForNeed = catchAsync(async (req, res) => {
  const matches = await svc.matchesForNeed({ workspaceId: workspaceId(req), needId: req.params.needId });
  res.status(httpStatus.OK).json({ success: true, matches });
});

module.exports = {
  listDonors, createDonor, updateDonor, deleteDonor,
  listNeeds, createNeed, updateNeed, deleteNeed, matchesForNeed,
};
