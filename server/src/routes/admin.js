import crypto from "node:crypto";
import { Router } from "express";
import rateLimit from "express-rate-limit";
import mongoose from "mongoose";
import {
  CADRES, FEE, MAX_DONATION, PAY_MODES, STATUSES, UPI, bankOf, designationText, labelOf, rupees, universityText,
} from "../../../shared/constants.js";
import { Campaign, DemoRegistration, Payment, Registration, Scanner, Settings, User, newScannerCode } from "../models.js";
import { cleanUtr, validEmail, validateUtr } from "../../../shared/validate.js";
import { deleteFile, saveFile, sendFile, uploader } from "../lib/files.js";
import { campaignSummary, emailFor, loadAttachments, queueCampaign, stopCampaign } from "../lib/campaign.js";
import { deskMode, joinNetwork, networkState } from "../lib/network.js";
import { mailEnabled, mailQuota, notify, sendCampaignEmail, sendCertificate, sendPass } from "../lib/mail.js";
import { bulkStatus, ensurePassToken, queueBulk, stopBulk } from "../lib/bulk.js";
import { certificateFilename, certificatePdf } from "../lib/certificate.js";
import { newPassToken } from "../lib/pass.js";
import { spotAdmin } from "./spot.js";
import { payeeOf, receiptFilename, receiptPdf } from "../lib/receipt.js";
import { requireAdmin, signToken } from "../lib/auth.js";
import { clearDemo, demoState, resetDemo } from "../lib/demo.js";
import { xlsx } from "../lib/xlsx.js";
import {
  COLUMNS, matchAll, matchRegistration, readStatement, releasePayment, savePayments, suggestionsFor, waitingFilter,
} from "../lib/statement.js";

const router = Router();
const { ADMIN_PASSWORD } = process.env;

const originOf = (req) => `${req.protocol}://${req.get("host")}`;
const sha = (s) => crypto.createHash("sha256").update(String(s)).digest();

router.post(
  "/login",
  rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, message: { error: "Too many attempts. Try again in 15 minutes." } }),
  (req, res) => {
    if (!crypto.timingSafeEqual(sha(req.body?.password ?? ""), sha(ADMIN_PASSWORD))) {
      return res.status(401).json({ error: "Incorrect password." });
    }
    res.json({ token: signToken({ role: "admin" }, "12h") });
  }
);

// Everything below needs an admin token (participant tokens are refused).
router.use(requireAdmin);

router.use("/spot", spotAdmin);

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function buildFilter({ status, district, cadre, q }) {
  const filter = {};
  if (STATUSES.includes(status)) filter.status = status;
  if (district) filter.district = String(district);
  if (cadre && CADRES.some((c) => c.value === cadre)) filter.cadre = String(cadre);
  const term = String(q || "").trim();
  if (term) {
    const rx = new RegExp(escapeRegex(term), "i");
    filter.$or = ["regNo", "fullName", "email", "mobile", "utr", "university", "universityOther", "department", "institution"].map((f) => ({ [f]: rx }));
  }
  return filter;
}

async function findReg(req, res) {
  const r = mongoose.isValidObjectId(req.params.id) ? await Registration.findById(req.params.id) : null;
  if (!r) res.status(404).json({ error: "Not found." });
  return r;
}

router.get("/stats", async (req, res) => {
  const [byStatus, byDistrict] = await Promise.all([
    Registration.aggregate([
      {
        $group: {
          _id: "$status",
          n: { $sum: 1 },
          amount: { $sum: { $ifNull: ["$amount", FEE] } },
          donation: { $sum: { $ifNull: ["$donation", 0] } },
        },
      },
    ]),
    Registration.aggregate([
      { $match: { status: { $ne: "rejected" } } },
      { $group: { _id: "$district", n: { $sum: 1 } } },
      { $sort: { n: -1 } },
    ]),
  ]);
  const arrived = await Registration.countDocuments({ "checkIn.at": { $ne: null } });
  const counts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  const verified = { amount: 0, donation: 0 };
  for (const x of byStatus) {
    counts[x._id] = x.n;
    if (x._id === "verified") Object.assign(verified, x);
  }
  res.json({
    ...counts,
    total: counts.pending + counts.verified + counts.rejected,
    collected: verified.amount,
    donations: verified.donation,
    arrived,
    byDistrict: byDistrict.map((d) => ({ district: d._id, count: d.n })),
    mailEnabled,
  });
});

router.get("/registrations", async (req, res) => {
  const limit = 50;
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const filter = buildFilter(req.query);
  const [items, total] = await Promise.all([
    Registration.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    Registration.countDocuments(filter),
  ]);
  res.json({ items, total, page, pages: Math.max(1, Math.ceil(total / limit)) });
});

router.get("/registrations/:id", async (req, res) => {
  const r = await findReg(req, res);
  if (r) res.json(r);
});

router.get("/registrations/:id/receipt", async (req, res) => {
  const r = await findReg(req, res);
  if (r) await sendFile(r.receipt?.fileId, res, `${r.regNo}-receipt`);
});

router.patch("/registrations/:id", async (req, res) => {
  const r = await findReg(req, res);
  if (!r) return;
  const { status, adminNote, amount } = req.body || {};
  if (status !== undefined && !STATUSES.includes(status)) return res.status(400).json({ error: "Invalid status." });
  // Verifying with the amount the statement shows, when it differs from what the participant entered.
  if (amount !== undefined) {
    if (status !== "verified" || !Number.isInteger(amount) || amount < FEE || amount > FEE + MAX_DONATION) {
      return res.status(400).json({ error: `Enter the amount received, at least ${rupees(FEE)}.` });
    }
    r.amount = amount;
    r.donation = amount - FEE;
  }

  const changed = status && status !== r.status;
  if (status) r.status = status;
  if (adminNote !== undefined) r.adminNote = String(adminNote).slice(0, 500);
  if (changed) r.reviewedAt = status === "pending" ? undefined : new Date();
  if (r.status === "verified" && !r.pass?.token) r.set("pass.token", newPassToken());
  if (changed && status === "rejected") await releasePayment(r);
  await r.save();

  // Verifying sends the Bhojan Pass straight away; rejecting tells the participant why.
  let emailed = false, error;
  if (changed && status === "verified") ({ sent: emailed, error } = await sendPass(r, originOf(req)));
  if (changed && status === "rejected") emailed = await notify("rejected", r);
  res.json({ registration: await Registration.findById(r._id), emailed, error });
});

