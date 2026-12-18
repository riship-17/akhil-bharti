import { Router } from "express";
import rateLimit from "express-rate-limit";
import { FEE, UPI, bankOf, designationText } from "../../../shared/constants.js";
import { DemoRegistration, Registration, Settings } from "../models.js";
import { sendFile } from "../lib/files.js";
import { mailEnabled, sendPass } from "../lib/mail.js";
import { certificateFilename, certificatePdf } from "../lib/certificate.js";
import { passQrPng } from "../lib/pass.js";
import { payeeOf, receiptFilename, receiptPdf } from "../lib/receipt.js";

const router = Router();

router.get("/config", async (req, res) => {
  const s = await Settings.load();
  res.json({
    fee: FEE,
    registrationOpen: s.registrationOpen,
    upiId: s.upiId || UPI.id,
    payeeName: s.payeeName || UPI.payee,
    ...bankOf(s),
    contacts: s.contacts,
    qrUrl: s.qr?.fileId ? `/api/qr?v=${s.qr.fileId}` : null,
    mailEnabled,
    // Commit the backend is running (set by Render), to check that a deploy went out.
    version: process.env.RENDER_GIT_COMMIT?.slice(0, 7),
  });
});

router.get("/qr", async (req, res) => {
  const s = await Settings.load();
  if (!s.qr?.fileId) return res.status(404).end();
  await sendFile(s.qr.fileId, res, "qr");
});

// ---- Bhojan Pass: opened from the email or the participant's account, and scanned at the food counter ----

const passLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 60, message: { error: "Too many attempts. Please wait a few minutes and try again." } });
const findByPass = (token) => (typeof token === "string" && token.length < 40 ? Registration.findOne({ "pass.token": token }) : null);

// Demo passes (lib/demo.js) open the same page, marked DEMO, so the gate can be shown end to end before
// the conference: the pass on one phone, the scanning app on another. Real passes are looked up first.
async function findAnyPass(token) {
  const real = await findByPass(token);
  if (real) return real;
  return typeof token === "string" && token.length < 40 ? DemoRegistration.findOne({ "pass.token": token }) : null;
}

router.get("/pass/:token", passLimit, async (req, res) => {
  const r = await findAnyPass(req.params.token);
  if (!r?.pass?.issuedAt) return res.status(404).json({ error: "This Bhojan Pass link is not valid." });
  res.json({
    regNo: r.regNo,
    fullName: r.fullName,
    designation: designationText(r),
    district: r.district,
    cadre: r.cadre,
    valid: r.status === "verified",
    demo: r.constructor.modelName === "DemoRegistration" || undefined,
  });
});

router.get("/pass/:token/qr.png", passLimit, async (req, res) => {
  const r = await findAnyPass(req.params.token);
  if (!r?.pass?.issuedAt) return res.status(404).end();
  res.set({ "Content-Type": "image/png", "Cache-Control": "public, max-age=86400" });
  res.send(await passQrPng(r.pass.token, `${req.protocol}://${req.get("host")}`));
});

// Fee receipt, linked from the participant's account once the pass is issued.
router.get("/pass/:token/receipt.pdf", passLimit, async (req, res) => {
  const r = await findByPass(req.params.token);
  if (!r?.pass?.issuedAt || r.status !== "verified") return res.status(404).json({ error: "Receipt not found." });
  res.set({
    "Content-Type": "application/pdf",
    "Content-Disposition": `inline; filename="${receiptFilename(r)}"`,
    "Cache-Control": "private, no-store",
  });
  res.send(await receiptPdf(r, payeeOf(await Settings.load())));
});

// ---- Certificate (after the conference, once admins have released certificates) ----

router.get("/certificate/:token", passLimit, async (req, res) => {
  const [r, settings] = await Promise.all([findByPass(req.params.token), Settings.load()]);
  if (!r || r.status !== "verified") return res.status(404).json({ error: "Certificate not found." });
  if (!settings.certificate?.releasedAt) return res.status(404).json({ error: "Certificates will be available after the conference." });
  res.set({
    "Content-Type": "application/pdf",
    "Content-Disposition": `inline; filename="${certificateFilename(r)}"`,
    "Cache-Control": "private, no-store",
  });
  res.send(await certificatePdf(r, settings.certificate.signatories));
});

// ---- "Send me my QR code again" ----
//
// Participants are told to show their registration QR code at the gate, and many will have lost the
// email by the morning of the conference. This lets them ask for it again from /my-qr with the two
// things printed on every confirmation: their ABRSM registration number and the mobile number they
// registered with. The pass only ever goes to the address on the registration, never to one typed in
// here, so knowing someone else's number does not get you their pass.

const qrLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 8,
  message: { error: "Too many attempts. Please wait a few minutes, or call the registration desk." },
});

// Participants write their mobile number with spaces, +91, or a leading 0.
const cleanMobile = (value) => String(value || "").replace(/\D/g, "").slice(-10);

router.post("/my-qr", qrLimit, async (req, res) => {
  const regNo = String(req.body?.regNo || "").trim().toUpperCase().replace(/\s+/g, "");
  const mobile = cleanMobile(req.body?.mobile);
  if (!regNo || mobile.length !== 10) {
    return res.status(400).json({ error: "Enter your registration number and the 10-digit mobile number you registered with." });
  }
  if (!mailEnabled) {
    return res.status(503).json({ error: "Email is not working just now. Please call the registration desk." });
  }

  // Matched on both, so a guessed registration number alone is not enough.
  const r = await Registration.findOne({ regNo, mobile: new RegExp(`${mobile}$`) });
  if (!r) {
    return res.status(404).json({ error: "No registration matches that number and mobile. Check both, or call the registration desk." });
  }
  if (r.status !== "verified") {
    return res.status(400).json({
      error: r.status === "rejected"
        ? "This registration was not confirmed. Please call the registration desk."
        : "Your payment is still being checked, so the pass has not been issued yet. Please call the registration desk.",
    });
  }

  // The same email an organiser sends, QR code and fee receipt included, to the registered address.
  const { sent, error } = await sendPass(r, `${req.protocol}://${req.get("host")}`);
  if (!sent) return res.status(502).json({ error: error || "Could not send the email. Please call the registration desk." });

  // Only enough of the address to recognise it, so the page cannot be used to read someone's email.
  const [name, domain] = r.email.split("@");
  res.json({ ok: true, sentTo: `${name.slice(0, 2)}${"\u2022".repeat(Math.max(3, name.length - 2))}@${domain}` });
});

export default router;
