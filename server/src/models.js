import crypto from "node:crypto";
import mongoose from "mongoose";
import { CADRES, DESIGNATIONS, DISTRICTS, FEE, STATUSES, UNIVERSITIES, UPI } from "../../shared/constants.js";

const values = (list) => list.map((x) => x.value);

// Participant login. One account registers one participant.
const userSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    mobile: { type: String, required: true },
    passwordHash: { type: String, required: true },
    // Sessions issued before this are no longer accepted (set when the password is reset).
    passwordChangedAt: Date,
    reset: { tokenHash: String, expiresAt: Date },
  },
  { timestamps: true }
);

export const User = mongoose.model("User", userSchema);

// A registration made at the venue skips the longer fields and the payment screenshot.
function notOnSpot() {
  return !this.onSpot;
}

const registrationSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", index: true },
    regNo: { type: String, required: true, unique: true },
    email: { type: String, required: true, lowercase: true, trim: true, index: true },
    fullName: { type: String, required: true, trim: true },
    cadre: { type: String, required: true, enum: values(CADRES) },
    district: { type: String, required: true, enum: values(DISTRICTS) },
    // University and college / department are checked in shared/validate.js; they are not required here
    // because registrations made before they were added don't have them.
    university: { type: String, enum: values(UNIVERSITIES) },
    universityOther: String,
    department: String,
    // Registered at the venue on the day (see routes/spot.js), with a shorter form and no payment screenshot.
    onSpot: { type: Boolean, index: true, sparse: true },
    // Full address of the college / department.
    institution: { type: String, required: notOnSpot },
    designation: { type: String, required: true, enum: values(DESIGNATIONS) },
    designationOther: String,
    fieldOfStudy: { type: String, required: notOnSpot },
    orgResponsibility: String,
    residentialAddress: { type: String, required: notOnSpot },
    mobile: { type: String, required: true, index: true },
    altContact: String,

    // Total paid: the Bhojan Pass fee plus the optional Sahay Shulk (helping fund).
    amount: { type: Number, default: FEE },
    donation: { type: Number, default: 0 },
    // How the participant paid: "upi" or "bank" (bank transfer). Older registrations have none and were UPI.
    payMode: { type: String, enum: ["upi", "bank"], default: "upi" },
    // UTR (payment reference) the participant entered, matched against uploaded PhonePe statements.
    // Registrations made while the form didn't ask for it have none until the participant or an admin adds it.
    utr: String,
    // The credit with that UTR, once it turns up in an uploaded statement (see lib/statement.js). When its amount is
    // the registration's total the registration is verified automatically; otherwise it waits for an admin.
    // byName: matched by payer name and amount, for a registration verified by hand before the form asked for a UTR.
    received: { amount: Number, payer: String, paidAt: Date, foundAt: Date, byName: Boolean },
    // Payment screenshot, shrunk before saving (see lib/files.js).
    receipt: {
      fileId: { type: mongoose.Schema.Types.ObjectId, required: notOnSpot },
      filename: String,
      contentType: String,
      size: Number,
    },

    // Bhojan Pass: the token is the secret part of the pass link / QR code. Admins send the pass after verifying
    // the payment; from then on (issuedAt) it shows in the participant's account and scans as valid.
    pass: {
      token: { type: String, unique: true, sparse: true },
      issuedAt: Date,
      emailedAt: Date,
      lastError: String,
    },

    // Certificate of participation, emailed after the conference.
    certificate: {
      emailedAt: Date,
      lastError: String,
    },

    // Entry scan on the day of the conference. The Bhojan Pass is also the entry pass: the first time a gate
    // worker scans it (see routes/scan.js) this is set, and from then on the participant counts as "came".
    // Scanning the same pass again doesn't change it; the worker is told it was already used.
    checkIn: {
      at: Date,
      // Who scanned it. The worker's name is copied in as well, so the attendance list still reads the same
      // after a scanner login is renamed or removed.
      by: { type: mongoose.Schema.Types.ObjectId, ref: "Scanner" },
      byName: String,
      // "qr" when the pass QR code was scanned, "manual" when the worker found the participant by name or
      // registration number because the QR code couldn't be read.
      mode: { type: String, enum: ["qr", "manual"], default: "qr" },
    },

    status: { type: String, enum: STATUSES, default: "pending", index: true },
    adminNote: String,
    reviewedAt: Date,
  },
  { timestamps: true }
);