// Set or correct the UTR (e.g. read from the screenshot, or a typo), then look for it in the uploaded statements.
router.put("/registrations/:id/utr", async (req, res) => {
  const r = await findReg(req, res);
  if (!r) return;
  if (r.status !== "pending") return res.status(400).json({ error: "Only a pending registration's UTR can be changed." });
  const utr = cleanUtr(req.body?.utr);
  const invalid = validateUtr(utr, r.payMode);
  if (invalid) return res.status(400).json({ error: invalid });
  const other = await Registration.findOne({ utr, _id: { $ne: r._id }, status: { $ne: "rejected" } });
  if (other) return res.status(409).json({ error: `This UTR is already used by registration ${other.regNo} (${other.fullName}).` });

  if (utr !== r.utr) await releasePayment(r);
  r.utr = utr;
  await r.save();
  const found = await matchRegistration(r);
  const { sent: emailed, error } = found === "verified" ? await sendPass(r, originOf(req)) : {};
  res.json({ registration: await Registration.findById(r._id), found, emailed, error });
});

// Correct the amount when a participant entered one amount and paid another: the Sahay Shulk is what is above the fee,
// and the fee receipt shows the new amount. A pending registration whose statement payment now matches is verified and
// emailed its Bhojan Pass, as when verifying by hand.
router.put("/registrations/:id/amount", async (req, res) => {
  const r = await findReg(req, res);
  if (!r) return;
  const amount = Number(req.body?.amount);
  if (!Number.isInteger(amount) || amount < FEE || amount > FEE + MAX_DONATION) {
    return res.status(400).json({ error: `Enter the amount paid in whole rupees, at least ${rupees(FEE)}.` });
  }
  r.amount = amount;
  r.donation = amount - FEE;
  const verify = r.status === "pending" && r.received?.foundAt && r.received.amount === amount;
  if (verify) {
    r.status = "verified";
    r.reviewedAt = new Date();
    if (!r.pass?.token) r.set("pass.token", newPassToken());
  }
  await r.save();
  let emailed = false, error;
  if (verify) ({ sent: emailed, error } = mailEnabled ? await sendPass(r, originOf(req)) : { sent: false, error: NO_MAIL });
  res.json({ registration: await Registration.findById(r._id), verified: Boolean(verify), emailed, error });
});

// Statement credits nobody has claimed that look like this participant's payment.
router.get("/registrations/:id/suggestions", async (req, res) => {
  const r = await findReg(req, res);
  if (r) res.json({ items: r.received?.foundAt ? [] : await suggestionsFor(r) });
});

// Correct a mistyped email. The participant's account changes too, so they log in with the new email
// and every later email (pass, certificate, password reset) goes there.
router.put("/registrations/:id/email", async (req, res) => {
  const r = await findReg(req, res);
  if (!r) return;
  const email = String(req.body?.email || "").trim().toLowerCase();
  if (!validEmail(email)) return res.status(400).json({ error: "Enter a valid email address." });
  if (email === r.email) return res.json({ registration: r });

  const [otherUser, otherReg] = await Promise.all([
    User.findOne(r.user ? { email, _id: { $ne: r.user } } : { email }),
    Registration.findOne({ email, _id: { $ne: r._id }, status: { $ne: "rejected" } }),
  ]);
  if (otherUser || otherReg) {
    return res.status(409).json({ error: `${email} is already used by ${otherReg ? `registration ${otherReg.regNo}` : "another account"}.` });
  }

  if (r.user) {
    try {
      await User.updateOne({ _id: r.user }, { $set: { email } });
    } catch (err) {
      if (err.code === 11000) return res.status(409).json({ error: `${email} is already used by another account.` });
      throw err;
    }
  }
  r.email = email;
  await r.save();
  res.json({ registration: await Registration.findById(r._id) });
});

// Send (or resend) one participant's Bhojan Pass by email. Without email set up, the pass is still
// issued and shows in the participant's account.
router.post("/registrations/:id/pass", async (req, res) => {
  const r = await findReg(req, res);
  if (!r) return;
  if (r.status !== "verified") return res.status(400).json({ error: "Verify the payment before sending the Bhojan Pass." });
  await ensurePassToken(r);
  const result = await sendPass(r, originOf(req));
  res.json({ registration: await Registration.findById(r._id), emailed: result.sent, error: result.error });
});

// The fee receipt PDF that goes out with the Bhojan Pass.
router.get("/registrations/:id/fee-receipt", async (req, res) => {
  const r = await findReg(req, res);
  if (!r) return;
  if (r.status !== "verified") return res.status(400).json({ error: "The fee receipt is issued once the payment is verified." });
  res.set({ "Content-Type": "application/pdf", "Content-Disposition": `inline; filename="${receiptFilename(r)}"` });
  res.send(await receiptPdf(r, payeeOf(await Settings.load())));
});

router.get("/registrations/:id/certificate", async (req, res) => {
  const r = await findReg(req, res);
  if (!r) return;
  const s = await Settings.load();
  res.set({ "Content-Type": "application/pdf", "Content-Disposition": `inline; filename="${certificateFilename(r)}"` });
  res.send(await certificatePdf(r, s.certificate?.signatories));
});

router.post("/registrations/:id/certificate", async (req, res) => {
  const r = await findReg(req, res);
  if (!r) return;
  if (r.status !== "verified") return res.status(400).json({ error: "Certificates are sent only for confirmed registrations." });
  await ensurePassToken(r);
  const s = await Settings.load();
  const result = await sendCertificate(r, { origin: originOf(req), signatories: s.certificate?.signatories });
  res.status(result.sent ? 200 : 502).json({ registration: await Registration.findById(r._id), error: result.error });
});

router.delete("/registrations/:id", async (req, res) => {
  const r = await findReg(req, res);
  if (!r) return;
  await deleteFile(r.receipt?.fileId);
  await releasePayment(r);
  await r.deleteOne();
  res.json({ ok: true });
});

// Check a participant in by hand, from their registration (their pass couldn't be scanned at the gate).
router.post("/registrations/:id/check-in", async (req, res) => {
  const r = await findReg(req, res);
  if (!r) return;
  if (r.status !== "verified") return res.status(400).json({ error: "Only a verified registration can be checked in." });
  if (r.checkIn?.at) return res.status(409).json({ error: `Already checked in at ${istTime(r.checkIn.at)} by ${r.checkIn.byName || "a gate worker"}.` });
  r.set("checkIn", { at: new Date(), byName: "Organiser desk", mode: "manual" });
  await r.save();
  res.json({ registration: await Registration.findById(r._id) });
});

