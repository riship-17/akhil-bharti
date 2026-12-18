# ABRSM Gujarat – State Conference 2026 Registration

MERN app for conference registration: participants create an account, fill in their details, pay ₹500 by scanning the organiser's UPI QR and upload the payment screenshot. Organisers verify payments in the admin panel and send each participant a Bhojan Pass (a QR code for the food counter) by email — one at a time or as a broadcast — and a certificate of participation after the conference.

```
client/   React (Vite) — public site + /admin panel
server/   Express + MongoDB (Mongoose). Uploads stored in MongoDB GridFS
shared/   Form options (districts, designations) and validation used by both
```

## Run locally

```bash
npm install                          # installs client + server (npm workspaces)
cp server/.env.example server/.env   # then edit the values
npm run dev                          # API on :5050, site on http://localhost:5173
```

Needs MongoDB running locally (`brew services start mongodb-community`) or a MongoDB Atlas connection string in `MONGODB_URI`.

- Public site: `http://localhost:5173`
- Organiser panel: `http://localhost:5173/admin` (password = `ADMIN_PASSWORD` in `server/.env`)

## How registration works

1. **Account.** Participants create an account (name, email, mobile, password) and log in. Passwords are hashed with scrypt. "Forgot password" emails a reset link that works for 30 minutes (needs email, see below); resetting signs out every other session.
2. **Form + UPI payment.** The last step of the form shows a QR code for the organiser's PhonePe UPI `9879930825-4@ybl` with ₹500 pre-filled (on phones there is also a *Pay in UPI app* button). The participant pays, enters the UTR (12 digits for UPI; checked as they type, and no two registrations can share one) and uploads the payment screenshot. One active registration per account; the registration always uses the account's email.
3. **Verification.** Organisers upload the PhonePe statement on the **Payments** page. Every pending registration whose UTR is in it with the right amount is verified automatically (see *Verifying payments* below). If the payment is already in an uploaded statement when someone registers, they are confirmed straight away.
4. **Bhojan Pass.** Verified participants are emailed their pass automatically, within the daily email limit. It also appears under **My registration** (`/account`), where participants can see their status and add or correct their UTR until the payment is found.

Registrations made before accounts existed are linked to an account automatically when someone signs up with the same email and mobile number.

### Screenshot storage

Screenshots are stored in MongoDB (GridFS), so they are kept small: the browser first shrinks the image (max 1080 px wide, JPEG), then the server re-encodes it as WebP, at most 900 px wide (`server/src/lib/files.js`). A typical 1–3 MB phone screenshot ends up around 40–120 KB with the UTR still readable. PDFs can't be shrunk this way and are only accepted up to 2 MB. iPhone HEIC photos are converted in Safari; elsewhere participants are asked for a JPG/PNG.

## First-time setup in the admin panel

Go to **Payment & settings** and:
1. Check the UPI ID (defaults to `9879930825-4@ybl`, AKHIL BHARTIY RASHTRIY SHAIKSHIK MAHASANGH GUJARAT). The site turns it into a QR with ₹500 pre-filled. You can upload the PhonePe QR image instead, but then participants must type the amount themselves.
2. Fill in bank name, account number and IFSC (optional — empty fields are hidden).
3. Add contact people so participants can call for help.

## Verifying payments

