import { Router } from "express";
import rateLimit from "express-rate-limit";
import { FEE, UPI, bankOf, designationText } from "../../../shared/constants.js";
import { DemoRegistration, Registration, Settings } from "../models.js";
import { sendFile } from "../lib/files.js";
import { mailEnabled } from "../lib/mail.js";
import { certificateFilename, certificatePdf } from "../lib/certificate.js";
import { newPassToken, passQrPng } from "../lib/pass.js";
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

// ---- "Show me my QR code" ----
//
// Participants are told to show their registration QR code at the gate, and many will have lost the
// email by the morning of the conference. /my-qr gives it straight back on the screen once they enter
// the two things printed on every confirmation: their ABRSM registration number and the mobile number
// they registered with. Nothing is emailed, so it works at the gate on a phone with no signal to spare
// and nobody waits for a message to arrive.

// Guessing a mobile number against a known registration number is the only attack here, so the limit is
// about stopping that rather than about the cost of the request.
const qrLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  message: { error: "Too many attempts. Please wait a few minutes, or ask at the registration counter." },
});

// Participants write their mobile number with spaces, +91, or a leading 0.
const cleanMobile = (value) => String(value || "").replace(/\D/g, "").slice(-10);

// And they write their registration number every way it can be written: "ABRSM26-0001", "ABRSM26-001",
// "abrsm26-1", "0001", "1". Only the number at the end identifies the registration, so that is what is
// taken and padded back to the four digits the stored numbers use. Returns null when there is no number
// in what they typed at all.
function regNoDigits(value) {
  const text = String(value || "").trim();
  // After the last dash when there is one, so the "26" in the prefix is never mistaken for the number.
  const tail = text.includes("-") ? text.slice(text.lastIndexOf("-") + 1) : text;
  const digits = tail.replace(/\D/g, "");
  return digits ? digits.replace(/^0+/, "").padStart(4, "0") : null;
}

// Gives a confirmed registration a pass if it does not have one yet, so its QR code can be shown and
// will scan at the gate. Mirrors what an organiser sending the pass by email does.
async function issuePass(r) {
  if (!r.pass?.token) r.set("pass.token", newPassToken());
  if (!r.pass?.issuedAt) r.set("pass.issuedAt", new Date());
  await r.save();
}

router.post("/my-qr", qrLimit, async (req, res) => {
  const digits = regNoDigits(req.body?.regNo);
  const mobile = cleanMobile(req.body?.mobile);
  if (!digits || mobile.length !== 10) {
    return res.status(400).json({ error: "Enter your registration number and the 10-digit mobile number you registered with." });
  }
  // Matched on the number at the end, so any way of writing the prefix finds the same registration.
  // Both digits and mobile are stripped to digits above, so neither can carry anything into the regex.
  const byNumber = await Registration.findOne({ regNo: new RegExp(`-${digits}$`) });
  if (!byNumber) {
    return res.status(404).json({ error: `No registration has the number ${digits}. Check the number on your confirmation, or ask at the registration counter.` });
  }
  // Telling them which of the two is wrong is worth far more at a counter than the little it gives away:
  // the registration numbers run in order and are on every pass, so it is the mobile that is the secret.
  const r = cleanMobile(byNumber.mobile) === mobile ? byNumber : null;
  if (!r) {
    return res.status(404).json({ error: "That mobile number does not match this registration. Use the number you registered with, or ask at the registration counter." });
  }
  if (r.status !== "verified") {
    return res.status(400).json({
      error: r.status === "rejected"
        ? "This registration was not confirmed. Please ask at the registration counter."
        : "Your payment is still being checked, so the pass has not been issued yet. Please ask at the registration counter.",
    });
  }

  // The pass has to exist before its QR code can be shown: a registration confirmed by an organiser who
  // never sent the email has a token but no issue date, and the gate refuses a pass that was never issued.
  if (!r.pass?.token || !r.pass?.issuedAt) {
    await issuePass(r);
  }

  res.json({
    ok: true,
    regNo: r.regNo,
    fullName: r.fullName,
    // The page shows the QR from /api/pass/<token>/qr.png and links to the full pass.
    token: r.pass.token,
  });
});

export default router;