// Undo a check-in (the wrong pass was scanned, or someone was checked in twice under two registrations).
router.delete("/registrations/:id/check-in", async (req, res) => {
  const r = await findReg(req, res);
  if (!r) return;
  await Registration.updateOne({ _id: r._id }, { $unset: { checkIn: "" } });
  res.json({ registration: await Registration.findById(r._id) });
});

// ---- Payment statements: upload, match UTRs to registrations, list and download (see lib/statement.js) ----

const STATEMENT_TYPES = [
  "text/csv", "application/csv", "text/comma-separated-values", "text/plain", "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/octet-stream", "",
];

// Pending registrations that can't be matched yet: their UTR isn't in any statement, or they have no UTR.
const notFoundFilter = { $or: [waitingFilter(), { status: "pending", $or: [{ utr: { $exists: false } }, { utr: "" }] }] };

router.post(
  "/statement",
  uploader(STATEMENT_TYPES, "Upload the statement downloaded from PhonePe or the bank (.csv or .xlsx).").single("statement"),
  async (req, res) => {
    if (!req.file) return res.status(400).json({ error: "Choose the statement file to upload." });
    const { credits, debits, unreadable } = readStatement(req.file.buffer);
    const added = await savePayments(credits);
    const { verified, differs, linked, byName } = await matchAll();
    // Bhojan Passes go out by themselves, within the daily email limit.
    if (verified.length && mailEnabled) await queueBulk("passes", originOf(req));
    const [unregistered, notFound] = await Promise.all([
      Payment.countDocuments({ registration: { $exists: false } }),
      Registration.countDocuments(notFoundFilter),
    ]);
    res.json({
      credits: credits.length, added, debits, unreadable,
      verified: verified.length,
      linked: linked.length, byName,
      differs: differs.map((r) => ({ _id: r._id, regNo: r.regNo, fullName: r.fullName, amount: r.amount, received: r.received.amount })),
      unregistered, notFound, mailEnabled,
    });
  }
);

const VIEWS = {
  matched: { "reg._id": { $exists: true }, $expr: { $eq: ["$amount", "$reg.amount"] } },
  differs: { "reg._id": { $exists: true }, $expr: { $ne: ["$amount", "$reg.amount"] } },
  unregistered: { "reg._id": { $exists: false } },
};

// ?from=2026-11-07&to=2026-11-08 (days in India, both included) → { $gte, $lt } for a date field, or undefined.
function dateRange({ from, to }) {
  const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? new Date(`${v}T00:00:00+05:30`) : null);
  const start = day(from), end = day(to);
  if (!start && !end) return undefined;
  return { ...(start && { $gte: start }), ...(end && { $lt: new Date(end.getTime() + 864e5) }) };
}

// Statement credits with the registration each one paid for.
const paymentsWithReg = (match = {}) => [
  { $lookup: { from: "registrations", localField: "registration", foreignField: "_id", as: "reg" } },
  { $set: { reg: { $first: "$reg" } } },
  { $match: match },
  { $project: { "reg.receipt": 0, "reg.pass": 0, "reg.certificate": 0 } },
  { $sort: { paidAt: -1, _id: -1 } },
];

router.get("/payments", async (req, res) => {
  const limit = 50;
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const view = String(req.query.view || "");
  const term = String(req.query.q || "").trim();
  const rx = term && new RegExp(escapeRegex(term), "i");
  // The date range applies to when the payment was made, and to when a registration was submitted.
  const range = dateRange(req.query);
  const inRange = range ? { paidAt: range } : {};
  const notFound = range ? { $and: [notFoundFilter, { createdAt: range }] } : notFoundFilter;

  const [counts, days] = await Promise.all([
    Promise.all([
      Payment.countDocuments(inRange).then((n) => ["all", n]),
      ...Object.entries(VIEWS).map(([k, m]) =>
        Payment.aggregate([{ $match: inRange }, ...paymentsWithReg(m), { $count: "n" }]).then((x) => [k, x[0]?.n || 0])),
      Registration.countDocuments(notFound).then((n) => ["notFound", n]),
    ]).then(Object.fromEntries),
    // The days the uploaded statements have payments on, to see which days are still to be uploaded.
    Payment.aggregate([
      { $match: { paidAt: { $exists: true } } },
      { $group: { _id: { $dateToString: { date: "$paidAt", format: "%Y-%m-%d", timezone: "Asia/Kolkata" } }, n: { $sum: 1 } } },
      { $sort: { _id: 1 } },
    ]).then((x) => x.map((d) => ({ day: d._id, n: d.n }))),
  ]);

  if (view === "notFound") {
    const filter = rx ? { $and: [notFound, { $or: ["regNo", "fullName", "mobile", "utr"].map((f) => ({ [f]: rx })) }] } : notFound;
    const [items, total] = await Promise.all([
      Registration.find(filter, "regNo fullName mobile utr amount payMode createdAt").sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      Registration.countDocuments(filter),
    ]);
    return res.json({ kind: "registrations", items, total, page, pages: Math.max(1, Math.ceil(total / limit)), counts, days });
  }

  const match = { ...(VIEWS[view] || {}) };
  if (rx) match.$or = ["utr", "details", "txnId", "reg.regNo", "reg.fullName"].map((f) => ({ [f]: rx }));
  const [{ items, total }] = await Payment.aggregate([
    { $match: inRange },
    ...paymentsWithReg(match),
    { $facet: { items: [{ $skip: (page - 1) * limit }, { $limit: limit }], total: [{ $count: "n" }] } },
    { $project: { items: 1, total: { $ifNull: [{ $first: "$total.n" }, 0] } } },
  ]);
  res.json({ kind: "payments", items, total, page, pages: Math.max(1, Math.ceil(total / limit)), counts, days });
});

const resultOf = (p) =>
  !p.reg ? "Not registered"
  : p.reg.amount !== p.amount ? `Amount differs: registered ${rupees(p.reg.amount)}`
  : p.reg.status === "verified" ? (p.reg.received?.byName ? "Verified (matched by name)" : "Verified")
  : p.reg.status;

