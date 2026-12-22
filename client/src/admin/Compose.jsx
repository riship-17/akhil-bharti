import { useCallback, useEffect, useMemo, useState } from "react";
import { upload } from "../api.js";
import { CADRES, DISTRICTS } from "../../../shared/constants.js";

// Committee emails: write a message, attach a file, pick which participants it goes to, and send.
// Sending goes out in phases against the daily limit, so a large list keeps going on its own after
// the limit is reached (see server/src/lib/campaign.js).

const STATUSES = [
  { value: "verified", label: "Confirmed" },
  { value: "pending", label: "Awaiting payment check" },
  { value: "rejected", label: "Rejected" },
];

const kb = (n) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const at = (d) => new Date(d).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" });

export default function Compose({ call, token }) {
  const [list, setList] = useState(null);
  const [openId, setOpenId] = useState(null);
  const [msg, setMsg] = useState("");

  const load = useCallback(async () => {
    try {
      setList(await call("/admin/campaigns"));
    } catch (err) {
      setMsg(err.message);
    }
  }, [call]);

  useEffect(() => { load(); }, [load]);

  async function create() {
    setMsg("");
    try {
      const c = await call("/admin/campaigns", { method: "POST" });
      await load();
      setOpenId(c.id);
    } catch (err) {
      setMsg(err.message);
    }
  }

  if (openId) {
    return <Editor id={openId} call={call} token={token} onClose={() => { setOpenId(null); load(); }} />;
  }

  return (
    <div className="admin-main">
      <div className="admin-head">
        <h1>Committee email</h1>
        <button type="button" className="btn" onClick={create}>Write a new email</button>
      </div>

      {msg && <p className="field-error">{msg}</p>}
      {list && !list.mailEnabled && (
        <p className="admin-hint">Email is not set up on the server, so nothing can be sent. Add <code>BREVO_API_KEY</code> to turn it on.</p>
      )}
      {list && (
        <p className="muted small">
          {list.quota.left} of {list.quota.limit} emails left in the last 24 hours. A send pauses at the limit and carries
          on by itself once room frees up — you can close this page while it runs.
        </p>
      )}

      {!list ? (
        <p className="muted">Loading…</p>
      ) : !list.items.length ? (
        <p className="muted">No emails yet. <b>Write a new email</b> to send a notice to participants.</p>
      ) : (
        <div className="table-wrap">
          <table className="reg-table">
            <thead>
              <tr><th>Subject</th><th>To</th><th>Status</th><th>Last change</th><th /></tr>
            </thead>
            <tbody>
              {list.items.map((c) => (
                <tr key={c.id}>
                  <td>{c.subject || <span className="muted">(no subject)</span>}</td>
                  <td>{c.total} {c.total === 1 ? "person" : "people"}</td>
                  <td><StatusText c={c} /></td>
                  <td className="muted small">{at(c.updatedAt)}</td>
                  <td><button type="button" className="link" onClick={() => setOpenId(c.id)}>Open</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function StatusText({ c }) {
  if (c.status === "draft") return <span className="muted">Draft</span>;
  const failed = c.failed > 0 ? <>, <span className="bad">{c.failed} failed</span></> : null;
  if (c.status === "sent") return <>{c.sent} sent{failed}</>;
  if (c.status === "stopped") return <>Stopped · {c.sent} sent, {c.pending} remaining{failed}</>;
  if (c.status === "paused") {
    return <>Paused · {c.sent} sent, {c.pending} remaining{failed}{c.waitingUntil && <> — resumes {at(c.waitingUntil)}</>}</>;
  }
  return <>Sending · {c.sent} sent, {c.pending} remaining{failed}</>;
}

// How far a send has got. The three numbers are what an organiser watching a broadcast wants: how many
// are in, how many bounced, and how many are still to go. `pending` comes from the server rather than
// being worked out here, so it always agrees with what the queue will actually do next.
// Who the email reached, in three lists. A conference-sized send is 2,500 names, so each list is behind a
// summary rather than on the page, but it is the thing the committee is asked for afterwards, and the
// whole lot downloads as a spreadsheet.
function RecipientLists({ c, id, token }) {
  const all = c.recipients || [];
  const sent = all.filter((r) => r.sentAt);
  const failed = all.filter((r) => r.error);
  const waiting = all.filter((r) => !r.sentAt && !r.error);
  const line = (r, extra) => (
    <li key={r.email + (r.sentAt || "")}>
      {r.name} <span className="muted">· {r.email}</span>{extra}
    </li>
  );
  return (
    <>
      {failed.length > 0 && (
        <details open={failed.length <= 20}>
          <summary><b className="bad">{failed.length} failed</b> — these did not go out</summary>
          <ul className="recipient-report">
            {failed.map((r) => line(r, <> — <span className="bad">{r.error}</span></>))}
          </ul>
        </details>
      )}
      {sent.length > 0 && (
        <details>
          <summary><b>{sent.length} sent</b> — who received it</summary>
          <ul className="recipient-report">
            {sent.map((r) => line(r, <span className="muted"> · {at(r.sentAt)}</span>))}
          </ul>
        </details>
      )}
      {waiting.length > 0 && (
        <details>
          <summary><b>{waiting.length} remaining</b> — still to go</summary>
          <ul className="recipient-report">{waiting.map((r) => line(r, null))}</ul>
        </details>
      )}
      <p className="muted small">
        <a href={`/api/admin/campaigns/${id}/recipients.csv?t=${encodeURIComponent(token)}`}>
          Download the full list as a spreadsheet
        </a>
      </p>
    </>
  );
}

function SendProgress({ c }) {
  const done = c.sent + c.failed;
  const pct = c.total ? Math.round((done / c.total) * 100) : 0;
  return (
    <>
      <div className="send-bar" role="progressbar" aria-valuenow={done} aria-valuemin={0} aria-valuemax={c.total}
        aria-label={`${done} of ${c.total} processed`}>
        <span style={{ width: `${pct}%` }} />
      </div>
      <p className="send-figures">
        <span><b>{c.sent}</b> sent</span>
        <span className={c.failed ? "bad" : "muted"}><b>{c.failed}</b> failed</span>
        <span><b>{c.pending}</b> remaining</span>
        <span className="muted">{pct}% of {c.total}</span>
      </p>
      {c.failed > 0 && c.status !== "sending" && (
        <p className="muted small">Pressing send again tries the {c.failed} that failed; everyone already sent is skipped.</p>
      )}
    </>
  );
}

function Editor({ id, call, token, onClose }) {
  const [c, setC] = useState(null);
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [chosen, setChosen] = useState(new Set());
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [attachPass, setAttachPass] = useState(false);
  const [attachCertificate, setAttachCertificate] = useState(false);
  const [toArrived, setToArrived] = useState(false);
  // A test goes to one person only, as they would get it, and leaves the email unsent.
  const [testOnly, setTestOnly] = useState(false);
  const [testTo, setTestTo] = useState("9825738738");

  const path = `/admin/campaigns/${id}`;
  const locked = c && c.status !== "draft" && c.status !== "stopped";

  // Loads the campaign, and keeps refreshing while a send is going on so progress moves by itself.
  useEffect(() => {
    let timer;
    const load = () =>
      call(path)
        .then((d) => {
          setC(d);
          if (!dirty) {
            setSubject(d.subject);
            setBody(d.body);
            setChosen(new Set(d.recipients.map((r) => String(r.reg))));
            setAttachPass(Boolean(d.attachPass));
            setAttachCertificate(Boolean(d.attachCertificate));
            setToArrived(Boolean(d.toArrived));
          }
          if (d.status === "sending") timer = setTimeout(load, 3000);
          else if (d.status === "paused") timer = setTimeout(load, 60000);
        })
        .catch((e) => setMsg(e.message));
    load();
    return () => clearTimeout(timer);
  }, [call, path, dirty]);

  async function save(extra = {}) {
    setMsg("");
    const d = await call(path, {
      method: "PATCH",
      body: { subject, body, attachPass, attachCertificate, toArrived, ...(toArrived ? {} : { recipientIds: [...chosen] }), ...extra },
    });
    setC((prev) => ({ ...prev, ...d }));
    setDirty(false);
    return d;
  }

  async function saveDraft() {
    setBusy(true);
    try {
      await save();
      setMsg("Saved.");
    } catch (err) {
      setMsg(err.message);
    }
    setBusy(false);
  }

  async function send() {
    setBusy(true);
    setMsg("");
    try {
      await save();
      const d = await call(`${path}/send`, { method: "POST" });
      setC((prev) => ({ ...prev, ...d }));
      setConfirm(false);
    } catch (err) {
      setMsg(err.message);
    }
    setBusy(false);
  }

  async function sendTest() {
    setBusy(true);
    setMsg("");
    try {
      await save();
      const d = await call(`${path}/test`, { method: "POST", body: { to: testTo } });
      setMsg(`Test sent to ${d.to.fullName} (${d.to.regNo}) at ${d.to.email}. Nobody else got it.`);
      setC({ ...c, ...(await call(path)) });
    } catch (err) {
      setMsg(err.message);
    }
    setBusy(false);
  }

  async function act(action) {
    setMsg("");
    try {
      setC({ ...c, ...(await call(`${path}/${action}`, { method: "POST" })) });
    } catch (err) {
      setMsg(err.message);
    }
  }

  async function attach(files) {
    const chosen = [...(files || [])];
    if (!chosen.length) return;
    const form = new FormData();
    chosen.forEach((f) => form.append("file", f));
    setBusy(true);
    setMsg("");
    try {
      // Saved against the draft straight away, so the files survive a closed tab like the text does.
      if (dirty) await save();
      setC({ ...c, ...(await upload(`${path}/attachments`, form, { token })) });
    } catch (err) {
      setMsg(err.message);
    }
    setBusy(false);
  }

  async function removeAttachment(fileId) {
    setMsg("");
    try {
      setC({ ...c, ...(await call(`${path}/attachments/${fileId}`, { method: "DELETE" })) });
    } catch (err) {
      setMsg(err.message);
    }
  }

  async function remove() {
    if (!window.confirm("Delete this email? This cannot be undone.")) return;
    try {
      await call(path, { method: "DELETE" });
      onClose();
    } catch (err) {
      setMsg(err.message);
    }
  }

  if (!c) return <div className="admin-main"><p className="muted">Loading…</p></div>;

  const used = c.attachments.reduce((n, a) => n + (a.size || 0), 0);
  const count = toArrived ? c.arrivedCount || 0 : chosen.size;

  return (
    <div className="admin-main">
      <div className="admin-head">
        <h1>{locked ? "Email being sent" : "Write an email"}</h1>
        <button type="button" className="link" onClick={onClose}>← All emails</button>
      </div>

      {msg && <p className={msg === "Saved." || msg.startsWith("Test sent") ? "muted small" : "field-error"}>{msg}</p>}

      {locked && (
        <section className="panel">
          <h2>Progress</h2>
          <SendProgress c={c} />
          {c.quota && (
            <p className="muted small">
              Emails in the last 24 hours: <b>{c.quota.used}</b> of the daily limit of <b>{c.quota.limit}</b>
              {c.quota.left === 0 && " — the limit is used up"} (change it under Payment &amp; settings).
            </p>
          )}
          {c.status === "paused" && (
            <p className="muted small">
              Paused for the daily limit{c.waitingUntil && <> — carries on by itself {at(c.waitingUntil)}</>}.
              {c.lastError && <> Last message from Brevo: {c.lastError}</>}
            </p>
          )}
          {c.status === "sending" && <p className="muted small">Sending now. You can close this page; it keeps going on the server.</p>}
          {(c.status === "sending" || c.status === "paused") && (
            <button type="button" className="link" onClick={() => act("stop")}>Stop sending</button>
          )}
          {c.status === "stopped" && <button type="button" className="btn" onClick={() => act("send")}>Carry on sending</button>}
          <RecipientLists c={c} id={id} token={token} />
        </section>
      )}

      {c.tests?.length > 0 && (
        <section className="panel">
          <h2>Test emails sent</h2>
          <ul className="recipient-report">
            {c.tests.map((t) => (
              <li key={t.email + t.sentAt}>
                {t.name} <span className="muted">· {t.regNo} · {t.email} · {at(t.sentAt)}</span>
                {t.error && <> — <span className="bad">failed: {t.error}</span></>}
              </li>
            ))}
          </ul>
          <p className="muted small">Test copies only. These people are not counted as sent below, so they still get the real email.</p>
        </section>
      )}

      <section className="panel">
        <h2>Message</h2>
        <label className="field-label" htmlFor="subject"><span className="field-en">Subject</span></label>
        <input id="subject" value={subject} disabled={locked} maxLength={200}
          onChange={(e) => { setSubject(e.target.value); setDirty(true); }} />

        <label className="field-label" htmlFor="body"><span className="field-en">Message</span></label>
        <textarea id="body" rows={12} value={body} disabled={locked} maxLength={20000}
          onChange={(e) => { setBody(e.target.value); setDirty(true); }} />
        <p className="muted small">
          Plain text. Leave a blank line between paragraphs. The conference heading and footer are added automatically
          (in Gujarati when the message is in Gujarati), so there is no need to write them. Write <code>{"{name}"}</code> where
          each person&apos;s own name should go.
        </p>
      </section>

      <section className="panel">
        <h2>Attachments</h2>
        <label className="attach-pass">
          <input type="checkbox" checked={attachPass} disabled={locked}
            onChange={(e) => { setAttachPass(e.target.checked); setDirty(true); }} />
          <span>
            <b>Attach each person&apos;s own registration QR code</b>
            <span className="muted small">
              Every recipient gets their own code as a PNG, named after their registration number — not a
              shared file. This is what to use for sending participants the code they show at the gate.
            </span>
          </span>
        </label>
        <label className="attach-pass">
          <input type="checkbox" checked={attachCertificate} disabled={locked}
            onChange={(e) => { setAttachCertificate(e.target.checked); setDirty(true); }} />
          <span>
            <b>Attach each person&apos;s own certificate of participation</b>
            <span className="muted small">
              Every recipient gets their own certificate as a PDF with their name on it, made as their email goes out,
              and a button to download it again. Sending this releases certificates on the website as well.
            </span>
          </span>
        </label>
        {c.attachments.length > 0 && (
          <ul className="muted small">
            {c.attachments.map((a) => (
              <li key={a.fileId}>
                <a href={`/api/admin/campaigns/${id}/attachments/${a.fileId}`} target="_blank" rel="noopener">{a.filename}</a>
                {" "}({kb(a.size)})
                {!locked && <> · <button type="button" className="link" onClick={() => removeAttachment(a.fileId)}>Remove</button></>}
              </li>
            ))}
          </ul>
        )}
        {!locked && (
          <>
            <input type="file" multiple accept="image/jpeg,image/png,image/webp,application/pdf" disabled={busy}
              onChange={(e) => { attach(e.target.files); e.target.value = ""; }} />
            <p className="muted small">
              JPG, PNG or PDF — pick several at once if you need to. Up to 10 files and 4 MB in total
              ({kb(used)} used, {c.attachments.length} of 10 files). Every recipient gets their own copy of every
              file, so keep them small — for anything bigger, put it on the website and send the link in the
              message instead.
            </p>
          </>
        )}
      </section>

      {!locked && (
        <section className="panel">
          <label className="attach-pass">
            <input type="checkbox" checked={toArrived}
              onChange={(e) => { setToArrived(e.target.checked); setDirty(true); }} />
            <span>
              <b>Send to everyone who arrived ({c.arrivedCount ?? "…"} people)</b>
              <span className="muted small">
                Everyone whose pass was scanned at the gate or who was marked arrived at the desk, and has an email
                address. Untick to pick people yourself.
              </span>
            </span>
          </label>
        </section>
      )}

      {!locked && !toArrived && <Recipients call={call} chosen={chosen} setChosen={(s) => { setChosen(s); setDirty(true); }} />}

      {!locked && (
        <section className="panel">
          <h2>Send</h2>
          {!c.mailEnabled && <p className="field-error">Email is not set up on the server (BREVO_API_KEY).</p>}
          <label className="attach-pass">
            <input type="checkbox" checked={testOnly} onChange={(e) => { setTestOnly(e.target.checked); setConfirm(false); }} />
            <span>
              <b>Test only: send one copy to just this person</b>
              <span className="muted small">
                Mobile number, registration number or email. They get exactly what everyone would get, with their own
                name{attachCertificate ? " and certificate" : ""}. Nobody else is emailed and the email stays unsent.
              </span>
              {testOnly && <input value={testTo} onChange={(e) => setTestTo(e.target.value)} aria-label="Send the test to" style={{ maxWidth: 260 }} />}
            </span>
          </label>
          {testOnly ? (
            <button type="button" className="btn" disabled={busy || !c.mailEnabled || !testTo.trim() || !subject.trim() || !body.trim()}
              onClick={sendTest}>{busy ? "Sending…" : "Send the test"}</button>
          ) : confirm ? (
            <div className="broadcast-confirm">
              <p>
                Send “{subject || "(no subject)"}” to <b>{count}</b> {count === 1 ? "participant" : "participants"}
                {toArrived && <> (everyone who arrived)</>}
                {attachCertificate && <> with each person&apos;s own certificate</>}
                {attachPass && <>{attachCertificate ? " and" : " with"} each person&apos;s own QR code</>}
                {c.attachments.length > 0 && <>{attachPass || attachCertificate ? " and" : " with"} {c.attachments.length} shared attachment{c.attachments.length > 1 ? "s" : ""}</>}?
              </p>
              <button type="button" className="btn" disabled={busy} onClick={send}>{busy ? "Starting…" : "Yes, send it"}</button>
              <button type="button" className="link" onClick={() => setConfirm(false)}>Cancel</button>
            </div>
          ) : (
            <>
              <button type="button" className="btn" disabled={busy || !c.mailEnabled || !count || !subject.trim() || !body.trim()}
                onClick={() => setConfirm(true)}>Send to {count} {count === 1 ? "person" : "people"}</button>
              {" "}
              <button type="button" className="link" disabled={busy} onClick={saveDraft}>Save draft</button>
              {" · "}
              <button type="button" className="link" onClick={remove}>Delete</button>
            </>
          )}
        </section>
      )}
    </div>
  );
}

// The participant picker: narrow the list with the filters, then tick people or take everyone shown.
function Recipients({ call, chosen, setChosen }) {
  const [filters, setFilters] = useState({ status: "verified", district: "", cadre: "", q: "" });
  const [items, setItems] = useState(null);
  const [msg, setMsg] = useState("");

  useEffect(() => {
    const params = new URLSearchParams(Object.entries(filters).filter(([, v]) => v));
    const timer = setTimeout(() => {
      call(`/admin/campaign-recipients?${params}`)
        .then((d) => setItems(d.items))
        .catch((e) => setMsg(e.message));
    }, 250); // wait out typing in the search box
    return () => clearTimeout(timer);
  }, [call, filters]);

  const shownIds = useMemo(() => (items || []).map((r) => String(r._id)), [items]);
  const allShown = shownIds.length > 0 && shownIds.every((id) => chosen.has(id));

  const toggle = (id) => {
    const next = new Set(chosen);
    next.has(id) ? next.delete(id) : next.add(id);
    setChosen(next);
  };

  const toggleAllShown = () => {
    const next = new Set(chosen);
    shownIds.forEach((id) => (allShown ? next.delete(id) : next.add(id)));
    setChosen(next);
  };

  const set = (k) => (e) => setFilters({ ...filters, [k]: e.target.value });

  return (
    <section className="panel">
      <h2>Who it goes to</h2>
      <p><b>{chosen.size}</b> {chosen.size === 1 ? "participant" : "participants"} chosen{chosen.size > 0 && <> · <button type="button" className="link" onClick={() => setChosen(new Set())}>Clear</button></>}</p>

      <div className="filters">
        <select value={filters.status} onChange={set("status")} aria-label="Status">
          <option value="">Any status</option>
          {STATUSES.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
        </select>
        <select value={filters.district} onChange={set("district")} aria-label="District">
          <option value="">Any district</option>
          {DISTRICTS.map((d) => <option key={d.value} value={d.value}>{d.en}</option>)}
        </select>
        <select value={filters.cadre} onChange={set("cadre")} aria-label="Cadre">
          <option value="">Any cadre</option>
          {CADRES.map((d) => <option key={d.value} value={d.value}>{d.en}</option>)}
        </select>
        <input placeholder="Search name, email, registration no." value={filters.q} onChange={set("q")} />
      </div>

      {msg && <p className="field-error">{msg}</p>}
      {!items ? (
        <p className="muted">Loading…</p>
      ) : !items.length ? (
        <p className="muted">Nobody matches these filters.</p>
      ) : (
        <>
          <p className="muted small">
            {items.length} shown ·{" "}
            <button type="button" className="link" onClick={toggleAllShown}>
              {allShown ? "Unpick everyone shown" : "Pick everyone shown"}
            </button>
          </p>
          <div className="recipient-list">
            {items.map((r) => {
              const id = String(r._id);
              return (
                <label key={id} className="recipient">
                  <input type="checkbox" checked={chosen.has(id)} onChange={() => toggle(id)} />
                  <span>{r.fullName} <span className="muted small">· {r.regNo} · {r.email}</span></span>
                </label>
              );
            })}
          </div>
        </>
      )}
    </section>
  );
}