// The attendance list is read by check-in time, and counted per gate worker.
registrationSchema.index({ "checkIn.at": -1 });
registrationSchema.index({ "checkIn.by": 1 });

export const Registration = mongoose.model("Registration", registrationSchema);

// One gate worker's login for the scanning app at /scan. Admins add one per worker (about twenty on the day)
// in the organiser panel, and read the code out to them; there is no password.
const scannerSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    // Typed in on a phone, so it is short and uses characters that can't be misheard or misread.
    code: { type: String, required: true, unique: true, uppercase: true, trim: true },
    // Turned off at the end of the day (or if a phone is lost) without losing who scanned what.
    active: { type: Boolean, default: true },
    lastSeenAt: Date,
    // A practice login for showing the system to the organisers: its scans go to the demo participants
    // below, never to real registrations, and it is kept out of the real scanner list and tallies.
    demo: { type: Boolean, default: false },
  },
  { timestamps: true }
);

export const Scanner = mongoose.model("Scanner", scannerSchema);

// No O/0 or I/1, so a code can be read out over the phone without confusion.
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export async function newScannerCode() {
  for (let tries = 0; tries < 20; tries++) {
    const code = Array.from(crypto.randomBytes(6), (b) => CODE_CHARS[b % CODE_CHARS.length]).join("");
    // "DEMO…" belongs to the fixed demo login (lib/demo.js), so a real worker is never given it.
    if (code.startsWith("DEMO")) continue;
    if (!(await Scanner.exists({ code }))) return code;
  }
  throw new Error("Could not generate a scanner code.");
}

// Made-up participants for the demo (see lib/demo.js), kept in their own collection so a demo can never
// change a real registration or be counted in the real attendance. They carry only what the gate needs.
const demoRegistrationSchema = new mongoose.Schema(
  {
    regNo: { type: String, required: true, unique: true },
    fullName: { type: String, required: true },
    cadre: String,
    district: String,
    designation: String,
    designationOther: String,
    institution: String,
    department: String,
    mobile: String,
    // Always "verified" except for the one sample used to show a pass being refused.
    status: { type: String, enum: STATUSES, default: "verified" },
    pass: { token: { type: String, unique: true, sparse: true }, issuedAt: Date },
    checkIn: {
      at: Date,
      by: { type: mongoose.Schema.Types.ObjectId, ref: "Scanner" },
      byName: String,
      mode: { type: String, enum: ["qr", "manual"], default: "qr" },
    },
  },
  { timestamps: true }
);

export const DemoRegistration = mongoose.model("DemoRegistration", demoRegistrationSchema);

// One credit from an uploaded PhonePe statement. Uploading overlapping statements is fine: rows are kept by UTR.
const paymentSchema = new mongoose.Schema(
  {
    utr: { type: String, required: true, unique: true },
    txnId: String,
    paidAt: Date,
    // As written in the statement, so the export can show them the same way.
    date: String,
    time: String,
    details: String,
    instrument: String,
    amount: { type: Number, required: true },
    // The registration this payment was matched to (one payment pays for one registration).
    registration: { type: mongoose.Schema.Types.ObjectId, ref: "Registration", index: true },
  },
  { timestamps: true }
);

export const Payment = mongoose.model("Payment", paymentSchema);

const Counter = mongoose.model(
  "Counter",
  new mongoose.Schema({ _id: String, seq: { type: Number, default: 0 } }, { versionKey: false })
);

export async function nextRegNo() {
  const c = await Counter.findByIdAndUpdate("registration", { $inc: { seq: 1 } }, { upsert: true, returnDocument: "after" });
  return `ABRSM26-${String(c.seq).padStart(4, "0")}`;
}