// The uploaded statements as one Excel file, in PhonePe's columns, with the matching registration added on the right.
router.get("/payments/export.xlsx", async (req, res) => {
  const range = dateRange(req.query);
  const payments = await Payment.aggregate([{ $match: range ? { paidAt: range } : {} }, ...paymentsWithReg(VIEWS[req.query.view] || {})]);
  const header = [...COLUMNS.map(([, name]) => name), "Reg No", "Participant", "Mobile", "Registered amount", "Result"];
  const rows = payments.map((p) => [
    p.date, p.time, p.details, p.txnId, p.utr, "CREDIT", p.instrument, p.amount,
    p.reg?.regNo, p.reg?.fullName, p.reg?.mobile, p.reg?.amount, resultOf(p),
  ]);
  const stamp = new Date().toISOString().slice(0, 10);
  res.set({
    "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "Content-Disposition": `attachment; filename="abrsm-payments-${stamp}.xlsx"`,
  });
  res.send(xlsx("Payments", [header, ...rows], [14, 10, 42, 26, 15, 16, 28, 10, 15, 32, 12, 18, 30]));
});

// ---- Bulk emails (Bhojan Pass broadcast, certificates), sent in daily phases: see lib/bulk.js ----

const NO_MAIL = "Email is not set up on the server (BREVO_API_KEY).";

async function passSummary() {
  const [verified, sent, failed, status] = await Promise.all([
    Registration.countDocuments({ status: "verified" }),
    Registration.countDocuments({ status: "verified", "pass.emailedAt": { $exists: true } }),
    Registration.countDocuments({ status: "verified", "pass.emailedAt": { $exists: false }, "pass.lastError": { $exists: true } }),
    bulkStatus("passes"),
  ]);
  return { verified, sent, failed, ...status, mailEnabled };
}

router.get("/passes", async (req, res) => res.json(await passSummary()));

// Emails the Bhojan Pass to every verified participant who hasn't been emailed yet, within the daily limit.
router.post("/passes/send", async (req, res) => {
  if (!mailEnabled) return res.status(400).json({ error: NO_MAIL });
  await queueBulk("passes", originOf(req));
  res.json(await passSummary());
});

router.post("/passes/stop", async (req, res) => {
  await stopBulk("passes");
  res.json(await passSummary());
});

// ---- Certificates: emailed to every confirmed participant after the conference ----

async function certificateSummary() {
  const [s, verified, sent, failed, status] = await Promise.all([
    Settings.load(),
    Registration.countDocuments({ status: "verified" }),
    Registration.countDocuments({ status: "verified", "certificate.emailedAt": { $exists: true } }),
    Registration.countDocuments({ status: "verified", "certificate.emailedAt": { $exists: false }, "certificate.lastError": { $exists: true } }),
    bulkStatus("certificates"),
  ]);
  return { releasedAt: s.certificate?.releasedAt || null, verified, sent, failed, ...status, mailEnabled };
}

router.get("/certificates", async (req, res) => res.json(await certificateSummary()));

router.get("/certificates/preview", async (req, res) => {
  const s = await Settings.load();
  const sample = (await Registration.findOne({ status: "verified", "checkIn.at": { $exists: true } }).sort({ createdAt: 1 })) || {
    regNo: "ABRSM26-0000", fullName: "Participant Name", designation: "assistant_professor", institution: "Name of the College, City",
  };
  res.set({ "Content-Type": "application/pdf", "Content-Disposition": 'inline; filename="certificate-preview.pdf"' });
  res.send(await certificatePdf(sample, s.certificate?.signatories));
});

router.post("/certificates/send", async (req, res) => {
  if (!mailEnabled) return res.status(400).json({ error: NO_MAIL });
  const s = await Settings.load();
  if (!s.certificate?.releasedAt) {
    s.set("certificate.releasedAt", new Date());
    await s.save();
  }
  await queueBulk("certificates", originOf(req));
  res.json(await certificateSummary());
});

router.post("/certificates/stop", async (req, res) => {
  await stopBulk("certificates");
  res.json(await certificateSummary());
});

const istTime = (d) => (d ? new Date(d).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }) : "");

function sendCsv(res, name, cols, rows) {
  const cell = (v) => {
    let s = v == null ? "" : String(v);
    if (/^[=+\-@]/.test(s)) s = "'" + s; // stop spreadsheet formula injection
    return `"${s.replace(/"/g, '""')}"`;
  };
  const csv = [cols.map((c) => cell(c[0])), ...rows.map((r) => cols.map((c) => cell(c[1](r))))]
    .map((line) => line.join(","))
    .join("\r\n");
  const stamp = new Date().toISOString().slice(0, 10);
  res.set({
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": `attachment; filename="${name}-${stamp}.csv"`,
  });
  res.send("\uFEFF" + csv); // BOM so Excel shows Gujarati correctly
}

router.get("/export.csv", async (req, res) => {
  const rows = await Registration.find(buildFilter(req.query)).sort({ createdAt: 1 }).lean();
  const cols = [
    ["Reg No", (r) => r.regNo],
    ["Status", (r) => r.status],
    ["Submitted", (r) => istTime(r.createdAt)],
    ["Full Name", (r) => r.fullName],
    ["Email", (r) => r.email],
    ["Mobile", (r) => r.mobile],
    ["Alternative Contact", (r) => r.altContact],
    ["Cadre", (r) => labelOf(CADRES, r.cadre)],
    ["District", (r) => r.district],
    ["Designation", (r) => designationText(r)],
    ["Field of Study", (r) => r.fieldOfStudy],
    ["Organizational Responsibility", (r) => r.orgResponsibility],
    ["University", (r) => r.university && universityText(r)],
    ["College / Department", (r) => r.department],
    ["Institution Address", (r) => r.institution],
    ["Residential Address", (r) => r.residentialAddress],
    ["Bhojan Pass Fee", () => FEE],
    ["Sahay Shulk", (r) => r.donation || 0],
    ["Payment mode", (r) => PAY_MODES[r.payMode] || PAY_MODES.upi],
    ["Total Paid", (r) => r.amount],
    ["UTR", (r) => r.utr],
    ["Received (statement)", (r) => r.received?.amount],
    ["Bhojan Pass emailed", (r) => istTime(r.pass?.emailedAt)],
    ["Certificate emailed", (r) => istTime(r.certificate?.emailedAt)],
    ["Arrived at", (r) => istTime(r.checkIn?.at)],
    ["Scanned by", (r) => r.checkIn?.byName],
    ["Admin Note", (r) => r.adminNote],
  ];
  sendCsv(res, "abrsm-registrations", cols, rows);
});

