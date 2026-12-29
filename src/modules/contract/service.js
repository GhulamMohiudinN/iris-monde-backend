const crypto = require("crypto");
const httpStatus = require("http-status");
const ApiError = require("../../utils/ApiError");
const config = require("../../config/config");
const { Contract } = require("./model");
const notificationService = require("../notification/service");
const { logActivity } = require("../activityLog/service");
const { ACTIVITY_ACTIONS } = require("../activityLog/model");
const { sendContractSignRequest, sendContractSignedNotification } = require("../../services/email.service");
const { buildSignedCopy, SIGNED_COPY_VERSION } = require("./signedCopy");

// ─── Cloudinary setup (same pattern as IRIS evidence / report templates) ──────
const cloudinary = require("cloudinary").v2;
const {
  uploadOptions,
  describeAsset,
  signedDownloadUrl,
  destroyAsset,
} = require("../../utils/cloudinaryAsset");
if (process.env.CLOUDINARY_URL) {
  cloudinary.config({ url: process.env.CLOUDINARY_URL });
} else if (process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET) {
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key:    process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
  });
}
const isCloudinaryReady = () => {
  const resolved = cloudinary.config();
  return !!(resolved.cloud_name && resolved.api_key && resolved.api_secret);
};

// The stored URL is never sent out: links are minted per request and expire,
// so a contract document is not readable forever by whoever once saw the link.
const documentSummary = (c) =>
  c.document?.url
    ? {
        fileName: c.document.fileName,
        fileType: c.document.fileType,
        fileSize: c.document.fileSize,
        sha256:   c.document.sha256,
      }
    : null;

const documentLinks = (c) => {
  if (!c.document?.url) return null;
  if (c.document.url.startsWith("data:")) {
    return { fileName: c.document.fileName, dataUrl: c.document.url };
  }
  const asset = describeAsset(c.document.url, c.document.publicId);
  if (!asset) return null;
  return {
    fileName:    c.document.fileName,
    viewUrl:     signedDownloadUrl(asset, { attachment: false }),
    downloadUrl: signedDownloadUrl(asset, { attachment: true }),
  };
};

const publicFields = (c) => ({
  id:             c._id,
  title:          c.title,
  content:        c.content,
  document:       documentSummary(c),
  recipientName:  c.recipientName,
  ownerName:      c.ownerName,
  status:         c.status,
  signature:      c.signature,
  signerName:     c.signerName,
  signedAt:       c.signedAt,
});

// ─── Create + send ──────────────────────────────────────────────────────────
const uploadContractDocument = async (file) => {
  const sha256 = crypto.createHash("sha256").update(file.buffer).digest("hex");
  const base = {
    fileName: file.originalname,
    fileType: file.mimetype,
    fileSize: file.size,
    sha256,
  };

  if (!isCloudinaryReady()) {
    console.warn("[Contract] Cloudinary not configured — storing document as base64 (dev fallback)");
    return { ...base, url: `data:${file.mimetype};base64,${file.buffer.toString("base64")}`, publicId: "" };
  }

  const result = await cloudinary.uploader.upload(
    `data:${file.mimetype};base64,${file.buffer.toString("base64")}`,
    uploadOptions(file.originalname, process.env.CLOUDINARY_CONTRACT_FOLDER || "contracts")
  );
  return { ...base, url: result.secure_url || result.url, publicId: result.public_id };
};

