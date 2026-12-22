import { EVENT, rupees } from "../../../shared/constants.js";
import { MailLog, Registration, Settings } from "../models.js";
import { certificateFilename, certificatePdf } from "./certificate.js";
import { passQrPng, passQrUrl, passUrl, siteUrl } from "./pass.js";
import { payeeOf, receiptFilename, receiptPdf } from "./receipt.js";

// Email through Brevo (https://brevo.com → SMTP & API → API Keys). MAIL_FROM must be a sender Brevo has
// verified (Senders, domains & dedicated IPs); it refuses anything else, so verify the domain before going live.
const { BREVO_API_KEY, MAIL_FROM = "ABRSM Gujarat <noreply@abrsmgujarat.org>", MAIL_REPLY_TO } = process.env;

export const mailEnabled = Boolean(BREVO_API_KEY);

// MAIL_FROM / MAIL_REPLY_TO are written as `Name <address>`; Brevo wants the two parts apart.
function address(value) {
  const m = /^\s*(.*?)\s*<\s*([^>]+?)\s*>\s*$/.exec(value);
  return m ? { name: m[1] || undefined, email: m[2] } : { email: String(value).trim() };
}

const sender = address(MAIL_FROM);
const replyTo = MAIL_REPLY_TO ? address(MAIL_REPLY_TO) : undefined;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function sendBrevo(message, attempt = 1) {
  const { to, subject, html, attachments } = message;
  const res = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { "api-key": BREVO_API_KEY, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      sender,
      replyTo,
      to: to.map((email) => ({ email })),
      subject,
      htmlContent: html,
      // Brevo takes base64 under `attachment`, and has no Content-ID field: every file is a download,
      // never an inline image. Anything shown inside the email has to be a hosted URL instead.
      // An empty array is not the same as no array here: Brevo answers "attachment is missing" and
      // refuses the email, so a message with no files has to leave the field out altogether.
      attachment: attachments?.length ? attachments.map(({ filename, content }) => ({ name: filename, content })) : undefined,
    }),
    signal: AbortSignal.timeout(30000),
  });
  if (res.status === 429 && attempt < 5) {
    await sleep((Number(res.headers.get("retry-after")) || attempt) * 1000);
    return sendBrevo(message, attempt + 1);
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(`Brevo ${res.status}: ${body.message || "request failed"}`);
  }
}

// Sends one email and logs it, so the daily limit can count it.
async function send(kind, message) {
  await sendBrevo(message);
  await MailLog.create({ kind }).catch((err) => console.error("[mail] could not log email:", err.message));
}

const DAY = 24 * 60 * 60 * 1000;

// How many more emails fit in the last 24 hours, and (when none) when the next one will.
export async function mailQuota() {
  const [settings, used] = await Promise.all([
    Settings.load(),
    MailLog.countDocuments({ at: { $gt: new Date(Date.now() - DAY) } }),
  ]);
  const limit = settings.mail?.dailyLimit || 300;
  const left = Math.max(0, limit - used);
  let freeAt = null;
  if (!left) {
    // Room frees up when the email that took us to the limit is 24 hours old.
    const edge = await MailLog.findOne({ at: { $gt: new Date(Date.now() - DAY) } }).sort({ at: 1 }).skip(used - limit);
    freeAt = edge ? new Date(edge.at.getTime() + DAY) : new Date(Date.now() + 60 * 60 * 1000);
  }
  return { limit, used, left, freeAt };
}

// The provider refusing because its own daily / rate limit is used up (as opposed to a bad address).
export const isLimitError = (message = "") => /quota|limit|credit|5\.4\.5|too many/i.test(message);

