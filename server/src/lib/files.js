import mongoose from "mongoose";
import multer from "multer";
import { MAX_PDF_BYTES, MAX_RECEIPT_BYTES, RECEIPT_TYPES } from "../../../shared/validate.js";

// Files live in MongoDB (GridFS), so the app runs on hosts without persistent disk.
let bucket;
const getBucket = () => (bucket ??= new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: "uploads" }));

function badFile(field, message) {
  const err = new Error(message);
  err.status = 400;
  err.field = field;
  return err;
}

export function uploader(types = RECEIPT_TYPES, message = "Upload an image (JPG / PNG) or a PDF file.", files = 1) {
  return multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_RECEIPT_BYTES, files, fields: 30 },
    fileFilter: (req, file, cb) => {
      if (types.includes(file.mimetype)) return cb(null, true);
      cb(badFile(file.fieldname, message));
    },
  });
}

// Payment screenshots are stored in the database, so they are re-encoded as WebP, at most 900 px wide,
// before saving: a 1–3 MB phone screenshot becomes roughly 40–120 KB and the UTR stays readable.
// PDFs can't be shrunk this way, so they are only accepted up to MAX_PDF_BYTES.
export async function shrinkReceipt(file) {
  if (file.mimetype === "application/pdf") {
    if (file.size > MAX_PDF_BYTES) throw badFile(file.fieldname, "PDF is too large (max 2 MB). Upload a screenshot image instead.");
    return file;
  }
  // Loaded here rather than at the top: certificate.js has to set up fonts before sharp is first imported.
  const { default: sharp } = await import("sharp");
  let buffer;
  try {
    buffer = await sharp(file.buffer, { limitInputPixels: 50e6 })
      .rotate() // respect the phone's EXIF orientation
      .resize({ width: 900, height: 2400, fit: "inside", withoutEnlargement: true })
      .webp({ quality: 62, effort: 4 })
      .toBuffer();
  } catch {
    throw badFile(file.fieldname, "Could not read this image. Upload the screenshot as a JPG or PNG.");
  }
  const name = (file.originalname || "receipt").replace(/\.[^.]*$/, "");
  return { ...file, buffer, mimetype: "image/webp", size: buffer.length, originalname: `${name}.webp` };
}

export function saveFile(file, metadata = {}) {
  return new Promise((resolve, reject) => {
    const stream = getBucket().openUploadStream(file.originalname || "upload", {
      metadata: { ...metadata, contentType: file.mimetype },
    });
    stream.on("error", reject);
    stream.on("finish", () => resolve(stream.id));
    stream.end(file.buffer);
  });
}

export async function sendFile(id, res, filename) {
  if (!mongoose.isValidObjectId(id)) return res.status(404).end();
  const _id = new mongoose.Types.ObjectId(String(id));
  const [file] = await getBucket().find({ _id }).toArray();
  if (!file) return res.status(404).end();
  res.set({
    "Content-Type": file.metadata?.contentType || "application/octet-stream",
    "Content-Length": file.length,
    "Content-Disposition": `inline; filename="${(filename || file.filename).replace(/[^\w.\-]/g, "_")}"`,
    "Cache-Control": "private, max-age=300",
  });
  getBucket().openDownloadStream(_id).pipe(res);
}

// The whole file in memory, for attaching an upload to an email (see lib/campaign.js).
// Campaign attachments are capped well under Brevo's per-file limit, so this stays small.
export async function readFile(id) {
  const _id = new mongoose.Types.ObjectId(String(id));
  const chunks = [];
  for await (const chunk of getBucket().openDownloadStream(_id)) chunks.push(chunk);
  return Buffer.concat(chunks);
}

export function deleteFile(id) {
  if (!id) return Promise.resolve();
  return getBucket().delete(new mongoose.Types.ObjectId(String(id))).catch(() => {});
}