const settingsSchema = new mongoose.Schema(
  {
    key: { type: String, default: "main", unique: true },
    registrationOpen: { type: Boolean, default: true },
    // Secret part of the on-spot registration link (see routes/spot.js).
    spotKey: String,
    upiId: { type: String, default: UPI.id },
    payeeName: { type: String, default: UPI.payee },
    accountName: { type: String, default: "" },
    bankName: { type: String, default: "" },
    accountNo: { type: String, default: "" },
    ifsc: { type: String, default: "" },
    bankBranch: { type: String, default: "" },
    contacts: [{ _id: false, name: String, role: String, phone: String }],
    qr: { fileId: mongoose.Schema.Types.ObjectId, contentType: String },
    certificate: {
      signatories: [{ _id: false, name: String, role: String }],
      // Set when admins first send certificates; from then on participants can also download theirs.
      releasedAt: Date,
    },
    mail: {
      // Most emails sent in any 24 hours. Bulk sends pause at this limit and carry on by themselves later;
      // keep it below the email provider's own daily limit so single emails (a pass, a password reset) still go out.
      dailyLimit: { type: Number, default: 300 },
      // Bulk sends in progress (see lib/bulk.js), kept here so they carry on after a server restart.
      queue: {
        passes: { since: Date, origin: String },
        certificates: { since: Date, origin: String },
      },
    },
  },
  { timestamps: true }
);

settingsSchema.statics.load = function () {
  return this.findOneAndUpdate({ key: "main" }, {}, { upsert: true, returnDocument: "after", setDefaultsOnInsert: true });
};

export const Settings = mongoose.model("Settings", settingsSchema);

// One row per email sent, kept for two days, to count the last 24 hours against the daily limit.
const mailLogSchema = new mongoose.Schema(
  {
    kind: String,
    at: { type: Date, default: Date.now, expires: 2 * 24 * 60 * 60 },
  },
  { versionKey: false }
);

export const MailLog = mongoose.model("MailLog", mailLogSchema);

// An email the committee composes in the organiser panel: a draft until it is sent, then sent in
// phases against the same daily limit as the pass and certificate broadcasts (see lib/campaign.js).
const campaignSchema = new mongoose.Schema(
  {
    subject: { type: String, default: "" },
    // Plain text as the committee typed it. Blank lines become paragraphs when the email is built;
    // it is escaped there, so nothing typed here can inject HTML into a participant's inbox.
    body: { type: String, default: "" },
    attachments: [
      {
        _id: false,
        fileId: { type: mongoose.Schema.Types.ObjectId, required: true },
        filename: String,
        contentType: String,
        size: Number,
      },
    ],
    // Every chosen participant with the result of their send, so a job paused by the daily limit or
    // cut off by a restart carries on where it stopped, and the panel can list who failed.
    // The address is copied in, so the campaign still reads the same if a participant changes theirs.
    recipients: [
      {
        _id: false,
        reg: { type: mongoose.Schema.Types.ObjectId, ref: "Registration" },
        email: String,
        name: String,
        sentAt: Date,
        error: String,
      },
    ],
    // Each recipient gets their own registration QR code attached, generated as the email is built.
    // This is what makes a campaign a mailing of 2,500 different attachments rather than one shared file.
    attachPass: { type: Boolean, default: false },
    // Each recipient gets their own certificate of participation as a PDF, and a button to download it again.
    attachCertificate: { type: Boolean, default: false },
    // Sent to everyone marked as arrived at the conference (with an email address), instead of a hand-picked list.
    // The list is taken when the email is saved, so it is the same people the panel showed.
    toArrived: { type: Boolean, default: false },
    // Test copies sent to one person each ("Test only"), kept so the panel shows who got a test and when.
    tests: [{ _id: false, regNo: String, name: String, email: String, sentAt: Date, error: String }],
    // The site address links and QR codes are built from, taken from the request that started the send.
    origin: String,
    status: { type: String, enum: ["draft", "sending", "paused", "sent", "stopped"], default: "draft", index: true },
    // Set while a phase waits for room in the rolling 24 hours, or for Brevo's own limit.
    waitingUntil: Date,
    lastError: String,
    startedAt: Date,
    finishedAt: Date,
  },
  { timestamps: true }
);

export const Campaign = mongoose.model("Campaign", campaignSchema);