Once or twice a day, download the statement from PhonePe (*History → Download statement*) and upload it as it is (.csv or .xlsx; PhonePe's ".csv" is really an Excel file) on **Payments** (`server/src/lib/statement.js`). Uploading overlapping dates is fine: payments are kept by UTR, so ones already uploaded are skipped. For each pending registration whose UTR is in the statement:
- **Same amount** → verified, and the Bhojan Pass is emailed automatically.
- **Different amount** → stays pending, flagged in red. Open it: **Verify with ₹X** accepts the amount received (the Sahay Shulk becomes X − ₹500), or reject it with a note.

The Payments tabs show what is left to check: *Paid, not registered* (money with a UTR no registration has: usually a typo) and *Registered, UTR not found*. Opening a registration whose UTR isn't found lists **possible payments** from the statement (a UTR one or two characters off, or the same name and amount) with **Use this UTR**. You can also add or edit the UTR by hand (e.g. from the screenshot). **Download Excel** gives the uploaded statements in PhonePe's columns with the matching registration added on the right.

Bank transfers (NEFT / IMPS / RTGS) go straight to the bank account, so they are not in the PhonePe statement: check those against the bank statement and verify by hand. In **Registrations**, click a row, then:
- **Verify payment** — marks it confirmed and emails the Bhojan Pass.
- **Reject** — requires a note; the participant is emailed and sees the note under *My registration*. Its UTR is freed, so they can register again with it.

**Export CSV** downloads the current list (opens correctly in Excel, including Gujarati).

## Sending the Bhojan Pass

Two ways, both from **Registrations**:
- **Automatically:** when a registration is verified (by a statement upload or by hand). After a statement upload the passes go out as a broadcast, within the daily limit.
- **One at a time:** open a verified registration and click **Send Bhojan Pass** (or **Email pass again**).
- **Broadcast:** the *Bhojan Pass* panel at the top shows how many verified participants have been emailed. **Broadcast to N** emails everyone verified who hasn't received it yet, within the daily email limit (see *Daily email limit* below); you can leave the page while it runs. Failed sends are listed and retried by broadcasting again, which never re-sends to people who already got theirs.

The table's *Bhojan Pass* column shows who has been emailed. Without email set up, **Send Bhojan Pass** still puts the pass in the participant's account (the broadcast needs email). A pass link or QR only works once the pass has been sent, and shows **NOT VALID** if the registration is later moved out of *verified*. The same QR code is what the gate workers scan on the day (see *On the day* below).

## Email with Brevo (optional)

Set `BREVO_API_KEY` in `server/.env` (Brevo → SMTP & API → API Keys). The site then emails:

- **Confirmation + Bhojan Pass**, with the fee receipt (PDF) attached: when an organiser sends it (see above). The QR code is shown from `/api/pass/<code>/qr.png` and attached as a PNG, with a link to `/pass/<code>`.
- **Password reset**: when a participant uses *Forgot password*.
- **Rejected**: with the admin's note.
- **Certificate of participation**: after the conference (see below).

**Before going live, verify a sending domain.** In Brevo → Senders, domains & dedicated IPs → Domains, add your domain (for example `abrsmgujarat.org`), add the DNS records it shows (DKIM and a Brevo code record), and wait until it says *Verified*. Then set `MAIL_FROM="ABRSM Gujarat <noreply@abrsmgujarat.org>"`. Until then the only sender Brevo accepts is the address you signed up with, which is why participants would see a personal address on conference mail. A Gmail address cannot be verified as a domain. Set `MAIL_REPLY_TO` if participants should be able to reply to a real inbox.

`PUBLIC_URL` matters more than it did before: Brevo cannot embed an attached image, so the Bhojan Pass QR code in the email is loaded from `PUBLIC_URL/api/pass/<code>/qr.png`. If `PUBLIC_URL` is unset the email falls back to the address the request arrived on, which is wrong for anyone reading the mail later.

### Daily email limit

**Payment & settings → Email sending limit** sets the most emails the site sends in any 24 hours (default 300). Bhojan Pass broadcasts and certificates go out in phases: they send until the limit is reached, pause, and carry on by themselves once room frees up in the rolling 24 hours (also after a server restart). The panels show progress, emails used in the last 24 hours, when sending resumes, and a *Stop sending* link. Single emails (one pass, a password reset, a rejection) always go out and count towards the limit, so keep it within your Brevo plan: the free plan allows 300 emails a day, while paid plans lift the daily cap and bill against a monthly credit balance instead. Check **Brevo → Statistics → Transactional** for what you have left.

Without email set up, the app still works, but nothing is emailed: passes only appear in participants' accounts, and *Forgot password* asks people to call the organisers.

## On the day: scanning people in at the gate

The Bhojan Pass is also the entry pass. Workers at the entrance scan each participant's QR code on their own
phone, and the organiser panel counts how many people actually came.

**Before the day — give each worker a code.** Go to **Attendance → Manage scanners**. Add one scanner per
worker, by name (*Rakesh*, *Gate 1*, …), or click **Add 20 at once** to create twenty in one go. Each gets a
six-character code. Read the code out to the worker; nothing else is needed.

**On the day — the workers.** Each worker opens `https://<your site>/scan` on their own phone, types their
code once (the phone remembers it), and allows the camera. They point the camera at the pass — on a printout
or on the participant's phone — and get a full-screen answer:

| Screen | What it means |
| --- | --- |
| **ALLOW** (green) | Confirmed participant, first scan. They are now counted as having come. |
| **ALREADY SCANNED** (amber) | This pass was used before: it shows when, and which worker scanned it. |
| **NOT CONFIRMED** (red) | The registration isn't verified. Send them to the organiser desk. |
| **NOT RECOGNISED** (grey) | Some other QR code, not a pass for this conference. |

The screen clears by itself, so there is nothing to tap between people. **Undo — wrong person** takes back a
scan the worker made in the last ten minutes. If a pass can't be scanned (a torn printout, a flat battery),
**Find by name or reg. no.** looks the participant up and checks them in by hand. The header keeps a running
count of everyone scanned in and of that worker's own scans.

Two workers scanning the same pass at the same moment can't double-count it: exactly one gets **ALLOW** and
the other is told it was already scanned.

**On the day — the organiser desk.** The **Attendance** page shows how many of the confirmed participants
have come, how many are still to arrive, the turnout, and each worker's tally (so you can see at a glance if
a scanner has stopped working). It refreshes itself every twenty seconds. There are also arrivals per hour,
turnout per district, the full list of who came and when with the worker who scanned them, the list of who
hasn't arrived, and **Export CSV** for both. The desk can check someone in by hand or undo a check-in from
here, or from a registration in **Registrations**.

