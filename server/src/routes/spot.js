import crypto from "node:crypto";
import { Router } from "express";
import rateLimit from "express-rate-limit";
import mongoose from "mongoose";
import { FEE, designationText, rupees } from "../../../shared/constants.js";
import { SPOT_FIELDS, cleanDetails, cleanUtr, validateSpot, validateUtr } from "../../../shared/validate.js";
import { Payment, Registration, Settings, nextRegNo } from "../models.js";
import { sendPass } from "../lib/mail.js";
import { newPassToken } from "../lib/pass.js";
import { matchRegistration } from "../lib/statement.js";

// On-spot registration: somebody who turns up at the venue without having registered.
//
//   1. They scan the QR code on the desk's On-spot page, which opens /spot on their own phone, and fill
//      in a short form (no account, no screenshot). They are saved straight away, as pending.
//   2. They pay by UPI and type in the UTR.
//   3. The desk sees them appear, checks the payment and confirms. That one step verifies the payment,
//      issues the Bhojan Pass and records them as arrived, because they are standing at the counter.
//
// A plain UPI payment tells the website nothing, so a person has to look at it. The UTR is always
// recorded, and the next statement upload on the Payments page matches it like any other registration.

export const spotPublic = Router();
export const spotAdmin = Router(); // mounted behind requireAdmin, see routes/admin.js

const originOf = (req) => `${req.protocol}://${req.get("host")}`;
const ARRIVED_BY = "On-spot desk";

// The link in the desk's QR code carries a key, so only somebody who scanned it at the venue can
// register this way. Kept in Settings, so the hosted site and a desk laptop on one database agree on it.
async function spotKey() {
  const s = await Settings.load();
  if (s.spotKey) return s.spotKey;
  await Settings.updateOne({ key: "main", spotKey: { $exists: false } }, { $set: { spotKey: crypto.randomBytes(6).toString("base64url") } });
  return (await Settings.load()).spotKey;
}

const utrTaken = (utr, reg) => Registration.exists({ utr, status: { $ne: "rejected" }, _id: { $ne: reg._id } });
const UTR_TAKEN = "This UTR is already used by another registration. Check the number again.";

const emailPass = (reg, req) => sendPass(reg, originOf(req)).catch((err) => console.error("[spot] pass email:", err));

// ---- Participant's phone ----

// Everyone at the venue shares one wifi address, so this is generous; the key is what keeps others out.
const limiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 1000, message: { error: "Too many attempts. Please ask at the on-spot desk." } });

const publicView = (r) => ({
  token: r.pass.token,
  regNo: r.regNo,
  fullName: r.fullName,
  amount: r.amount,
  utr: r.utr || "",
  status: r.status,
});

spotPublic.post("/spot", limiter, async (req, res) => {
  if (String(req.body?.key || "") !== (await spotKey())) {
    return res.status(403).json({ error: "This link is not valid. Scan the QR code at the on-spot registration desk again." });
  }
  const all = cleanDetails(req.body);
  const details = Object.fromEntries(SPOT_FIELDS.map((k) => [k, all[k]]));
  const fields = validateSpot(all);
  if (Object.keys(fields).length) return res.status(400).json({ error: "Please correct the highlighted fields.", fields });

  const existing = await Registration.findOne({
    status: { $ne: "rejected" },
    $or: [{ email: details.email }, { mobile: details.mobile }],
  });
  if (existing) {
    // Their own unfinished on-spot registration (the page was closed, or opened on another phone): carry on with it.
    if (existing.onSpot && existing.status === "pending" && existing.email === details.email && existing.mobile === details.mobile) {
      existing.set(details);
      await existing.save();
      return res.json(publicView(existing));
    }
    return res.status(409).json({
      error: existing.status === "verified"
        ? `You are already registered (${existing.regNo}). Do not pay again: show your QR code, or give your name, at the registration desk.`
        : `This email or mobile number already has a registration (${existing.regNo}) waiting for its payment to be checked. Please ask at the desk before paying.`,
    });
  }

  const reg = await Registration.create({
    ...details, onSpot: true, amount: FEE, donation: 0, payMode: "upi", regNo: await nextRegNo(), pass: { token: newPassToken() },
  });
  res.status(201).json(publicView(reg));
});

const findByToken = (token) => Registration.findOne({ "pass.token": String(token), onSpot: true });

