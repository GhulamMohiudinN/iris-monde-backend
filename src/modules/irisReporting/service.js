const mongoose  = require("mongoose");
const httpStatus = require("http-status");
const ApiError   = require("../../utils/ApiError");
const { IrisReportingRequirement, deriveApprovalStatus } = require("./model");
const defaultRequirements          = require("./defaultData");
const { buildIrisReportingSummary }= require("./summary");
const { validateRequirement, applyMaterialityRules } = require("./businessRules");
const { logActivity } = require("../activityLog/service");
const { ACTIVITY_ACTIONS } = require("../activityLog/model");
const { sendEmail } = require("../../services/email.service");
const notificationService = require("../notification/service");
const { Workspace } = require("../../models");
const jurisdiction = require("./jurisdiction");

const REMINDER_WINDOW_DAYS = 3;

// ─── Cloudinary setup ─────────────────────────────────────────────────────────
const cloudinary = require("cloudinary").v2;
if (process.env.CLOUDINARY_URL) {
  cloudinary.config({ url: process.env.CLOUDINARY_URL });
} else if (process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET) {
  cloudinary.config({
    cloud_name:  process.env.CLOUDINARY_CLOUD_NAME,
    api_key:     process.env.CLOUDINARY_API_KEY,
    api_secret:  process.env.CLOUDINARY_API_SECRET,
  });
}

const {
  uploadOptions,
  describeAsset,
  signedDownloadUrl,
  destroyAsset,
} = require("../../utils/cloudinaryAsset");

const isCloudinaryReady = () => {
  const resolved = cloudinary.config();
  return !!(resolved.cloud_name && resolved.api_key && resolved.api_secret);
};