const esc = (s = "") =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// `head` replaces the English header and footer, for an email written in Gujarati.
function layout(body, head = {}) {
  const { title = EVENT.org, subtitle = `${EVENT.titleEn} · Higher Education`, footer = `${EVENT.dateEn} · ${EVENT.venueEn}`, font = "Arial,Helvetica,sans-serif" } = head;
  return `<div style="font-family:${font};max-width:560px;margin:0 auto;color:#1f1a17;line-height:1.6">
  <div style="border-top:4px solid #a4380f;padding:20px 0 6px">
    <div style="font-weight:bold;font-size:16px">${esc(title)}</div>
    <div style="color:#6b625b;font-size:13px">${esc(subtitle)}</div>
  </div>
  ${body}
  <div style="border-top:1px solid #e6ddd2;margin-top:24px;padding-top:12px;color:#6b625b;font-size:12px">
    ${esc(footer)}
  </div></div>`;
}

// The certificate email is in Gujarati. Gmail and phones show Gujarati script with their own fonts; the names
// below are only tried first where they are installed.
const GU = {
  title: "અખિલ ભારતીય રાષ્ટ્રીય શૈક્ષિક મહાસંઘ, ગુજરાત",
  subtitle: "ઉચ્ચ શિક્ષણ · રાજ્ય અધિવેશન 2026",
  footer: "રવિવાર, 20 ડિસેમ્બર 2026 · ગુજરાત યુનિવર્સિટી કન્વેન્શન સેન્ટર, અમદાવાદ",
  font: "'Noto Sans Gujarati','Shruti','Nirmala UI',Arial,Helvetica,sans-serif",
};

const row = (k, v) =>
  `<tr><td style="padding:6px 16px 6px 0;color:#6b625b">${esc(k)}</td><td style="padding:6px 0;font-weight:bold">${esc(v)}</td></tr>`;

const button = (href, label) =>
  `<a href="${esc(href)}" style="display:inline-block;background:#a4380f;color:#fff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:8px">${label}</a>`;

// Plain text as the committee typed it in the organiser panel: a blank line starts a new paragraph
// and a single newline stays a line break. Escaped first, so nothing typed can inject HTML.
export const paragraphs = (text = "") =>
  String(text).trim().split(/\n{2,}/).map((p) => `<p>${esc(p).replace(/\n/g, "<br>")}</p>`).join("") || "<p></p>";

export const certificateUrl = (token, site) => `${site}/api/certificate/${token}`;