// Polled by the participant's phone until the desk confirms.
spotPublic.get("/spot/:token", async (req, res) => {
  const r = await findByToken(req.params.token);
  if (!r) return res.status(404).json({ error: "Registration not found." });
  res.json(publicView(r));
});

spotPublic.put("/spot/:token/utr", limiter, async (req, res) => {
  const r = await findByToken(req.params.token);
  if (!r) return res.status(404).json({ error: "Registration not found." });
  if (r.status !== "pending") return res.json(publicView(r));
  const utr = cleanUtr(req.body?.utr);
  const error = validateUtr(utr) || ((await utrTaken(utr, r)) ? UTR_TAKEN : null);
  if (error) return res.status(400).json({ error, fields: { utr: error } });
  r.utr = utr;
  await r.save();
  // Already in an uploaded statement with the right amount: confirmed without waiting for the desk.
  if ((await matchRegistration(r)) === "verified") emailPass(r, req);
  res.json(publicView(r));
});

// ---- Organiser desk ----

const deskView = (r) => ({
  _id: r._id, regNo: r.regNo, fullName: r.fullName, mobile: r.mobile, district: r.district, department: r.department,
  designation: designationText(r), amount: r.amount, utr: r.utr || "", createdAt: r.createdAt,
  arrivedAt: r.checkIn?.at, received: r.received?.foundAt ? r.received.amount : undefined,
});

async function deskState() {
  const [key, waiting, done, doneCount, sums] = await Promise.all([
    spotKey(),
    Registration.find({ onSpot: true, status: "pending" }).sort({ createdAt: 1 }).limit(200).lean(),
    Registration.find({ onSpot: true, status: "verified" }).sort({ reviewedAt: -1 }).limit(200).lean(),
    Registration.countDocuments({ onSpot: true, status: "verified" }),
    Registration.aggregate([{ $match: { onSpot: true, status: "verified" } }, { $group: { _id: null, amount: { $sum: "$amount" } } }]),
  ]);
  return {
    key,
    site: (process.env.PUBLIC_URL || "").replace(/\/+$/, ""),
    waiting: waiting.map(deskView),
    done: done.map(deskView),
    doneCount,
    collected: sums[0]?.amount || 0,
  };
}

spotAdmin.get("/", async (req, res) => res.json(await deskState()));

async function findPending(req, res) {
  const r = mongoose.isValidObjectId(req.params.id) ? await Registration.findOne({ _id: req.params.id, onSpot: true }) : null;
  if (!r) res.status(404).json({ error: "Not found." });
  else if (r.status !== "pending") res.status(409).json({ error: `${r.fullName} has already been ${r.status === "verified" ? "confirmed" : "removed"}.` });
  else return r;
  return null;
}

// The desk has seen the payment: verified, pass issued and arrived, in one step.
spotAdmin.post("/:id/confirm", async (req, res) => {
  const r = await findPending(req, res);
  if (!r) return;
  const utr = cleanUtr(req.body?.utr || r.utr);
  const error = validateUtr(utr) || ((await utrTaken(utr, r)) ? UTR_TAKEN : null);
  if (error) return res.status(400).json({ error });
  const paid = await Payment.findOne({ utr }).lean();
  if (paid && paid.amount !== r.amount) {
    return res.status(400).json({ error: `The bank statement shows ${rupees(paid.amount)} for this UTR, not ${rupees(r.amount)}. Open it in Registrations to accept that amount.` });
  }

  r.utr = utr;
  await r.save();
  if ((await matchRegistration(r)) !== "verified") {
    const now = new Date();
    // Only while still pending, so two desks pressing the button together confirm (and email) once.
    const updated = await Registration.updateOne(
      { _id: r._id, status: "pending" },
      { $set: { status: "verified", reviewedAt: now, "pass.issuedAt": now, checkIn: { at: now, byName: ARRIVED_BY, mode: "manual" } } }
    );
    if (!updated.modifiedCount) return res.json(await deskState());
  }
  emailPass(await Registration.findById(r._id), req);
  res.json(await deskState());
});

// Somebody who left without paying, or filled the form in twice. Kept as rejected, without an email.
spotAdmin.post("/:id/remove", async (req, res) => {
  const r = await findPending(req, res);
  if (!r) return;
  r.status = "rejected";
  r.adminNote = "Removed at the on-spot desk (not paid).";
  r.reviewedAt = new Date();
  await r.save();
  res.json(await deskState());
});