// ---- Attendance: who actually came, from the Bhojan Pass scans at the gate (see routes/scan.js) ----

// Verified participants who haven't been scanned in yet.
const notArrivedFilter = { status: "verified", "checkIn.at": null };
const arrivedFilter = { "checkIn.at": { $ne: null } };

function attendanceFilter({ view, district, q }) {
  // "all" is the master list the registration desk works from: every confirmed participant, whether or
  // not they have arrived. The other two views are the two halves of it.
  const base = view === "all" ? { status: "verified" } : view === "not-arrived" ? notArrivedFilter : arrivedFilter;
  const filter = { ...base };
  if (district) filter.district = String(district);
  const term = String(q || "").trim();
  if (term) {
    const rx = new RegExp(escapeRegex(term), "i");
    filter.$or = ["regNo", "fullName", "mobile", "district", "institution"].map((f) => ({ [f]: rx }));
  }
  return filter;
}

const ATTENDANCE_FIELDS = "regNo fullName mobile district cadre designation designationOther institution department checkIn";

async function attendanceSummary() {
  const [verified, arrived] = await Promise.all([
    Registration.countDocuments({ status: "verified" }),
    Registration.countDocuments(arrivedFilter),
  ]);
  return { verified, arrived, notArrived: Math.max(0, verified - arrived) };
}

// Clears every arrival, for after a rehearsal: the desk tests the gate on the real list the day before,
// and tomorrow morning has to start from nobody having come. It only unsets the check-in, so nothing
// about who registered, paid or was confirmed is touched, and the registration numbers are unchanged.
// The word has to be typed to get here, because on the day itself this would erase the attendance.
router.post("/attendance/reset", async (req, res) => {
  if (String(req.body?.confirm || "").trim().toUpperCase() !== "RESET") {
    return res.status(400).json({ error: 'Type RESET to confirm clearing every arrival.' });
  }
  const before = await Registration.countDocuments(arrivedFilter);
  await Registration.updateMany(arrivedFilter, { $unset: { checkIn: "" } });
  await DemoRegistration.updateMany({ "checkIn.at": { $ne: null } }, { $unset: { checkIn: "" } });
  res.json({ ok: true, cleared: before, summary: await attendanceSummary() });
});

