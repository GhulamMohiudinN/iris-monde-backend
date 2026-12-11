/**
 * Documents for Budget management: KYC papers and request attachments.
 * Same storage as contracts — Cloudinary, handed out as short-lived signed
 * links, with a base64 fallback when storage is not configured (development).
 */
const crypto = require("crypto");
const cloudinary = require("cloudinary").v2;
const { uploadOptions, describeAsset, signedDownloadUrl } = require("../../utils/cloudinaryAsset");

if (process.env.CLOUDINARY_URL) {
  cloudinary.config({ url: process.env.CLOUDINARY_URL });
} else if (process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET) {
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
  });
}

const isCloudinaryReady = () => {
  const c = cloudinary.config();
  return !!(c.cloud_name && c.api_key && c.api_secret);
};

const FOLDER = process.env.CLOUDINARY_BUDGET_FOLDER || "budget-management";

async function storeFile(file) {
  const sha256 = crypto.createHash("sha256").update(file.buffer).digest("hex");
  const base = { fileName: file.originalname, fileType: file.mimetype, fileSize: file.size, sha256, uploadedAt: new Date() };
  const dataUri = `data:${file.mimetype};base64,${file.buffer.toString("base64")}`;
  if (!isCloudinaryReady()) return { ...base, url: dataUri, publicId: "" };
  const result = await cloudinary.uploader.upload(dataUri, uploadOptions(file.originalname, FOLDER));
  return { ...base, url: result.secure_url || result.url, publicId: result.public_id };
}

const storeFiles = (files = []) => Promise.all(files.map(storeFile));

/** What the browser is told about a document: never the stored URL. */
const summary = (d) => ({
  id: d._id,
  fileName: d.fileName,
  fileType: d.fileType,
  fileSize: d.fileSize,
  uploadedAt: d.uploadedAt,
});

function links(d) {
  if (!d?.url) return null;
  if (d.url.startsWith("data:")) return { fileName: d.fileName, dataUrl: d.url };
  const asset = describeAsset(d.url, d.publicId);
  if (!asset) return null;
  return {
    fileName: d.fileName,
    viewUrl: signedDownloadUrl(asset, { attachment: false }),
    downloadUrl: signedDownloadUrl(asset, { attachment: true }),
  };
}

module.exports = { storeFiles, summary, links };