const createContract = async ({ workspaceId, payload, actor, file }) => {
  const { title, content, recipientName, recipientEmail } = payload;
  if (!title?.trim() || !recipientName?.trim() || !recipientEmail?.trim()) {
    throw new ApiError(httpStatus.BAD_REQUEST, "title, recipientName and recipientEmail are required");
  }
  if (!content?.trim() && !file) {
    throw new ApiError(httpStatus.BAD_REQUEST, "Add the contract terms, attach a document, or both");
  }

  // Uploaded before the record exists, so a failed upload sends nothing and
  // leaves nothing behind — the recipient never gets a link to a contract
  // whose document is missing.
  const document = file ? await uploadContractDocument(file) : undefined;

  const signToken = crypto.randomBytes(24).toString("hex");

  const contract = await Contract.create({
    workspaceId,
    title:          title.trim(),
    content:        (content || "").trim(),
    document,
    recipientName:  recipientName.trim(),
    recipientEmail: recipientEmail.trim().toLowerCase(),
    ownerName:      actor?.name || "",
    ownerEmail:     actor?.email || "",
    createdBy:      actor?._id,
    signToken,
  });

  const signUrl = `${config.Frontend_URL}/sign?token=${signToken}`;
  await sendContractSignRequest({
    to:            contract.recipientEmail,
    recipientName: contract.recipientName,
    title:         contract.title,
    ownerName:     contract.ownerName,
    signUrl,
  });

  await logActivity({
    workspaceId,
    actor,
    action: ACTIVITY_ACTIONS.CREATE_CONTRACT,
    entityType: "contract",
    entityId: contract._id,
    message: `${actor?.name || actor?.email || "Someone"} sent "${contract.title}" to ${contract.recipientName} for signature`,
    data: { title: contract.title, recipientEmail: contract.recipientEmail },
  });

  const created = contract.toObject();
  return { ...created, document: documentSummary(created) };
};

// ─── Edit before signature ───────────────────────────────────────────────────
// Only while it waits for a signature. Every edit issues a new link and mails
// it: the old link stops working, so nobody can sign a version that no longer
// exists. Once signed, a contract never changes.
const updateContract = async ({ workspaceId, contractId, payload = {}, actor, file }) => {
  const current = await Contract.findOne({ _id: contractId, workspaceId }).lean();
  if (!current) throw new ApiError(httpStatus.NOT_FOUND, "Contract not found");
  if (current.status !== "pending") {
    throw new ApiError(httpStatus.BAD_REQUEST, "A signed contract cannot be edited — it's the record of what was agreed to.");
  }

  const pick = (key) => (typeof payload[key] === "string" ? payload[key].trim() : undefined);
  const next = {
    title:          pick("title") ?? current.title,
    content:        pick("content") ?? current.content,
    recipientName:  pick("recipientName") ?? current.recipientName,
    recipientEmail: (pick("recipientEmail") ?? current.recipientEmail).toLowerCase(),
  };
  if (!next.title || !next.recipientName || !next.recipientEmail) {
    throw new ApiError(httpStatus.BAD_REQUEST, "title, recipientName and recipientEmail are required");
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(next.recipientEmail)) {
    throw new ApiError(httpStatus.BAD_REQUEST, "Enter a valid recipient email");
  }

  const removeDocument = String(payload.removeDocument) === "true";
  const keepsDocument = !!file || (!removeDocument && !!current.document?.url);
  if (!next.content && !keepsDocument) {
    throw new ApiError(httpStatus.BAD_REQUEST, "Add the contract terms, attach a document, or both");
  }

  const changed = [];
  if (next.title !== current.title) changed.push("title");
  if (next.content !== (current.content || "")) changed.push("terms");
  if (next.recipientName !== current.recipientName || next.recipientEmail !== current.recipientEmail) changed.push("recipient");
  if (file) changed.push("document");
  else if (removeDocument && current.document?.url) changed.push("document removed");
  if (!changed.length) throw new ApiError(httpStatus.BAD_REQUEST, "Nothing was changed");

  const document = file
    ? await uploadContractDocument(file)
    : removeDocument ? { fileName: "", fileType: "", fileSize: 0, url: "", publicId: "", sha256: "" } : current.document;

  const signToken = crypto.randomBytes(24).toString("hex");

  // Conditional on the link the admin was looking at: if the recipient signed
  // in the meantime, nothing is overwritten.
  const contract = await Contract.findOneAndUpdate(
    { _id: contractId, workspaceId, status: "pending", signToken: current.signToken },
    { $set: { ...next, document, signToken } },
    { new: true }
  ).lean();
  if (!contract) {
    if (file && document?.url && !document.url.startsWith("data:")) {
      destroyAsset(document.url, document.publicId).catch(() => {});
    }
    throw new ApiError(httpStatus.CONFLICT, "This contract was signed while you were editing it, so it can no longer be changed.");
  }

  const oldDoc = current.document;
  if ((file || removeDocument) && oldDoc?.url && !oldDoc.url.startsWith("data:")) {
    try {
      await destroyAsset(oldDoc.url, oldDoc.publicId);
    } catch (err) {
      console.warn("[Contract] could not remove replaced document:", err.message);
    }
  }

  await sendContractSignRequest({
    to:            contract.recipientEmail,
    recipientName: contract.recipientName,
    title:         contract.title,
    ownerName:     contract.ownerName,
    signUrl:       `${config.Frontend_URL}/sign?token=${signToken}`,
    updated:       true,
  });

  await logActivity({
    workspaceId,
    actor,
    action: ACTIVITY_ACTIONS.UPDATE_CONTRACT,
    entityType: "contract",
    entityId: contract._id,
    message: `${actor?.name || actor?.email || "Someone"} updated "${contract.title}" (${changed.join(", ")}) and re-sent it to ${contract.recipientName}`,
    data: { title: contract.title, changed, recipientEmail: contract.recipientEmail },
  });

  return { ...contract, document: documentSummary(contract), signedCopy: undefined };
};

