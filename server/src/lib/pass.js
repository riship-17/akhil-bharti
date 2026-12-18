import crypto from "node:crypto";
import QRCode from "qrcode";

// Bhojan Pass: the token is the secret part of the pass link, and the QR code encodes that link.
const SITE = (process.env.PUBLIC_URL || "").replace(/\/+$/, "");

// PUBLIC_URL wins; otherwise the address the request came in on (fine for local testing).
export const siteUrl = (origin) => SITE || origin || "";
export const passUrl = (token, origin) => `${siteUrl(origin)}/pass/${token}`;
// The same QR code as a hosted image, served by GET /api/pass/:token/qr.png. Email needs this because
// Brevo cannot embed an attached image, and AiSensy has to fetch the picture over HTTP too.
export const passQrUrl = (token, origin) => `${siteUrl(origin)}/api/pass/${token}/qr.png`;

export const newPassToken = () => crypto.randomBytes(12).toString("base64url");

export function passQrPng(token, origin) {
  return QRCode.toBuffer(passUrl(token, origin), { width: 640, margin: 2, errorCorrectionLevel: "M" });
}