const templates = {
  // Bhojan Pass, sent by admins after verifying the payment, with the fee receipt attached as a PDF.
  // The QR code is shown from its hosted address (Brevo cannot embed an attached image), and attached as
  // a PNG as well so the pass still works where remote images are blocked.
  pass: async (r, site, { payee } = {}) => ({
    subject: `Registration confirmed + Bhojan Pass – ${r.regNo} | ABRSM State Conference 2026`,
    html: layout(`
      <p>Dear ${esc(r.fullName)},</p>
      <p>Thank you for registering for the ABRSM Gujarat State Conference 2026. Your payment is confirmed.</p>
      <table style="border-collapse:collapse;margin:12px 0">${row("Registration No", r.regNo)}${row("Amount paid", rupees(r.amount))}${row("Date", EVENT.dateEn)}${row("Venue", EVENT.venueEn)}</table>
      <div style="border:2px solid #a4380f;border-radius:12px;padding:20px;text-align:center;margin:20px 0">
        <div style="font-weight:bold;font-size:18px;color:#a4380f">Bhojan Pass</div>
        <img src="${esc(passQrUrl(r.pass.token, site))}" width="220" height="220" alt="Bhojan Pass QR code" style="display:block;margin:12px auto">
        <div style="font-weight:bold">${esc(r.fullName)} · ${esc(r.regNo)}</div>
        <p style="margin:8px 0 16px">Show this QR code at the food counter. If the code does not appear above, open the pass with the button below — the same code is also attached to this email.</p>
        ${button(passUrl(r.pass.token, site), "Open Bhojan Pass")}
      </div>
      <p>The receipt for your fees is attached to this email as a PDF.</p>
      <p style="color:#6b625b;font-size:13px">Please keep this email. You can also open the pass and download the receipt any time by logging in to the website. Your certificate of participation will be emailed to you after the conference.</p>`),
    attachments: [
      // Kept as a plain attachment as well, so a blocked or unreachable image still leaves a usable pass.
      {
        filename: `${r.regNo}-bhojan-pass.png`,
        content: (await passQrPng(r.pass.token, site)).toString("base64"),
      },
      {
        filename: receiptFilename(r),
        content: (await receiptPdf(r, payee)).toString("base64"),
      },
    ],
  }),

  rejected: (r) => ({
    subject: `Action needed on your registration – ${r.regNo}`,
    html: layout(`
      <p>Dear ${esc(r.fullName)},</p>
      <p>We could not verify the payment for your registration <b>${esc(r.regNo)}</b>.</p>
      ${r.adminNote ? `<p style="background:#f6e7dc;padding:10px 12px;border-left:3px solid #a4380f">${esc(r.adminNote)}</p>` : ""}
      <p>Please contact the organising team or register again with the correct payment details.</p>`),
  }),

  reset: (u, site, { token }) => ({
    subject: "Reset your password | ABRSM State Conference 2026",
    html: layout(`
      <p>Dear ${esc(u.name)},</p>
      <p>We received a request to reset the password for your account (${esc(u.email)}). The link below works for 30 minutes.</p>
      <p style="margin:20px 0">${button(`${site}/reset/${token}`, "Choose a new password")}</p>
      <p style="color:#6b625b;font-size:13px">If you did not ask for this, you can ignore this email; your password will not change.</p>`),
  }),

  certificate: async (r, site, { signatories }) => ({
    subject: `સહભાગિતા પ્રમાણપત્ર – રાજ્ય અધિવેશન 2026 | ${r.regNo}`,
    html: layout(`
      <p>આદરણીય ${esc(r.fullName)},</p>
      <p>સાદર નમસ્કાર.</p>
      <p>અખિલ ભારતીય રાષ્ટ્રીય શૈક્ષિક મહાસંઘ, ગુજરાત (ઉચ્ચ શિક્ષણ) દ્વારા <b>રવિવાર, 20 ડિસેમ્બર 2026</b>ના રોજ ગુજરાત યુનિવર્સિટી કન્વેન્શન સેન્ટર, અમદાવાદ ખાતે
        <b>“વિકસિત ભારત @ 2047માં ઉચ્ચ શિક્ષણના શિક્ષકોની ભૂમિકા”</b> વિષય પર યોજાયેલ રાજ્ય અધિવેશન 2026માં આપ ઉપસ્થિત રહ્યા, તે બદલ આપનો હૃદયપૂર્વક આભાર.</p>
      <p>આપની ઉપસ્થિતિ અને સહયોગથી આ અધિવેશન સફળ બન્યું. આપનું <b>સહભાગિતા પ્રમાણપત્ર</b> આ ઈમેલ સાથે PDF સ્વરૂપે જોડેલ છે. નીચેના બટન પરથી પણ આપ તેને ગમે ત્યારે ડાઉનલોડ કરી શકો છો.</p>
      <p style="margin:20px 0">${button(certificateUrl(r.pass.token, site), "પ્રમાણપત્ર ડાઉનલોડ કરો")}</p>
      <p>સંગઠનના આગામી કાર્યક્રમોમાં પણ આપનો આવો જ સહયોગ મળતો રહેશે એવી અપેક્ષા સહ,</p>
      <p>આપનો,<br><b>ડૉ. નિર્મલસિંહ ઝાલા</b><br>સંયોજક<br><span style="color:#6b625b">મંત્રી, ABRSM ગુજરાત (કોલેજ)</span></p>`, GU),
    attachments: [{
      filename: certificateFilename(r),
      content: (await certificatePdf(r, signatories)).toString("base64"),
    }],
  }),
};

// Sends one email to a participant (a registration or a user account). Never throws — returns true when Brevo accepted it.
// `origin` is the site address from the current request, used for links when PUBLIC_URL is not set.
export async function notify(kind, to, { origin, ...extra } = {}) {
  if (!mailEnabled) {
    console.log(`[mail off] ${kind} → ${to.email}`);
    return false;
  }
  try {
    const { subject, html, attachments } = await templates[kind](to, siteUrl(origin), extra);
    await send(kind, { to: [to.email], subject, html, attachments });
    return true;
  } catch (err) {
    console.error(`[mail] ${kind} to ${to.email} failed:`, err.message);
    return false;
  }
}