Codes can be changed or turned off at any time: **New code** signs that worker's phone out (for a lost
phone), **Turn off** blocks the login, and deleting a login keeps the check-ins it already made. Turning
every scanner off at the end of the day closes the scanning app for good.

The camera needs HTTPS, which the live site has. On `http://localhost` it also works for testing; over plain
HTTP to another machine the browser blocks the camera, and only **Find by name** will work.

### Showing the organisers a demo first

**Demo** in the organiser panel's top menu runs a full rehearsal of the gate on made-up people, so
you can show the organisers how the day will work before anybody has registered.

Click **Set up the demo**. It creates eight sample participants — numbered `DEMO-0001` and up — with working
Bhojan Passes, and one practice scanner login with the code **DEMO24**. The page then shows a short script to
read out, a live board, and the eight passes as large QR codes.

Put the page on a screen or projector, have everyone open `/scan` on their own phones and sign in with
`DEMO24`, and let them scan the codes off the screen. The board updates every three seconds, so the room
watches the count go up as people scan. Scanning the same pass twice shows the amber *already scanned*
screen; `DEMO-0008` is left unconfirmed on purpose, so you can show a pass being turned away. **Reset** puts
everybody back to *not arrived* so you can run it again for the next group.

The demo is the real app and the real code — only the data is made up. It cannot touch anything real: the
sample participants live in their own collection, the demo scanner can only scan them (a real pass reads as
*not recognised*), demo scans never appear in the real attendance count, and the demo login is kept out of
the scanner list on the Attendance page. Demo passes open the normal pass page with a **DEMO PASS — NOT
VALID FOR ENTRY** band across the top, and the scanning app shows a **DEMO** band while signed in with the
demo code.

**Click “Finish and clear the demo” when you're done**, and certainly before the conference. While a demo is
set up, the Attendance page shows a reminder — it's there so that no worker signs in with `DEMO24` by mistake
on the day and scans real participants into nothing.

## Certificates

After the conference, go to **Payment & settings → Certificates**:
1. Add up to three signatories (name and role), click **Save changes**, then **preview the certificate**.
2. Click **Send certificates**. Every confirmed participant gets an email with their certificate as a PDF, in daily phases within the email limit, and the page shows progress. If some fail, click the button again; it only sends to people who haven't received theirs yet.

Once certificates have been sent, participants can also download theirs under **My registration**. A single certificate can be previewed or emailed again from the registration drawer.

Certificates are drawn on the server with the bundled Noto Serif fonts (`server/assets/fonts`, SIL Open Font License), so names in Gujarati come out correctly. On Linux, the fonts are picked up through `fonts.conf` in that folder. On macOS, local previews use the system fonts instead and look slightly different.

## Deploy (single service)

Any Node host (Render, Railway, a VPS):

- Build command: `npm install && npm run build`
- Start command: `npm start`
- Environment: `MONGODB_URI` (MongoDB Atlas), `ADMIN_PASSWORD`, `JWT_SECRET`, `PUBLIC_URL`, optional `BREVO_API_KEY` / `MAIL_FROM`

The Express server serves the built React app and the API from the same URL. Uploaded screenshots are kept in MongoDB, so no persistent disk is needed.

### Frontend on Vercel, API on Render

If the site is served from Vercel (project root directory `client`), `client/vercel.json` forwards `/api/*` to the Render service and sends every other path to the React app. Change the Render address in that file if your service URL is different. Set `PUBLIC_URL` on Render to the Vercel address (e.g. `https://akhil-bharti.vercel.app`) so pass, certificate and password-reset links point there.
