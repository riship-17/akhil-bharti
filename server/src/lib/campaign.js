import { Campaign, Registration, Settings } from "../models.js";
import { readFile } from "./files.js";
import { newPassToken, passQrPng, siteUrl } from "./pass.js";
import { certificateFilename, certificatePdf } from "./certificate.js";
import { certificateUrl, isLimitError, mailQuota, sendCampaignEmail } from "./mail.js";

// Committee emails composed in the organiser panel, sent one recipient at a time so each person gets
// their own copy (no shared To:, so nobody sees anyone else's address). Sending goes out in phases
// against the same rolling daily limit as the pass and certificate broadcasts: it sends while the
// limit allows, pauses when it is used up, and carries on by itself once room frees up or the server
// restarts. Progress lives on the campaign document, so a phase survives a restart.
//
// This keeps its own loop rather than joining lib/bulk.js's JOBS table: those two jobs are keyed by a
// fixed name and queued in Settings, while there can be any number of campaigns at once. Both share
// the parts that matter (mailQuota and isLimitError), so the daily limit is still one budget.

// Campaigns being sent right now, so a second press of the button or a scheduler tick cannot start
// the same one twice. Cleared when the phase ends.
const running = new Set();

const PAUSE_ON_PROVIDER_LIMIT = 60 * 60 * 1000;

export const unsentOf = (c) => c.recipients.filter((r) => !r.sentAt && !r.error);

// What the organiser panel shows for one campaign: the counts, and why it is waiting if it is.
export function campaignSummary(c, quota) {
  const sent = c.recipients.filter((r) => r.sentAt).length;
  const failed = c.recipients.filter((r) => r.error).length;
  return {
    id: String(c._id),
    subject: c.subject,
    body: c.body,
    status: c.status,
    attachPass: Boolean(c.attachPass),
    attachCertificate: Boolean(c.attachCertificate),
    toArrived: Boolean(c.toArrived),
    tests: c.tests || [],
    attachments: c.attachments.map(({ fileId, filename, contentType, size }) => ({ fileId: String(fileId), filename, contentType, size })),
    total: c.recipients.length,
    sent,
    failed,
    pending: c.recipients.length - sent - failed,
    running: running.has(String(c._id)),
    waitingUntil: c.waitingUntil,
    lastError: c.lastError,
    startedAt: c.startedAt,
    finishedAt: c.finishedAt,
    updatedAt: c.updatedAt,
    ...(quota ? { quota } : {}),
  };
}

// One participant's registration QR code, as the PNG that goes on their email. A registration an
// organiser confirmed but never emailed has a token with no issue date, and the gate turns such a pass
// away, so it is issued here as sending the pass by email does.
async function passAttachment(person, origin) {
  const r = await Registration.findById(person.reg);
  if (!r) throw new Error("This registration no longer exists.");
  if (!r.pass?.token || !r.pass?.issuedAt) {
    if (!r.pass?.token) r.set("pass.token", (await import("./pass.js")).newPassToken());
    if (!r.pass?.issuedAt) r.set("pass.issuedAt", new Date());
    await r.save();
  }
  return {
    filename: `${r.regNo}-registration-qr.png`,
    content: (await passQrPng(r.pass.token, siteUrl(origin))).toString("base64"),
  };
}

// One participant's certificate of participation, made as their email is built (a PDF per person is too much to
// keep: 1,600 of them would fill the database). The download link in the email uses the pass token, so a
// registration without one is given one here. updateOne rather than save(): a registration added from the paper
// on-spot sheet may have no phone number, which save() would refuse.
async function certificateFor(person, origin, signatories) {
  const r = await Registration.findById(person.reg);
  if (!r) throw new Error("This registration no longer exists.");
  if (!r.pass?.token) {
    r.set("pass.token", newPassToken());
    await Registration.updateOne({ _id: r._id }, { $set: { "pass.token": r.pass.token } });
  }
  return {
    attachment: { filename: certificateFilename(r), content: (await certificatePdf(r, signatories)).toString("base64") },
    url: certificateUrl(r.pass.token, siteUrl(origin)),
    name: r.fullName,
  };
}

// The email for one person: the shared files, plus their own QR code and certificate when the campaign asks for them.
export async function emailFor(c, person, shared, signatories) {
  const mine = [];
  let cert;
  if (c.attachCertificate) {
    cert = await certificateFor(person, c.origin, signatories);
    mine.push(cert.attachment);
  }
  if (c.attachPass) mine.push(await passAttachment(person, c.origin));
  return {
    to: person.email,
    name: cert?.name || person.name || "",
    subject: c.subject,
    body: c.body,
    attachments: [...mine, ...shared],
    certificateUrl: cert?.url,
  };
}