router.get("/attendance", async (req, res) => {
  const limit = 50;
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const filter = attendanceFilter(req.query);

  const [verified, arrived, byScanner, byHour, byDistrict, items, total, demoActive] = await Promise.all([
    Registration.countDocuments({ status: "verified" }),
    Registration.countDocuments(arrivedFilter),
    // Each gate worker's tally, so the organiser desk can see every scanner is working.
    Registration.aggregate([
      { $match: arrivedFilter },
      { $group: { _id: { $ifNull: ["$checkIn.byName", "Unknown"] }, n: { $sum: 1 }, last: { $max: "$checkIn.at" } } },
      { $sort: { n: -1 } },
    ]),
    // Arrivals per hour (India time), to see the rush at the gate.
    Registration.aggregate([
      { $match: arrivedFilter },
      { $group: { _id: { $dateToString: { date: "$checkIn.at", format: "%Y-%m-%d %H", timezone: "Asia/Kolkata" } }, n: { $sum: 1 } } },
      { $sort: { _id: 1 } },
    ]),
    Registration.aggregate([
      { $match: { status: "verified" } },
      { $group: { _id: "$district", registered: { $sum: 1 }, arrived: { $sum: { $cond: [{ $ne: ["$checkIn.at", null] }, 1, 0] } } } },
      { $sort: { arrived: -1, _id: 1 } },
    ]),
    Registration.find(filter, ATTENDANCE_FIELDS)
      .sort(req.query.view === "arrived" ? { "checkIn.at": -1 } : { fullName: 1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    Registration.countDocuments(filter),
    // A demo left set up on the day is a trap: a worker could sign in with the demo code by mistake.
    Scanner.exists({ demo: true }),
  ]);

  res.json({
    summary: { verified, arrived, notArrived: Math.max(0, verified - arrived) },
    demoActive: Boolean(demoActive),
    byScanner: byScanner.map((x) => ({ name: x._id, count: x.n, lastAt: x.last })),
    byHour: byHour.map((x) => ({ hour: x._id, count: x.n })),
    byDistrict: byDistrict.map((d) => ({ district: d._id, registered: d.registered, arrived: d.arrived })),
    items,
    total,
    page,
    pages: Math.max(1, Math.ceil(total / limit)),
  });
});

router.get("/attendance/export.csv", async (req, res) => {
  const notArrived = req.query.view === "not-arrived";
  const rows = await Registration.find(attendanceFilter(req.query), ATTENDANCE_FIELDS)
    .sort(req.query.view === "arrived" ? { "checkIn.at": 1 } : { fullName: 1 })
    .lean();
  const cols = [
    ["Reg No", (r) => r.regNo],
    ["Full Name", (r) => r.fullName],
    ["Mobile", (r) => r.mobile],
    ["District", (r) => r.district],
    ["Cadre", (r) => labelOf(CADRES, r.cadre)],
    ["Designation", (r) => designationText(r)],
    ["College / Department", (r) => r.department || String(r.institution || "").split("\n")[0]],
    ...(notArrived ? [] : [
      ["Arrived at", (r) => istTime(r.checkIn?.at)],
      ["Scanned by", (r) => r.checkIn?.byName],
      ["How", (r) => (r.checkIn?.mode === "manual" ? "By hand" : "QR scan")],
    ]),
  ];
  sendCsv(res, notArrived ? "abrsm-not-arrived" : "abrsm-attendance", cols, rows);
});

// ---- Scanner logins: one per gate worker, used to sign in to the scanning app at /scan ----

async function scannerList() {
  const [scanners, tallies] = await Promise.all([
    // The demo login (lib/demo.js) is managed on the Demo page, not here.
    Scanner.find({ demo: { $ne: true } }).sort({ createdAt: 1 }).lean(),
    Registration.aggregate([
      { $match: { "checkIn.by": { $ne: null } } },
      { $group: { _id: "$checkIn.by", n: { $sum: 1 } } },
    ]),
  ]);
  const counts = new Map(tallies.map((t) => [String(t._id), t.n]));
  return scanners.map((x) => ({ ...x, count: counts.get(String(x._id)) || 0 }));
}

router.get("/scanners", async (req, res) => res.json({ items: await scannerList() }));

// One worker by name, or several at once ({ count: 20 }) named "Gate 1", "Gate 2", … for the day.
router.post("/scanners", async (req, res) => {
  const { name, count, prefix } = req.body || {};
  if (Number.isInteger(count)) {
    if (count < 1 || count > 50) return res.status(400).json({ error: "Add between 1 and 50 scanners at a time." });
    const base = String(prefix || "Gate").trim().slice(0, 40) || "Gate";
    // Carry on from the highest "<base> N" already there, so adding twenty twice gives Gate 1-20 and then
    // Gate 21-40, and neither the demo login (lib/demo.js) nor a worker added by name shifts the numbers.
    const named = await Scanner.find({ demo: { $ne: true }, name: new RegExp(`^${escapeRegex(base)} \\d+$`) }, "name").lean();
    const from = named.reduce((max, s) => Math.max(max, parseInt(s.name.slice(base.length), 10) || 0), 0);
    for (let i = 1; i <= count; i++) {
      await Scanner.create({ name: `${base} ${from + i}`, code: await newScannerCode() });
    }
    return res.json({ items: await scannerList() });
  }
  const label = String(name || "").trim().slice(0, 60);
  if (!label) return res.status(400).json({ error: "Enter a name for this scanner, e.g. the worker's name or 'Gate 1'." });
  await Scanner.create({ name: label, code: await newScannerCode() });
  res.json({ items: await scannerList() });
});

router.patch("/scanners/:id", async (req, res) => {
  const scanner = mongoose.isValidObjectId(req.params.id) ? await Scanner.findById(req.params.id) : null;
  if (!scanner) return res.status(404).json({ error: "Not found." });
  const { name, active, newCode } = req.body || {};
  if (typeof name === "string" && name.trim()) scanner.name = name.trim().slice(0, 60);
  if (typeof active === "boolean") scanner.active = active;
  // A new code signs the old phone out, for a phone that is lost or a code that was shared too widely.
  if (newCode === true) scanner.code = await newScannerCode();
  await scanner.save();
  res.json({ items: await scannerList() });
});

// The check-ins this scanner made keep the worker's name, so deleting a login doesn't change the attendance list.
router.delete("/scanners/:id", async (req, res) => {
  if (mongoose.isValidObjectId(req.params.id)) await Scanner.deleteOne({ _id: req.params.id });
  res.json({ items: await scannerList() });
});

// ---- Demo: a rehearsal of the gate scanning, on made-up participants (see lib/demo.js) ----

router.get("/demo", async (req, res) => res.json(await demoState()));

// Lays out a fresh demo: eight sample participants, nobody scanned in yet, and the demo scanner login.
// Running it again during a demo puts everybody back to "not arrived" so it can be shown over.
router.post("/demo/reset", async (req, res) => {
  await resetDemo();
  res.json(await demoState());
});

// Clears the demo away once the organisers have seen it.
router.delete("/demo", async (req, res) => {
  await clearDemo();
  res.json(await demoState());
});

const SETTINGS_FIELDS = ["upiId", "payeeName", "accountName", "bankName", "bankBranch", "accountNo", "ifsc"];

// Empty UPI / bank fields fall back to the organiser's PhonePe UPI and bank account, as on the public site.
const withUpiDefaults = (s) => ({ ...s.toObject(), upiId: s.upiId || UPI.id, payeeName: s.payeeName || UPI.payee, ...bankOf(s) });

router.get("/settings", async (req, res) => res.json(withUpiDefaults(await Settings.load())));

router.put("/settings", async (req, res) => {
  const s = await Settings.load();
  const body = req.body || {};
  for (const k of SETTINGS_FIELDS) if (typeof body[k] === "string") s[k] = body[k].trim().slice(0, 200);
  if (typeof body.registrationOpen === "boolean") s.registrationOpen = body.registrationOpen;
  const dailyLimit = Number(body.mail?.dailyLimit);
  if (Number.isInteger(dailyLimit) && dailyLimit >= 10 && dailyLimit <= 100000) s.set("mail.dailyLimit", dailyLimit);
  if (Array.isArray(body.certificate?.signatories)) {
    s.set("certificate.signatories", body.certificate.signatories
      .slice(0, 3)
      .map((x) => ({ name: String(x.name || "").trim().slice(0, 80), role: String(x.role || "").trim().slice(0, 80) }))
      .filter((x) => x.name));
  }
  if (Array.isArray(body.contacts)) {
    s.contacts = body.contacts
      .slice(0, 10)
      .map((c) => ({ name: String(c.name || "").trim(), role: String(c.role || "").trim(), phone: String(c.phone || "").trim() }))
      .filter((c) => c.name && c.phone);
  }
  await s.save();
  res.json(withUpiDefaults(s));
});

router.post("/settings/qr", uploader(["image/jpeg", "image/png", "image/webp"]).single("qr"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "Choose a QR image to upload." });
  const s = await Settings.load();
  const old = s.qr?.fileId;
  s.qr = { fileId: await saveFile(req.file, { kind: "qr" }), contentType: req.file.mimetype };
  await s.save();
  await deleteFile(old);
  res.json(s);
});

router.delete("/settings/qr", async (req, res) => {
  const s = await Settings.load();
  await deleteFile(s.qr?.fileId);
  s.qr = undefined;
  await s.save();
  res.json(s);
});

// ---- Committee emails: compose a message, pick participants, send in phases (see lib/campaign.js) ----

// Brevo refuses an attachment of 4 MB or more, and counts the whole email (content plus files)
// against a 20 MB ceiling. The cap here is the total across a campaign's files, kept under the
// per-file limit so a campaign can never build a message the provider will reject.
const MAX_CAMPAIGN_BYTES = 4 * 1024 * 1024;
const CAMPAIGN_TYPES = ["image/jpeg", "image/png", "image/webp", "application/pdf"];
const MAX_CAMPAIGN_FILES = 10;

async function findCampaign(req, res) {
  const c = mongoose.isValidObjectId(req.params.id) ? await Campaign.findById(req.params.id) : null;
  if (!c) res.status(404).json({ error: "Not found." });
  return c;
}