// ─── List / Get (workspace-scoped, authenticated) ────────────────────────────
const listContracts = async ({ workspaceId }) => {
  const contracts = await Contract.find({ workspaceId }).sort({ createdAt: -1 }).lean();
  return contracts.map((c) => ({ ...c, document: documentSummary(c), signedCopy: undefined }));
};

const getContract = async ({ workspaceId, contractId }) => {
  const contract = await Contract.findOne({ _id: contractId, workspaceId }).lean();
  if (!contract) throw new ApiError(httpStatus.NOT_FOUND, "Contract not found");
  return { ...contract, document: documentSummary(contract), documentLinks: documentLinks(contract), signedCopy: undefined };
};

const getContractDocumentLinks = async ({ workspaceId, contractId }) => {
  const contract = await Contract.findOne({ _id: contractId, workspaceId }).lean();
  if (!contract) throw new ApiError(httpStatus.NOT_FOUND, "Contract not found");
  const links = documentLinks(contract);
  if (!links) throw new ApiError(httpStatus.NOT_FOUND, "This contract has no attached document");
  return links;
};

const deleteContract = async ({ workspaceId, contractId, actor }) => {
  const contract = await Contract.findOne({ _id: contractId, workspaceId });
  if (!contract) throw new ApiError(httpStatus.NOT_FOUND, "Contract not found");
  if (contract.status === "signed") {
    throw new ApiError(httpStatus.BAD_REQUEST, "A signed contract cannot be deleted — it's the record of what was agreed to.");
  }

  if (contract.document?.url) {
    try {
      await destroyAsset(contract.document.url, contract.document.publicId);
    } catch (err) {
      console.warn("[Contract] could not remove document from storage:", err.message);
    }
  }

  await Contract.deleteOne({ _id: contractId });

  await logActivity({
    workspaceId,
    actor,
    action: ACTIVITY_ACTIONS.CANCEL_CONTRACT,
    entityType: "contract",
    entityId: contractId,
    message: `${actor?.name || actor?.email || "Someone"} cancelled "${contract.title}"`,
    data: { title: contract.title },
  });

  return { id: contractId };
};

// ─── Signed copy — the paperwork with the signature on it ────────────────────
const storedFileLinks = (file) => {
  if (!file?.url) return null;
  if (file.url.startsWith("data:")) return { fileName: file.fileName, dataUrl: file.url };
  const asset = describeAsset(file.url, file.publicId);
  if (!asset) return null;
  return {
    fileName:    file.fileName,
    viewUrl:     signedDownloadUrl(asset, { attachment: false }),
    downloadUrl: signedDownloadUrl(asset, { attachment: true }),
  };
};