// Reads every attachment out of GridFS once per phase, base64 for Brevo, and reuses it for all
// recipients: the same bytes go to everyone, so reading them per person would be wasted work.
async function loadAttachments(c) {
  return Promise.all(
    c.attachments.map(async ({ fileId, filename }) => ({
      filename,
      content: (await readFile(fileId)).toString("base64"),
    }))
  );
}

// Starts or restarts a campaign. Recipients who already went out are left alone, so pressing send
// again after a pause or a failure only tries the ones still waiting.
export { loadAttachments };

export async function queueCampaign(id, origin) {
  const c = await Campaign.findById(id);
  if (!c) return null;
  if (origin) c.origin = origin;
  // A previous phase may have marked people failed; a fresh press should try them again.
  c.recipients.forEach((r) => {
    if (!r.sentAt) r.error = undefined;
  });
  c.status = "sending";
  c.waitingUntil = undefined;
  c.lastError = undefined;
  c.startedAt ??= new Date();
  c.finishedAt = undefined;
  await c.save();
  runCampaign(String(c._id)).catch((err) => console.error(`[campaign ${c._id}] send failed:`, err));
  return c;
}

export async function stopCampaign(id) {
  const c = await Campaign.findById(id);
  if (!c) return null;
  if (c.status === "sending" || c.status === "paused") {
    c.status = "stopped";
    c.waitingUntil = undefined;
    c.finishedAt = new Date();
    await c.save();
  }
  return c;
}

// One phase: send until the daily limit runs out, the provider refuses, or the admin stops it.
async function runCampaign(id) {
  if (running.has(id)) return;
  running.add(id);
  try {
    const c = await Campaign.findById(id);
    if (!c || c.status !== "sending") return;
    if (!c.subject.trim()) {
      c.status = "draft";
      c.lastError = "The email has no subject.";
      await c.save();
      return;
    }

    const attachments = await loadAttachments(c);
    const signatories = (await Settings.load()).certificate?.signatories;
    for (const person of unsentOf(c)) {
      // Re-read the status each time so Stop takes effect mid-phase rather than at the end.
      const live = await Campaign.findById(id).select("status").lean();
      if (live?.status !== "sending") return;

      const quota = await mailQuota();
      if (!quota.left) {
        c.status = "paused";
        c.waitingUntil = quota.freeAt;
        await c.save();
        return;
      }

      try {
        // The shared files go to everybody; the QR code and the certificate are this one participant's and
        // nobody else's, so they are made here rather than with the others.
        await sendCampaignEmail(await emailFor(c, person, attachments, signatories));
        person.sentAt = new Date();
      } catch (err) {
        if (isLimitError(err.message)) {
          // Brevo's own limit, not ours: wait an hour and carry on, leaving this person unsent.
          c.status = "paused";
          c.waitingUntil = new Date(Date.now() + PAUSE_ON_PROVIDER_LIMIT);
          c.lastError = err.message;
          await c.save();
          return;
        }
        console.error(`[campaign ${id}] ${person.email} failed:`, err.message);
        person.error = err.message.slice(0, 300);
      }
      await c.save();
      await sleep(600); // stay under Brevo's rate limit
    }

    c.status = "sent";
    c.waitingUntil = undefined;
    c.finishedAt = new Date();
    await c.save();
  } finally {
    running.delete(id);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Picks up campaigns paused for the daily limit once their wait is over, and any that a restart cut
// off mid-phase. Called from the same tick as the pass and certificate jobs.
export async function resumeCampaigns() {
  const due = await Campaign.find({
    status: { $in: ["sending", "paused"] },
    $or: [{ waitingUntil: { $exists: false } }, { waitingUntil: null }, { waitingUntil: { $lte: new Date() } }],
  })
    .select("_id status")
    .lean();

  for (const { _id, status } of due) {
    const id = String(_id);
    if (running.has(id)) continue;
    // A paused campaign whose wait is over goes back to sending before the phase starts.
    if (status === "paused") await Campaign.updateOne({ _id }, { $set: { status: "sending" }, $unset: { waitingUntil: "" } });
    await runCampaign(id).catch((err) => console.error(`[campaign ${id}]`, err));
  }
}

// Its own timer rather than a line inside startBulkScheduler, so the pass and certificate broadcasts
// that run the live event keep working exactly as they did.
export function startCampaignScheduler() {
  const tick = () => resumeCampaigns().catch((err) => console.error("[campaign]", err));
  setInterval(tick, 5 * 60 * 1000).unref();
  tick();
}