// A campaign is only editable until it starts going out, so a message cannot change halfway
// through a send and leave two different emails under one subject.
function editable(c, res) {
  if (c.status === "draft" || c.status === "stopped") return true;
  res.status(400).json({ error: "This email has already been sent. Make a copy to send a different message." });
  return false;
}

// The participants the picker lists, filtered the same way as the registrations table. Only the few
// fields the picker shows, and only those with an address, so the committee cannot pick someone the
// email could never reach.
router.get("/campaign-recipients", async (req, res) => {
  const items = await Registration.find({ ...buildFilter(req.query), email: { $nin: [null, ""] } })
    .select("regNo fullName email district cadre status")
    .sort({ fullName: 1 })
    .limit(5000)
    .lean();
  res.json({ items, total: items.length });
});

router.get("/campaigns", async (req, res) => {
  const [items, quota] = await Promise.all([
    Campaign.find().sort({ updatedAt: -1 }).limit(50),
    mailQuota(),
  ]);
  res.json({ items: items.map((c) => campaignSummary(c)), quota, mailEnabled });
});

router.post("/campaigns", async (req, res) => {
  const c = await Campaign.create({ subject: "", body: "", recipients: [], attachments: [] });
  res.status(201).json(campaignSummary(c));
});

// Everyone who came to the conference and can be emailed: who "Send to everyone who arrived" means.
const ARRIVED = { "checkIn.at": { $exists: true }, status: "verified", email: { $nin: [null, ""] } };

router.get("/campaigns/:id", async (req, res) => {
  const c = await findCampaign(req, res);
  if (!c) return;
  const [quota, arrivedCount] = await Promise.all([mailQuota(), Registration.countDocuments(ARRIVED)]);
  res.json({ ...campaignSummary(c, quota), recipients: c.recipients, mailEnabled, arrivedCount });
});

router.patch("/campaigns/:id", async (req, res) => {
  const c = await findCampaign(req, res);
  if (!c || !editable(c, res)) return;
  const { subject, body, recipientIds, attachPass, attachCertificate, toArrived } = req.body || {};
  if (subject !== undefined) c.subject = String(subject).slice(0, 200);
  if (body !== undefined) c.body = String(body).slice(0, 20000);
  if (attachPass !== undefined) c.attachPass = Boolean(attachPass);
  if (attachCertificate !== undefined) c.attachCertificate = Boolean(attachCertificate);
  if (toArrived !== undefined) c.toArrived = Boolean(toArrived);
  if (recipientIds !== undefined || toArrived !== undefined) {
    if (!c.toArrived && !Array.isArray(recipientIds)) return res.status(400).json({ error: "Choose the people to send to." });
    const ids = c.toArrived ? [] : [...new Set(recipientIds.filter((id) => mongoose.isValidObjectId(id)).map(String))];
    const regs = await Registration.find(c.toArrived ? ARRIVED : { _id: { $in: ids }, email: { $nin: [null, ""] } })
      .select("fullName email")
      .sort({ createdAt: 1 })
      .lean();
    // Anyone already emailed keeps their result, so re-picking the list cannot send them twice.
    const done = new Map(c.recipients.filter((r) => r.sentAt).map((r) => [String(r.reg), r]));
    c.recipients = regs.map((r) => done.get(String(r._id)) || { reg: r._id, email: r.email, name: r.fullName });
  }
  await c.save();
  res.json(campaignSummary(c));
});

router.post(
  "/campaigns/:id/attachments",
  // Several documents go up in one go: a circular, a programme and a map is a normal set to send.
  uploader(CAMPAIGN_TYPES, "Attach images (JPG / PNG) or PDF files.", MAX_CAMPAIGN_FILES).array("file", MAX_CAMPAIGN_FILES),
  async (req, res) => {
    const c = await findCampaign(req, res);
    if (!c) return;
    if (!editable(c, res)) return;
    const files = req.files || [];
    if (!files.length) return res.status(400).json({ error: "Choose a file to attach." });
    if (c.attachments.length + files.length > MAX_CAMPAIGN_FILES) {
      return res.status(400).json({ error: `An email can carry at most ${MAX_CAMPAIGN_FILES} attachments.` });
    }
    // Checked against the running total, so several files that are each small but large together are
    // refused here rather than by Brevo halfway through a send.
    let used = c.attachments.reduce((n, a) => n + (a.size || 0), 0);
    for (const f of files) {
      if (used + f.size > MAX_CAMPAIGN_BYTES) {
        const mb = (MAX_CAMPAIGN_BYTES / 1024 / 1024).toFixed(0);
        return res.status(400).json({ error: `Attachments come to more than ${mb} MB in total. Brevo refuses an email that large, so send a download link instead.` });
      }
      used += f.size;
    }
    // Stored as uploaded: unlike a payment screenshot, a notice or circular has to stay readable.
    for (const f of files) {
      const fileId = await saveFile(f, { kind: "campaign", campaign: String(c._id) });
      c.attachments.push({ fileId, filename: f.originalname, contentType: f.mimetype, size: f.size });
    }
    await c.save();
    res.status(201).json(campaignSummary(c));
  }
);

router.delete("/campaigns/:id/attachments/:fileId", async (req, res) => {
  const c = await findCampaign(req, res);
  if (!c || !editable(c, res)) return;
  const { fileId } = req.params;
  if (!c.attachments.some((a) => String(a.fileId) === fileId)) return res.status(404).json({ error: "Not found." });
  c.attachments = c.attachments.filter((a) => String(a.fileId) !== fileId);
  await c.save();
  await deleteFile(fileId);
  res.json(campaignSummary(c));
});

// The attachment as the committee uploaded it, so they can check what they are about to send.
router.get("/campaigns/:id/attachments/:fileId", async (req, res) => {
  const c = await findCampaign(req, res);
  if (!c) return;
  const file = c.attachments.find((a) => String(a.fileId) === req.params.fileId);
  if (!file) return res.status(404).json({ error: "Not found." });
  await sendFile(file.fileId, res, file.filename);
});

// Who the email actually reached, for the committee's records: every recipient with the result and the
// moment it went out. Downloaded with the token in the query, like the other exports, so it can be a
// plain link.
router.get("/campaigns/:id/recipients.csv", async (req, res) => {
  const c = await findCampaign(req, res);
  if (!c) return;
  const rows = [...c.recipients].sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")));
  sendCsv(
    res,
    `email-${String(c.subject || "untitled").toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40) || "untitled"}`,
    [
      ["Name", (r) => r.name],
      ["Email", (r) => r.email],
      ["Result", (r) => (r.sentAt ? "Sent" : r.error ? "Failed" : "Not sent yet")],
      ["Sent at", (r) => (r.sentAt ? istTime(r.sentAt) : "")],
      ["Error", (r) => r.error || ""],
    ],
    rows
  );
});