// ─── Helpers ──────────────────────────────────────────────────────────────────
const normalizeDueDate = (value) => {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

const serializeRequirement = (item) => ({
  ...item,
  dueDate:    item.dueDate    ? new Date(item.dueDate).toISOString()    : null,
  approvedAt: item.approvedAt ? new Date(item.approvedAt).toISOString() : null,
});

// ─── Company location ────────────────────────────────────────────────────────
const getLocations = async (workspaceId) => {
  if (!workspaceId) return [];
  const ws = await Workspace.findById(workspaceId, { complianceLocations: 1 }).lean();
  return ws?.complianceLocations || [];
};

/** Hidden obligations, trimmed to what the "not applicable" list needs. */
const briefHidden = (item) => ({
  _id: item._id,
  title: item.title,
  source: item.source,
  legislationRef: item.legislationRef,
  status: item.status,
  jurisdiction: item.jurisdiction,
  applicability: item.applicability,
  hiddenReason: item.hiddenReason,
});

/**
 * Everything the page shows: only obligations that apply to the company's
 * location (or that a user chose to include), with the summary, counters and
 * approvals worked out from those alone.
 */
const buildOverview = (records, locations) => {
  const { shown, hidden } = jurisdiction.partition(records.map(serializeRequirement), locations);
  return {
    requirements: shown,
    summary: buildIrisReportingSummary(shown),
    hidden: hidden.map(briefHidden),
    location: { locations, configured: locations.length > 0 },
  };
};

const getLocation = async ({ workspaceId }) => {
  const locations = await getLocations(workspaceId);
  return {
    locations,
    configured: locations.length > 0,
    countries: jurisdiction.COUNTRIES,
    states: jurisdiction.STATES_BY_COUNTRY,
  };
};

const setLocation = async ({ workspaceId, locations: raw, actor }) => {
  let locations;
  try {
    locations = jurisdiction.normalizeLocations(raw);
  } catch (err) {
    throw new ApiError(httpStatus.BAD_REQUEST, err.message);
  }
  const ws = await Workspace.findByIdAndUpdate(
    workspaceId,
    { $set: { complianceLocations: locations } },
    { new: true, projection: { complianceLocations: 1 } }
  ).lean();
  if (!ws) throw new ApiError(httpStatus.NOT_FOUND, "Workspace not found");

  const where = locations.length
    ? locations.map((l) => (l.states.length ? `${l.country} (${l.states.join(", ")})` : l.country)).join("; ")
    : "all locations";
  await logActivity({
    workspaceId,
    actor,
    action: ACTIVITY_ACTIONS.UPDATE_IRIS_REQUIREMENT,
    entityType: "iris_requirement",
    entityId: null,
    message: `${actor?.name || actor?.email || "Someone"} set the IRIS obligations location to ${where}`,
    data: { locations },
  });

  return getLocation({ workspaceId });
};

// ─── Overview ─────────────────────────────────────────────────────────────────
const getOverview = async ({ workspaceId }) => {
  const [existing, locations] = await Promise.all([
    IrisReportingRequirement.find({ workspaceId }).lean(),
    getLocations(workspaceId),
  ]);

  if (existing.length) return buildOverview(existing, locations);

  // Seed default data on first load.
  // insertMany skips the pre-save hook, so approvalStatus has to be derived
  // here — otherwise every seeded obligation stores "not_required" and the
  // Approvals tab reads empty on a brand-new workspace.
  // The examples keep their spacing but start a month from today, so a new
  // workspace does not open on a page of obligations already overdue.
  const exampleDates = defaultRequirements.map((item) => Date.parse(item.dueDate)).filter(Number.isFinite);
  const firstExample = exampleDates.length ? Math.min(...exampleDates) : Date.now();
  const shiftBy = Date.now() + 30 * 24 * 60 * 60 * 1000 - firstExample;
  const seeded = await IrisReportingRequirement.insertMany(
    defaultRequirements.map((item) => {
      const approvalSteps = (item.approvalSteps || []).map((step) => ({
        ...step,
        _id: new mongoose.Types.ObjectId(), // give each step a proper ObjectId
      }));

      return {
        workspaceId,
        ...item,
        dueDate: normalizeDueDate(Number.isFinite(Date.parse(item.dueDate))
          ? new Date(Date.parse(item.dueDate) + shiftBy).toISOString().slice(0, 10)
          : item.dueDate),
        approvalSteps,
        approvalStatus: deriveApprovalStatus({
          approvalRequired: item.approvalRequired,
          approvalSteps,
        }),
      };
    })
  );

  return buildOverview(seeded.map((item) => item.toObject()), locations);
};

// ─── Report Pack ──────────────────────────────────────────────────────────────
const getReportPack = async ({ workspaceId }) => {
  const overview = await getOverview({ workspaceId });
  return {
    generatedAt:     new Date().toISOString(),
    summary:         overview.summary,
    requirements:    overview.requirements,
    recommendation:  "Maintain a single evidence register per obligation and link each item to the appropriate report template before sign-off.",
  };
};

// ─── Create Requirement ───────────────────────────────────────────────────────
const createRequirement = async ({ workspaceId, payload, actor }) => {
  // Apply materiality auto-rules before validation
  applyMaterialityRules(payload);

  // Validate — block on errors, allow warnings through
  const validation = validateRequirement({ ...payload, evidenceFiles: [] });
  if (!validation.valid) {
    throw new ApiError(httpStatus.UNPROCESSABLE_ENTITY, validation.errors[0]);
  }

  const requirement = await IrisReportingRequirement.create({
    workspaceId,
    title:              payload.title,
    source:             payload.source             || "Client requirement",
    legislationRef:     payload.legislationRef     || "",
    category:           payload.category           || "Reporting",
    obligationType:     payload.obligationType     || "reporting",
    status:             payload.status             || "planned",
    dueDate:            normalizeDueDate(payload.dueDate),
    owner:              payload.owner              || "Operations",
    ownerEmail:         payload.ownerEmail          || "",
    reportType:         payload.reportType         || "Statutory report",
    materiality:        payload.materiality        || "Standard",
    approvalRequired:   Boolean(payload.approvalRequired),
    evidenceRequired:   Array.isArray(payload.evidenceRequired) ? payload.evidenceRequired.filter(Boolean) : [],
    details:            payload.details            || "",
    legislationVersion: payload.legislationVersion || "",
    ruleVersion:        payload.ruleVersion        || "1.0",
    reportingPeriod:    payload.reportingPeriod    || "",
    approvalSteps: (Array.isArray(payload.approvalSteps) ? payload.approvalSteps : []).map((step) => ({
      ...step,
      _id:    new mongoose.Types.ObjectId(),
      status: "pending",
    })),
  });

  await logActivity({
    workspaceId,
    actor,
    action: ACTIVITY_ACTIONS.CREATE_IRIS_REQUIREMENT,
    entityType: "iris_requirement",
    entityId: requirement._id,
    message: `${actor?.name || actor?.email || "Someone"} created IRIS obligation "${requirement.title}"`,
    data: { title: requirement.title, status: requirement.status, materiality: requirement.materiality },
  });

  await notifyOwnerAssigned(workspaceId, requirement, actor);

  return serializeRequirement(requirement.toObject());
};

/** Tells an obligation's owner it is theirs. Never fails the save. */
const notifyOwnerAssigned = async (workspaceId, requirement, actor) => {
  try {
    const ownerId = await notificationService.userIdByEmail(workspaceId, requirement.ownerEmail);
    if (!ownerId) return;
    const due = requirement.dueDate
      ? new Date(requirement.dueDate).toLocaleDateString("en-AU", { day: "2-digit", month: "short", year: "numeric" })
      : "";
    await notificationService.notifyUsers({
      workspaceId,
      userIds:       [ownerId],
      excludeUserId: actor?._id,
      type:          "obligation_assigned",
      title:         `You own "${requirement.title}"`,
      message:       due ? `Due ${due}` : "",
      link:          "/iris-reporting",
    });
  } catch (err) {
    console.error("[IRIS] owner notification failed:", err.message);
  }
};

// ─── Update Requirement ───────────────────────────────────────────────────────
const updateRequirement = async ({ workspaceId, requirementId, payload, actor }) => {
  const req = await IrisReportingRequirement.findOne({ _id: requirementId, workspaceId });
  if (!req) throw new ApiError(httpStatus.NOT_FOUND, "Reporting requirement not found");
  const previousOwnerEmail = (req.ownerEmail || "").toLowerCase();

  // Build the merged state to validate against
  const merged = {
    ...req.toObject(),
    ...payload,
    evidenceFiles: req.evidenceFiles || [],
  };

  applyMaterialityRules(merged);

  const validation = validateRequirement(merged);
  if (!validation.valid) {
    throw new ApiError(httpStatus.UNPROCESSABLE_ENTITY, validation.errors[0]);
  }

  const fields = [
    "title", "source", "legislationRef", "category", "obligationType",
    "status", "owner", "ownerEmail", "reportType", "materiality", "details",
    "legislationVersion", "ruleVersion", "reportingPeriod",
  ];
  fields.forEach((f) => { if (payload[f] !== undefined) req[f] = payload[f]; });

  if (payload.dueDate !== undefined) {
    const nextDueDate = normalizeDueDate(payload.dueDate);
    // Due date pushed out (or set for the first time) — allow a fresh reminder later.
    const changed = (nextDueDate?.getTime() || null) !== (req.dueDate?.getTime() || null);
    req.dueDate = nextDueDate;
    if (changed) req.reminderSentAt = null;
  }
  if (payload.applicability !== undefined) {
    if (!jurisdiction.APPLICABILITY.includes(payload.applicability)) {
      throw new ApiError(httpStatus.BAD_REQUEST, "Applicability must be auto, include or exclude");
    }
    req.applicability = payload.applicability;
  }
  if (payload.approvalRequired !== undefined) req.approvalRequired = Boolean(payload.approvalRequired);
  if (payload.evidenceRequired !== undefined) req.evidenceRequired = Array.isArray(payload.evidenceRequired) ? payload.evidenceRequired.filter(Boolean) : [];

  // Replace approval steps if provided
  if (Array.isArray(payload.approvalSteps)) {
    req.approvalSteps = payload.approvalSteps.map((step) => ({
      ...step,
      _id: step._id ? new mongoose.Types.ObjectId(step._id) : new mongoose.Types.ObjectId(),
    }));
  }

  await req.save();

  await logActivity({
    workspaceId,
    actor,
    action: ACTIVITY_ACTIONS.UPDATE_IRIS_REQUIREMENT,
    entityType: "iris_requirement",
    entityId: req._id,
    message: `${actor?.name || actor?.email || "Someone"} updated IRIS obligation "${req.title}"`,
    data: { title: req.title, status: req.status },
  });

  // Only when ownership actually changed hands, not on every edit.
  if ((req.ownerEmail || "").toLowerCase() !== previousOwnerEmail) {
    await notifyOwnerAssigned(workspaceId, req, actor);
  }

  return serializeRequirement(req.toObject());
};

// ─── Delete Requirement ───────────────────────────────────────────────────────
const deleteRequirement = async ({ workspaceId, requirementId, actor }) => {
  const req = await IrisReportingRequirement.findOneAndDelete({ _id: requirementId, workspaceId });
  if (!req) throw new ApiError(httpStatus.NOT_FOUND, "Reporting requirement not found");

  await logActivity({
    workspaceId,
    actor,
    action: ACTIVITY_ACTIONS.DELETE_IRIS_REQUIREMENT,
    entityType: "iris_requirement",
    entityId: req._id,
    message: `${actor?.name || actor?.email || "Someone"} deleted IRIS obligation "${req.title}"`,
    data: { title: req.title },
  });

  return { id: requirementId };
};

// ─── Approval Step decision ───────────────────────────────────────────────────
const decideApprovalStep = async ({ workspaceId, requirementId, stepId, decision, notes, decidedBy, actor }) => {
  if (!["approved", "rejected"].includes(decision)) {
    throw new ApiError(httpStatus.BAD_REQUEST, "decision must be 'approved' or 'rejected'");
  }

  const req = await IrisReportingRequirement.findOne({ _id: requirementId, workspaceId });
  if (!req) throw new ApiError(httpStatus.NOT_FOUND, "Reporting requirement not found");

  const step = req.approvalSteps.id(stepId);
  if (!step) throw new ApiError(httpStatus.NOT_FOUND, "Approval step not found");

  step.status     = decision;
  step.decidedAt  = new Date();
  step.decidedBy  = decidedBy || "System";
  step.notes      = notes     || "";

  await req.save(); // pre-save hook recalculates req.approvalStatus

  await logActivity({
    workspaceId,
    actor,
    action: ACTIVITY_ACTIONS.DECIDE_IRIS_APPROVAL_STEP,
    entityType: "iris_requirement",
    entityId: req._id,
    message: `${actor?.name || actor?.email || decidedBy || "Someone"} ${decision} approval step "${step.stepName}" on "${req.title}"`,
    data: { stepName: step.stepName, decision, notes: notes || "" },
  });

  try {
    const ownerId = await notificationService.userIdByEmail(workspaceId, req.ownerEmail);
    const adminIds = await notificationService.workspaceAdminIds(workspaceId);
    await notificationService.notifyUsers({
      workspaceId,
      userIds:       [...adminIds, ownerId],
      excludeUserId: actor?._id,
      type:          "approval_decided",
      title:         `${step.stepName} ${decision} — ${req.title}`,
      message:       `By ${decidedBy || actor?.name || "a reviewer"}${notes ? `: ${notes}` : ""}`,
      link:          "/iris-reporting",
    });
  } catch (err) {
    console.error("[IRIS] approval notification failed:", err.message);
  }

  return serializeRequirement(req.toObject());
};

// ─── Add Comment ─────────────────────────────────────────────────────────────
const addComment = async ({ workspaceId, requirementId, text, authorId, authorName, actor }) => {
  const req = await IrisReportingRequirement.findOne({ _id: requirementId, workspaceId });
  if (!req) throw new ApiError(httpStatus.NOT_FOUND, "Reporting requirement not found");

  const commentId = new mongoose.Types.ObjectId();
  req.comments.push({
    _id:        commentId,
    text:       text.trim(),
    authorId:   authorId   || "system",
    authorName: authorName || "System",
    createdAt:  new Date(),
  });

  await req.save();
  const added = req.comments.id(commentId);

  await logActivity({
    workspaceId,
    actor,
    action: ACTIVITY_ACTIONS.ADD_IRIS_COMMENT,
    entityType: "iris_requirement",
    entityId: req._id,
    message: `${actor?.name || actor?.email || authorName || "Someone"} commented on "${req.title}"`,
    data: { commentId: added._id, text: added.text },
  });

  return { _id: added._id, text: added.text, authorName: added.authorName, createdAt: added.createdAt };
};

// ─── Delete Comment ───────────────────────────────────────────────────────────
const deleteComment = async ({ workspaceId, requirementId, commentId, actor }) => {
  const req = await IrisReportingRequirement.findOne({ _id: requirementId, workspaceId });
  if (!req) throw new ApiError(httpStatus.NOT_FOUND, "Reporting requirement not found");

  const comment = req.comments.id(commentId);
  if (!comment) throw new ApiError(httpStatus.NOT_FOUND, "Comment not found");

  comment.deleteOne();
  await req.save();

  await logActivity({
    workspaceId,
    actor,
    action: ACTIVITY_ACTIONS.DELETE_IRIS_COMMENT,
    entityType: "iris_requirement",
    entityId: req._id,
    message: `${actor?.name || actor?.email || "Someone"} deleted a comment on "${req.title}"`,
    data: { commentId },
  });

  return { commentId };
};

// ─── Upload Evidence File ─────────────────────────────────────────────────────
const uploadEvidenceFile = async ({ workspaceId, requirementId, fileBuffer, fileName, fileType, actor }) => {
  const req = await IrisReportingRequirement.findOne({ _id: requirementId, workspaceId });
  if (!req) throw new ApiError(httpStatus.NOT_FOUND, "Reporting requirement not found");

  const fileSize = fileBuffer.length;
  let fileUrl, publicId = null;

  if (isCloudinaryReady()) {
    const dataUri    = `data:${fileType};base64,${fileBuffer.toString("base64")}`;
    // Not "auto": that filed PDFs as images, which Cloudinary refuses to
    // deliver by default — see utils/cloudinaryAsset.js.
    const result     = await cloudinary.uploader.upload(
      dataUri,
      uploadOptions(fileName, process.env.CLOUDINARY_FOLDER || "iris_reporting")
    );
    fileUrl  = result.secure_url || result.url;
    publicId = result.public_id;
  } else {
    console.warn("[IRIS] Cloudinary not configured — storing file as base64 (dev fallback)");
    fileUrl = `data:${fileType};base64,${fileBuffer.toString("base64")}`;
  }

  const fileId = new mongoose.Types.ObjectId();
  req.evidenceFiles.push({
    _id:        fileId,
    fileName,
    fileType,
    fileSize,
    url:        fileUrl,
    publicId:   publicId || "",
    uploadedBy: actor?.name || actor?.email || "System",
    uploadedAt: new Date(),
  });

  await req.save();

  await logActivity({
    workspaceId,
    actor,
    action: ACTIVITY_ACTIONS.UPLOAD_IRIS_EVIDENCE,
    entityType: "iris_requirement",
    entityId: req._id,
    message: `${actor?.name || actor?.email || "Someone"} uploaded evidence "${fileName}" to "${req.title}"`,
    data: { fileName, fileSize },
  });

  return {
    fileId:     fileId.toString(),
    fileName, fileType, fileSize,
    url:        fileUrl,
    publicId:   publicId || "",
    uploadedAt: new Date().toISOString(),
  };
};

// ─── Get Evidence File ────────────────────────────────────────────────────────
const getEvidenceFile = async ({ workspaceId, requirementId, fileId }) => {
  const req = await IrisReportingRequirement.findOne(
    { _id: requirementId, workspaceId, "evidenceFiles._id": fileId },
    { "evidenceFiles.$": 1 }
  );
  if (!req?.evidenceFiles?.length) {
    throw new ApiError(httpStatus.NOT_FOUND, "Evidence file not found");
  }
  const file = req.evidenceFiles[0];
  const asset = describeAsset(file.url, file.publicId);

  // Development fallback: the file itself is in the record as a data URI.
  if (!asset) {
    return { fileName: file.fileName, fileType: file.fileType, dataUrl: file.url };
  }

  return {
    fileName:    file.fileName,
    fileType:    file.fileType,
    downloadUrl: signedDownloadUrl(asset, { attachment: true }),
    viewUrl:     signedDownloadUrl(asset, { attachment: false }),
  };
};

// ─── Delete Evidence File ─────────────────────────────────────────────────────
const deleteEvidenceFile = async ({ workspaceId, requirementId, fileId, actor }) => {
  const req = await IrisReportingRequirement.findOne({ _id: requirementId, workspaceId });
  if (!req) throw new ApiError(httpStatus.NOT_FOUND, "Reporting requirement not found");

  const file = req.evidenceFiles.find((f) => f._id.toString() === fileId);
  if (file) {
    try {
      await destroyAsset(file.url, file.publicId);
    } catch (err) {
      console.warn("[IRIS] Cloudinary delete error:", err.message);
    }
  }

  req.evidenceFiles = req.evidenceFiles.filter((f) => f._id.toString() !== fileId);
  await req.save();

  await logActivity({
    workspaceId,
    actor,
    action: ACTIVITY_ACTIONS.DELETE_IRIS_EVIDENCE,
    entityType: "iris_requirement",
    entityId: req._id,
    message: `${actor?.name || actor?.email || "Someone"} deleted evidence "${file?.fileName || fileId}" from "${req.title}"`,
    data: { fileName: file?.fileName || null, fileId },
  });

  return { fileId };
};

// ─── Validate (dry-run — no save) ────────────────────────────────────────────
const validateOnly = async ({ workspaceId, requirementId, payload }) => {
  let base = {};
  if (requirementId) {
    const existing = await IrisReportingRequirement.findOne({ _id: requirementId, workspaceId });
    if (existing) base = existing.toObject();
  }
  const merged = { ...base, ...payload, evidenceFiles: base.evidenceFiles || [] };
  return validateRequirement(merged);
};

// ─── Legislation Library ──────────────────────────────────────────────────────
// Reads from MongoDB (populated by seedLegislationLibrary.js).
// Falls back to the static file if the collection is empty — safe for dev
// environments that haven't run the seed script yet.
const { LegislationLibrary } = require("./legislationLibraryModel");

/** The library, each entry tagged with its jurisdiction and whether it applies here. */
const getLegislationLibraryFor = async ({ workspaceId }) => {
  const [library, locations] = await Promise.all([getLegislationLibrary(), getLocations(workspaceId)]);
  return library.map((item) => {
    const code = jurisdiction.jurisdictionOf(item);
    return { ...item, jurisdiction: code, applies: jurisdiction.appliesTo(code, locations) };
  });
};

const getLegislationLibrary = async () => {
  try {
    const docs = await LegislationLibrary.find({ archived: false })
      .sort({ source: 1, ref: 1 })
      .lean();

    if (docs.length > 0) {
      return docs.map(({ ref, title, source, category, obligationType, defaultMateriality }) => ({
        ref, title, source, category, obligationType, defaultMateriality,
      }));
    }

    // DB collection is empty — fall back to static file (dev convenience)
    console.warn("[IRIS] LegislationLibrary collection is empty — using static fallback. Run: node scripts/seedLegislationLibrary.js");
    return require("./legislationLibrary");

  } catch (err) {
    console.error("[IRIS] getLegislationLibrary DB error, using static fallback:", err.message);
    return require("./legislationLibrary");
  }
};

// ─── Bulk Import from Legislation Library ────────────────────────────────────
// Turns every (or a selected set of) legislation library entries into real
// obligations for this workspace in one shot, instead of the user re-typing
// each one by hand. Safe to re-run — entries already present (matched by
// legislationRef) are skipped, never duplicated.
const bulkImportFromLibrary = async ({ workspaceId, refs, actor }) => {
  const library = await getLegislationLibraryFor({ workspaceId });

  // "Import everything" brings in only what applies to the company's location;
  // picking refs by hand imports exactly those.
  const source = Array.isArray(refs) && refs.length
    ? library.filter((item) => refs.includes(item.ref))
    : library.filter((item) => item.applies);

  if (!source.length) {
    return { imported: 0, skipped: 0, total: 0 };
  }

  const existing = await IrisReportingRequirement.find(
    { workspaceId, legislationRef: { $in: source.map((s) => s.ref) } },
    { legislationRef: 1 }
  ).lean();
  const existingRefs = new Set(existing.map((e) => e.legislationRef));

  const toInsert = source
    .filter((item) => item.ref && !existingRefs.has(item.ref))
    .map((item) => {
      const draft = {
        materiality: item.defaultMateriality || "Standard",
        approvalRequired: undefined,
      };
      applyMaterialityRules(draft);

      const approvalRequired = Boolean(draft.approvalRequired);

      return {
        workspaceId,
        title:              item.title || item.ref,
        source:             item.source || "Legislation library",
        legislationRef:     item.ref,
        category:           item.category || "Reporting",
        obligationType:     item.obligationType || "reporting",
        status:             "planned",
        owner:              "",
        reportType:         "Statutory report",
        materiality:        draft.materiality,
        approvalRequired,
        // insertMany bypasses the pre-save hook — see the note in getOverview.
        // Critical/High materiality auto-sets approvalRequired, so without this
        // those imports would claim no approval was needed.
        approvalStatus:     deriveApprovalStatus({ approvalRequired, approvalSteps: [] }),
        evidenceRequired:   [],
        details:            `Imported from the legislation library (${item.source || "reference library"}).`,
        legislationVersion: "",
        ruleVersion:        "1.0",
        reportingPeriod:    "",
      };
    });

  const inserted = toInsert.length ? await IrisReportingRequirement.insertMany(toInsert) : [];

  if (inserted.length) {
    await logActivity({
      workspaceId,
      actor,
      action: ACTIVITY_ACTIONS.CREATE_IRIS_REQUIREMENT,
      entityType: "iris_requirement",
      entityId: null,
      message: `${actor?.name || actor?.email || "Someone"} imported ${inserted.length} obligation${inserted.length === 1 ? "" : "s"} from the legislation library`,
      data: { count: inserted.length, refs: inserted.map((r) => r.legislationRef) },
    });
  }

  return {
    imported: inserted.length,
    skipped:  source.length - toInsert.length,
    total:    source.length,
  };
};

// ─── Due-date reminder emails ──────────────────────────────────────────────────
// Runs across every workspace (triggered by a scheduled cron hit, not a user
// request). Emails the linked owner once per obligation, the first time it
// enters the "due within REMINDER_WINDOW_DAYS days" window — never repeats.
const sendDueDateReminders = async () => {
  const now = new Date();
  const windowEnd = new Date(now.getTime() + REMINDER_WINDOW_DAYS * 24 * 60 * 60 * 1000);

  const due = await IrisReportingRequirement.find({
    status:         { $ne: "completed" },
    ownerEmail:     { $exists: true, $nin: ["", null] },
    dueDate:        { $ne: null, $lte: windowEnd },
    reminderSentAt: null,
  });

  let sent = 0;
  let failed = 0;
  let skipped = 0;
  const locationsByWorkspace = new Map();

  for (const item of due) {
    // Nobody should be chased for an obligation that doesn't apply to them.
    const wsKey = String(item.workspaceId);
    if (!locationsByWorkspace.has(wsKey)) locationsByWorkspace.set(wsKey, await getLocations(item.workspaceId));
    if (!jurisdiction.isShown(item.toObject(), locationsByWorkspace.get(wsKey))) {
      skipped++;
      continue;
    }
    try {
      const overdue = item.dueDate < now;
      const dueStr = new Date(item.dueDate).toLocaleDateString("en-AU", { day: "2-digit", month: "short", year: "numeric" });
      const subject = overdue
        ? `Overdue: ${item.title}`
        : `Reminder: ${item.title} is due ${dueStr}`;
      const text =
        `Hi ${item.owner || "there"},\n\n` +
        `This is a reminder that the obligation "${item.title}"` +
        `${item.legislationRef ? ` (${item.legislationRef})` : ""} is ` +
        `${overdue ? "overdue" : `due on ${dueStr}`}.\n\n` +
        `Please log in to Iris Monde to review and update its status.\n\n` +
        `— Iris Monde`;

      await sendEmail(item.ownerEmail, subject, text);

      const ownerId = await notificationService.userIdByEmail(item.workspaceId, item.ownerEmail);
      if (ownerId) {
        await notificationService.notifyUsers({
          workspaceId: item.workspaceId,
          userIds:     [ownerId],
          type:        "due_date_reminder",
          title:       subject,
          message:     item.legislationRef || "",
          link:        "/iris-reporting",
        });
      }

      item.reminderSentAt = now;
      await item.save();
      sent++;
    } catch (err) {
      console.error(`[IRIS] Failed to send due-date reminder for ${item._id}:`, err.message);
      failed++;
    }
  }

  return { checked: due.length, sent, failed, skipped };
};

module.exports = {
  getOverview,
  getReportPack,
  createRequirement,
  updateRequirement,
  deleteRequirement,
  decideApprovalStep,
  addComment,
  deleteComment,
  uploadEvidenceFile,
  getEvidenceFile,
  deleteEvidenceFile,
  validateOnly,
  getLegislationLibrary,
  getLegislationLibraryFor,
  getLocation,
  setLocation,
  bulkImportFromLibrary,
  sendDueDateReminders,
};