// Issues the Bhojan Pass (it then shows in the participant's account) and emails it with the fee receipt.
// Records the result on the registration so a broadcast can carry on where it stopped.
export async function sendPass(reg, origin) {
  const issuedAt = reg.pass?.issuedAt || new Date();
  if (!reg.pass?.issuedAt) {
    reg.set("pass.issuedAt", issuedAt);
    await Registration.updateOne({ _id: reg._id }, { $set: { "pass.issuedAt": issuedAt } });
  }
  if (!mailEnabled) return { sent: false, error: "Email is not set up on the server (BREVO_API_KEY)." };
  try {
    const payee = payeeOf(await Settings.load());
    const { subject, html, attachments } = await templates.pass(reg, siteUrl(origin), { payee });
    await send("pass", { to: [reg.email], subject, html, attachments });
    const emailedAt = new Date();
    reg.set("pass.emailedAt", emailedAt);
    reg.set("pass.lastError", undefined);
    await Registration.updateOne({ _id: reg._id }, { $set: { "pass.emailedAt": emailedAt }, $unset: { "pass.lastError": "" } });
    return { sent: true };
  } catch (err) {
    console.error(`[mail] Bhojan Pass to ${reg.email} failed:`, err.message);
    reg.set("pass.lastError", err.message.slice(0, 300));
    await Registration.updateOne({ _id: reg._id }, { $set: { "pass.lastError": reg.pass.lastError } });
    return { sent: false, error: err.message };
  }
}

// Certificate email; records the result on the registration so a bulk send can be resumed.
export async function sendCertificate(reg, { origin, signatories }) {
  if (!mailEnabled) return { sent: false, error: "Email is not set up on the server (BREVO_API_KEY)." };
  try {
    const { subject, html, attachments } = await templates.certificate(reg, siteUrl(origin), { signatories });
    await send("certificate", { to: [reg.email], subject, html, attachments });
    await Registration.updateOne({ _id: reg._id }, { $set: { "certificate.emailedAt": new Date() }, $unset: { "certificate.lastError": "" } });
    return { sent: true };
  } catch (err) {
    console.error(`[mail] certificate to ${reg.email} failed:`, err.message);
    await Registration.updateOne({ _id: reg._id }, { $set: { "certificate.lastError": err.message.slice(0, 300) } });
    return { sent: false, error: err.message };
  }
}

// One committee-composed email (see lib/campaign.js). It goes through the same `send` as the rest of
// the conference mail, so it counts towards the daily limit, and wears the same layout so it does not
// look as though it came from somewhere else. Throws on failure; the caller records it per recipient.
// `{name}` in the message becomes the recipient's name. A message written in Gujarati gets the Gujarati heading and
// footer. `certificateUrl` adds a button for downloading the certificate attached to the email.
export async function sendCampaignEmail({ to, subject, body, attachments, name = "", certificateUrl: certUrl }) {
  const text = String(body).replace(/\{name\}/g, name);
  const download = certUrl ? `<p style="margin:20px 0">${button(certUrl, GUJARATI.test(body) ? "પ્રમાણપત્ર ડાઉનલોડ કરો" : "Download certificate")}</p>` : "";
  // The button goes after the first paragraph that mentions the certificate, or at the end when none does.
  const parts = String(text).trim().split(/\n{2,}/);
  const at = parts.findIndex((p) => /પ્રમાણપત્ર|certificate/i.test(p));
  const html = at < 0 || !download
    ? paragraphs(text) + download
    : paragraphs(parts.slice(0, at + 1).join("\n\n")) + download + (parts.length > at + 1 ? paragraphs(parts.slice(at + 1).join("\n\n")) : "");
  await send("campaign", { to: [to], subject: subject.replace(/\{name\}/g, name), html: layout(html, GUJARATI.test(body) ? GU : {}), attachments });
}

const GUJARATI = /[\u0A80-\u0AFF]/;
