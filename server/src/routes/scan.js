import { Router } from "express";
import rateLimit from "express-rate-limit";
import { designationText } from "../../../shared/constants.js";
import { DemoRegistration, Registration, Scanner } from "../models.js";
import { requireScanner, scannerToken } from "../lib/auth.js";

// The scanning app the gate workers use on the day of the conference (client/src/pages/Scan.jsx).
// Each worker signs in with the code an admin gives them, then scans Bhojan Pass QR codes at the entrance.
// The first scan of a pass records the participant as having arrived; later scans say it was already used.
const router = Router();

// How long after a scan the same worker can take it back (a pass scanned by mistake).
const UNDO_MS = 10 * 60 * 1000;

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// A demo scanner works on the made-up demo participants (lib/demo.js); everything below is otherwise
// identical, so what the organisers are shown is the real app and the real code path.
const modelFor = (scanner) => (scanner.demo ? DemoRegistration : Registration);

// What the worker's phone read: the pass link ("https://.../pass/<token>"), or the token on its own.
function passTokenOf(raw) {
  const text = String(raw || "").trim();
  if (!text || text.length > 300) return null;
  const token = text.includes("/") ? text.split(/[?#]/)[0].replace(/\/+$/, "").split("/").pop() : text;
  return /^[A-Za-z0-9_-]{8,40}$/.test(token) ? token : null;
}

// What the worker sees about the participant. Nothing here identifies them beyond what's printed on the pass.
const brief = (r) => ({
  _id: r._id,
  regNo: r.regNo,
  fullName: r.fullName,
  designation: designationText(r),
  district: r.district,
  institution: String(r.institution || "").split("\n")[0],
  status: r.status,
  checkIn: r.checkIn?.at ? { at: r.checkIn.at, byName: r.checkIn.byName, mode: r.checkIn.mode } : null,
});

async function counts(scanner) {
  const Model = modelFor(scanner);
  const [verified, arrived, mine] = await Promise.all([
    Model.countDocuments({ status: "verified" }),
    Model.countDocuments({ "checkIn.at": { $ne: null } }),
    Model.countDocuments({ "checkIn.by": scanner._id }),
  ]);
  return { verified, arrived, mine, demo: Boolean(scanner.demo) };
}

// ---- Sign in ----

router.post(
  "/scan/login",
  // Generous, because every worker at the venue signs in from the same wifi (one IP), but still nothing
  // against guessing: a code is one of 32^6 (about a billion) combinations.
  rateLimit({ windowMs: 15 * 60 * 1000, limit: 100, message: { error: "Too many attempts. Wait a few minutes, or ask the organiser desk." } }),
  async (req, res) => {
    const code = String(req.body?.code || "").trim().toUpperCase().replace(/\s+/g, "");
    const scanner = code.length >= 4 && code.length <= 12 ? await Scanner.findOne({ code }) : null;
    if (!scanner) return res.status(401).json({ error: "That code is not recognised. Check it with the organiser desk." });
    if (!scanner.active) return res.status(403).json({ error: "This code has been turned off. Ask the organiser desk for a new one." });
    scanner.lastSeenAt = new Date();
    await scanner.save();
    res.json({
      token: scannerToken(scanner),
      scanner: { name: scanner.name, demo: Boolean(scanner.demo) },
      counts: await counts(scanner),
    });
  }
);

// Everything below needs a scanner token.
router.use("/scan", requireScanner);

router.get("/scan/me", async (req, res) => {
  await Scanner.updateOne({ _id: req.scanner._id }, { $set: { lastSeenAt: new Date() } });
  res.json({ scanner: { name: req.scanner.name, demo: Boolean(req.scanner.demo) }, counts: await counts(req.scanner) });
});

// ---- Scanning ----

// Records the arrival. Two workers scanning the same pass at the same moment is safe: the update only
// applies when no check-in is recorded yet, so the second one is told it was already scanned.
async function checkIn(r, scanner, mode) {
  const Model = modelFor(scanner);
  const at = new Date();
  const updated = await Model.findOneAndUpdate(
    { _id: r._id, status: "verified", "checkIn.at": null },
    { $set: { checkIn: { at, by: scanner._id, byName: scanner.name, mode } } },
    { returnDocument: "after" }
  );
  if (updated) return { result: "ok", participant: brief(updated) };
  const fresh = await Model.findById(r._id);
  return { result: "already", participant: brief(fresh) };
}

// The worker's phone scanned a QR code, or they picked the participant out of the list by hand.
router.post("/scan/check-in", async (req, res) => {
  const { raw, regNo } = req.body || {};
  if (!raw && !regNo) return res.status(400).json({ error: "Nothing to check in." });
  const mode = raw ? "qr" : "manual";

  // Any other QR code the camera happens to catch (a UPI code, a poster, a product label) reads as unknown.
  const token = raw ? passTokenOf(raw) : null;
  if (raw && !token) return res.json({ result: "unknown" });

  const Model = modelFor(req.scanner);
  const r = token
    ? await Model.findOne({ "pass.token": token })
    : await Model.findOne({ regNo: String(regNo).trim().toUpperCase() });

  if (!r) return res.json({ result: "unknown" });
  if (r.status !== "verified") return res.json({ result: "not-valid", participant: brief(r) });
  // A pass link that was never issued doesn't open the gate, the same as the pass page itself refusing it.
  // Picking someone out of the confirmed list by hand doesn't need an issued pass: the desk has already
  // confirmed their payment, they may simply never have received the email.
  if (mode === "qr" && !r.pass?.issuedAt) return res.json({ result: "no-pass", participant: brief(r) });

  const outcome = await checkIn(r, req.scanner, mode);
  res.json({ ...outcome, counts: await counts(req.scanner) });
});

// Find a participant by name, registration number or mobile, for a pass that can't be scanned
// (a damaged printout, a phone that won't show the QR code).
router.get("/scan/lookup", async (req, res) => {
  const term = String(req.query.q || "").trim();
  if (term.length < 3) return res.json({ items: [] });
  const rx = new RegExp(escapeRegex(term), "i");
  const items = await modelFor(req.scanner).find({
    status: "verified",
    $or: ["regNo", "fullName", "mobile"].map((f) => ({ [f]: rx })),
  })
    .sort({ fullName: 1 })
    .limit(12);
  res.json({ items: items.map(brief) });
});

// Take back a check-in this worker made in the last few minutes (scanned the wrong person's pass).
router.post("/scan/undo", async (req, res) => {
  const Model = modelFor(req.scanner);
  const r = await Model.findOne({ regNo: String(req.body?.regNo || "").trim().toUpperCase() });
  if (!r?.checkIn?.at) return res.status(404).json({ error: "That pass is not checked in." });
  if (String(r.checkIn.by) !== String(req.scanner._id)) {
    return res.status(403).json({ error: `${r.checkIn.byName || "Another worker"} scanned this pass. Ask the organiser desk to undo it.` });
  }
  if (Date.now() - r.checkIn.at.getTime() > UNDO_MS) {
    return res.status(400).json({ error: "Too long ago to undo here. Ask the organiser desk." });
  }
  await Model.updateOne({ _id: r._id }, { $unset: { checkIn: "" } });
  res.json({ ok: true, participant: brief(await Model.findById(r._id)), counts: await counts(req.scanner) });
});

export default router;