// The certificate download button in an email only works once certificates are released.
async function releaseCertificates(c) {
  if (!c.attachCertificate) return;
  const s = await Settings.load();
  if (!s.certificate?.releasedAt) {
    s.set("certificate.releasedAt", new Date());
    await s.save();
  }
}

// One copy of the email, exactly as a participant would get it (their name, their own QR code and certificate),
// sent to that one participant only. The campaign itself is not touched: nobody is marked as sent.
router.post("/campaigns/:id/test", async (req, res) => {
  const c = await findCampaign(req, res);
  if (!c) return;
  if (!mailEnabled) return res.status(400).json({ error: NO_MAIL });
  if (!c.subject.trim() || !c.body.trim()) return res.status(400).json({ error: "Write the subject and the message first." });
  const term = String(req.body?.to || "").trim();
  if (!term) return res.status(400).json({ error: "Enter the mobile number, registration number or email to send the test to." });
  const digits = term.replace(/\D/g, "");
  const matches = await Registration.find({
    email: { $nin: [null, ""] },
    $or: [{ regNo: term.toUpperCase() }, { email: term.toLowerCase() }, ...(digits.length === 10 ? [{ mobile: { $regex: `${digits}$` } }] : [])],
  }).limit(2);
  if (!matches.length) return res.status(404).json({ error: `No registration with an email matches "${term}".` });
  if (matches.length > 1) return res.status(400).json({ error: `More than one registration matches "${term}". Use the registration number.` });
  const r = matches[0];
  if (!c.origin) c.origin = originOf(req);
  await releaseCertificates(c);
  const entry = { regNo: r.regNo, name: r.fullName, email: r.email, sentAt: new Date() };
  try {
    const signatories = (await Settings.load()).certificate?.signatories;
    await sendCampaignEmail(await emailFor(c, { reg: r._id, email: r.email, name: r.fullName }, await loadAttachments(c), signatories));
  } catch (err) {
    entry.error = err.message.slice(0, 300);
  }
  // Recorded either way, so the panel shows the attempt. $push rather than save(): a send may be running.
  await Campaign.updateOne({ _id: c._id }, { $push: { tests: entry }, ...(c.isModified("origin") ? { $set: { origin: c.origin } } : {}) });
  if (entry.error) return res.status(502).json({ error: `The test did not go out: ${entry.error}` });
  res.json({ ok: true, to: { regNo: r.regNo, fullName: r.fullName, email: r.email } });
});

router.post("/campaigns/:id/send", async (req, res) => {
  const c = await findCampaign(req, res);
  if (!c) return;
  if (!mailEnabled) return res.status(400).json({ error: NO_MAIL });
  if (!c.subject.trim()) return res.status(400).json({ error: "Write a subject before sending." });
  if (!c.body.trim()) return res.status(400).json({ error: "Write the message before sending." });
  if (!c.recipients.length) return res.status(400).json({ error: "Choose at least one participant to send to." });
  if (c.status === "sending") return res.status(400).json({ error: "This email is already going out." });
  await releaseCertificates(c);
  const updated = await queueCampaign(c._id, originOf(req));
  res.json(campaignSummary(updated, await mailQuota()));
});

router.post("/campaigns/:id/stop", async (req, res) => {
  const c = await findCampaign(req, res);
  if (!c) return;
  const updated = await stopCampaign(c._id);
  res.json(campaignSummary(updated, await mailQuota()));
});

router.delete("/campaigns/:id", async (req, res) => {
  const c = await findCampaign(req, res);
  if (!c) return;
  if (c.status === "sending") return res.status(400).json({ error: "Stop the send before deleting this email." });
  await Promise.all(c.attachments.map((a) => deleteFile(a.fileId)));
  await c.deleteOne();
  res.json({ ok: true });
});

// ---- The desk laptop's own wifi (see lib/network.js) ----
//
// Only when DESK_MODE is set, which is how the laptop at the venue is started. A hosted deploy answers
// 404 here, so nothing can ask the production server to change its network.

const PORT = process.env.PORT || 5050;
const scheme = process.env.SSL_CERT ? "https" : "http";

// The desk is worked from a plain http://localhost page on the laptop, which is convenient there and
// useless to a phone: a camera is only given to a secure address. So the laptop runs a second time with
// a certificate, and SCAN_ORIGIN tells this one where that is. Without it the address is this server's
// own, which is right for a single hosted deploy and wrong for the two-process desk setup.
const scanOrigin = (process.env.SCAN_ORIGIN || "").replace(/\/+$/, "");
const scanUrlFor = (address) => (scanOrigin ? `${scanOrigin}/scan` : `${scheme}://${address}:${PORT}/scan`);

router.get("/network", async (req, res) => {
  if (!deskMode) return res.status(404).json({ error: "Not the desk laptop." });
  const state = await networkState();
  res.json({
    ...state,
    // What a worker types into a phone, built from whichever address it is reachable on now.
    urls: state.addresses.map((a) => ({ ...a, scan: scanUrlFor(a.address) })),
  });
});

// The same address as a QR code, so re-pointing twenty phones after a hotspot change is scanning this
// off the laptop screen rather than twenty people typing an IP address correctly.
router.get("/network/qr.png", async (req, res) => {
  if (!deskMode) return res.status(404).end();
  const [first] = (await networkState()).addresses;
  if (!first) return res.status(404).end();
  const { default: QRCode } = await import("qrcode");
  res.set({ "Content-Type": "image/png", "Cache-Control": "no-store" });
  res.send(await QRCode.toBuffer(scanUrlFor(first.address), { width: 420, margin: 2 }));
});

router.post("/network/join", async (req, res) => {
  if (!deskMode) return res.status(404).json({ error: "Not the desk laptop." });
  const ssid = String(req.body?.ssid || "").trim();
  if (!ssid) return res.status(400).json({ error: "Choose a network to join." });
  try {
    const out = await joinNetwork(ssid, req.body?.password);
    // The address changes with the network, so the new one is read after a moment rather than guessed.
    await new Promise((r) => setTimeout(r, 4000));
    res.json({ ...out, ...(await networkState()) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

export default router;