/**
 * Links to the signed copy, building and storing it the first time. Handed
 * out as short-lived links rather than sent in the response: a 10 MB contract
 * plus its signature page is over the hosting platform's response size limit.
 */
const signedCopyLinks = async (contract) => {
  if (contract.status !== "signed") {
    throw new ApiError(httpStatus.BAD_REQUEST, "This contract has not been signed yet.");
  }
  const current = contract.signedCopy?.url && contract.signedCopy.version === SIGNED_COPY_VERSION;
  if (current) return storedFileLinks(contract.signedCopy);
  const outdated = contract.signedCopy?.url ? contract.signedCopy : null;

  let built;
  try {
    built = await buildSignedCopy(contract);
  } catch (err) {
    console.error("[Contract] could not build the signed copy:", err.message);
    throw new ApiError(httpStatus.BAD_GATEWAY, "The signed copy could not be prepared. Please try again in a minute.");
  }

  const sha256 = crypto.createHash("sha256").update(built.bytes).digest("hex");
  const dataUri = `data:${built.mimeType};base64,${built.bytes.toString("base64")}`;
  let file = { fileName: built.fileName, url: dataUri, publicId: "", sha256, builtAt: new Date(), version: SIGNED_COPY_VERSION };

  if (isCloudinaryReady()) {
    const result = await cloudinary.uploader.upload(
      dataUri,
      uploadOptions(built.fileName, process.env.CLOUDINARY_CONTRACT_FOLDER || "contracts")
    );
    file = { ...file, url: result.secure_url || result.url, publicId: result.public_id };
  } else {
    console.warn("[Contract] Cloudinary not configured — storing signed copy as base64 (dev fallback)");
  }

  // Replaces only what this request saw (nothing, or an outdated copy); a
  // request that raced this one and won is used instead.
  const saved = await Contract.findOneAndUpdate(
    outdated
      ? { _id: contract._id, "signedCopy.url": outdated.url }
      : { _id: contract._id, $or: [{ "signedCopy.url": { $in: ["", null] } }, { signedCopy: { $exists: false } }] },
    { $set: { signedCopy: file } },
    { new: true }
  ).lean();
  if (!saved) {
    if (file.publicId) await destroyAsset(file.url, file.publicId).catch(() => {});
    const winner = await Contract.findById(contract._id).lean();
    return storedFileLinks(winner.signedCopy);
  }
  if (outdated?.publicId) {
    await destroyAsset(outdated.url, outdated.publicId).catch((err) =>
      console.warn("[Contract] could not remove the outdated signed copy:", err.message));
  }
  return storedFileLinks(saved.signedCopy);
};

const getSignedCopyLinks = async ({ workspaceId, contractId }) => {
  const contract = await Contract.findOne({ _id: contractId, workspaceId }).lean();
  if (!contract) throw new ApiError(httpStatus.NOT_FOUND, "Contract not found");
  return signedCopyLinks(contract);
};

// The signer keeps a copy of what they signed.
const getPublicSignedCopyLinks = async ({ token }) => {
  const contract = await Contract.findOne({ signToken: token }).lean();
  if (!contract) throw new ApiError(httpStatus.NOT_FOUND, "This link is invalid or has expired.");
  return signedCopyLinks(contract);
};

// ─── Public — no auth, the token itself is the authorization ────────────────
const getPublicContract = async ({ token }) => {
  const contract = await Contract.findOne({ signToken: token });
  if (!contract) throw new ApiError(httpStatus.NOT_FOUND, "This link is invalid or has expired.");
  return publicFields(contract);
};

// Fetched when the signer clicks, not when the page loads, so someone who reads
// for a while before opening the file does not hit an expired link.
const getPublicDocumentLinks = async ({ token }) => {
  const contract = await Contract.findOne({ signToken: token }).lean();
  if (!contract) throw new ApiError(httpStatus.NOT_FOUND, "This link is invalid or has expired.");
  const links = documentLinks(contract);
  if (!links) throw new ApiError(httpStatus.NOT_FOUND, "This contract has no attached document");
  return links;
};

const signContract = async ({ token, signatureDataUri, signerName, signerIp }) => {
  if (!signatureDataUri || !signerName?.trim()) {
    throw new ApiError(httpStatus.BAD_REQUEST, "A signature and full name are required.");
  }

  // This value is handed straight to Cloudinary, which will happily fetch a
  // remote URL if given one. Restricting it to an inline image data URI keeps
  // this public, unauthenticated endpoint from being used to make the server
  // fetch arbitrary URLs.
  if (!/^data:image\/(png|jpe?g);base64,/i.test(signatureDataUri)) {
    throw new ApiError(httpStatus.BAD_REQUEST, "Invalid signature format.");
  }

  const contract = await Contract.findOne({ signToken: token });
  if (!contract) throw new ApiError(httpStatus.NOT_FOUND, "This link is invalid or has expired.");
  if (contract.status !== "pending") {
    throw new ApiError(httpStatus.BAD_REQUEST, "This contract has already been signed.");
  }

  let signatureUrl = signatureDataUri;
  if (isCloudinaryReady()) {
    const result = await cloudinary.uploader.upload(signatureDataUri, {
      folder: process.env.CLOUDINARY_FOLDER || "contract_signatures",
      resource_type: "image",
    });
    signatureUrl = result.secure_url || result.url;
  } else {
    console.warn("[Contract] Cloudinary not configured — storing signature as base64 (dev fallback)");
  }

  // Conditional on the same link and still pending: if the sender edited the
  // contract while this person was signing, the old version is never signed.
  const saved = await Contract.findOneAndUpdate(
    { _id: contract._id, signToken: token, status: "pending" },
    { $set: {
      status:     "signed",
      signature:  signatureUrl,
      signerName: signerName.trim(),
      signedAt:   new Date(),
      signerIp:   signerIp || "",
    } },
    { new: true }
  );
  if (!saved) {
    throw new ApiError(httpStatus.CONFLICT, "This contract was just updated or signed. Please open the latest link from your email.");
  }
  Object.assign(contract, saved.toObject());

  const contractsUrl = `${config.Frontend_URL}/contracts`;
  await sendContractSignedNotification({
    to:         contract.ownerEmail,
    ownerName:  contract.ownerName,
    title:      contract.title,
    signerName: contract.signerName,
    contractsUrl,
  });

  await notificationService.notifyUsers({
    workspaceId: contract.workspaceId,
    userIds:     [contract.createdBy],
    type:        "contract_signed",
    title:       `"${contract.title}" was signed`,
    message:     `Signed by ${contract.signerName}`,
    link:        "/contracts",
  });

  // The signer is an external party with no User account, so there's no real
  // userId to attribute this to — the log entry's userId points at the
  // contract's creator (a valid workspace member) so it satisfies the schema,
  // while userName/userEmail and the message correctly show who actually signed.
  await logActivity({
    workspaceId: contract.workspaceId,
    actor: { _id: contract.createdBy, name: contract.signerName, email: contract.recipientEmail },
    action: ACTIVITY_ACTIONS.SIGN_CONTRACT,
    entityType: "contract",
    entityId: contract._id,
    message: `${contract.signerName} signed "${contract.title}"`,
    data: { title: contract.title, signerName: contract.signerName },
  });

  return publicFields(contract);
};

module.exports = {
  createContract,
  updateContract,
  listContracts,
  getContract,
  getContractDocumentLinks,
  deleteContract,
  getPublicContract,
  getPublicDocumentLinks,
  getSignedCopyLinks,
  getPublicSignedCopyLinks,
  signContract,
};
