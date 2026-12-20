import { useCallback, useEffect, useState } from "react";
import QRCode from "qrcode";
import { rupees } from "../../../shared/constants.js";
import { cleanUtr, validateUtr } from "../../../shared/validate.js";
import { upiLink } from "../components/PaymentPanel.jsx";
import { useConfig } from "../config.js";

// The on-spot registration desk (server/src/routes/spot.js). Participants scan the first QR code to fill
// in the form on their own phone and the second to pay. They appear under "Waiting" by themselves; the
// desk checks the payment and confirms, which also puts them on the arrived list.

const at = (d) => (d ? new Date(d).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" }) : "");

function useQr(text) {
  const [src, setSrc] = useState("");
  useEffect(() => {
    if (text) QRCode.toDataURL(text, { width: 600, margin: 1 }).then(setSrc).catch(() => {});
  }, [text]);
  return src;
}

export default function Spot({ call }) {
  const config = useConfig();
  const [data, setData] = useState(null);
  const [msg, setMsg] = useState("");
  const [done, setDone] = useState("");

  const load = useCallback(() => call("/admin/spot").then(setData).catch((e) => setMsg(e.message)), [call]);

  // People register on their own phones, so the list follows them without a reload.
  useEffect(() => {
    load();
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [load]);

  async function act(r, what, body) {
    setMsg("");
    setDone("");
    try {
      setData(await call(`/admin/spot/${r._id}/${what}`, { method: "POST", body }));
      setDone(what === "confirm" ? `${r.fullName} (${r.regNo}) is confirmed and marked as arrived.` : `${r.fullName} (${r.regNo}) was removed.`);
    } catch (err) {
      setMsg(err.message);
    }
  }

  // Participants' phones cannot open this laptop's own address, so the public site is used when it is known.
  const link = data && `${data.site || window.location.origin}/spot?k=${data.key}`;
  const registerQr = useQr(link);
  const payQr = useQr(config?.qrUrl ? "" : upiLink(config));

  if (!data) return <div className="admin-main"><p className={msg ? "field-error" : "muted"}>{msg || "Loading…"}</p></div>;

  return (
    <div className="admin-main">
      <div className="admin-head">
        <h1>On-spot registration</h1>
        <a className="btn small" href={link} target="_blank" rel="noopener">Register someone on this computer</a>
      </div>
      <p className="muted small">
        <b>{data.waiting.length}</b> waiting · <b>{data.doneCount}</b> registered and arrived · <b>{rupees(data.collected)}</b> collected.
        Updates by itself every 5 seconds.
      </p>

      <div className="spot-qrs">
        <section className="spot-qr">
          <h2>1. Scan to register</h2>
          <p className="muted small">Opens the form on the participant&apos;s own phone</p>
          {registerQr && <img src={registerQr} alt="QR code that opens the on-spot registration form" />}
        </section>
        <section className="spot-qr">
          <h2>2. Scan to pay {rupees(config?.fee)}</h2>
          <p className="muted small">{config?.payeeName} · {config?.upiId}</p>
          {(config?.qrUrl || payQr) && <img src={config?.qrUrl || payQr} alt="UPI QR code for the registration fee" />}
          {config?.qrUrl && <p className="small"><b>Enter {rupees(config.fee)} as the amount.</b></p>}
        </section>
      </div>

      {msg && <p className="field-error" role="alert">{msg}</p>}
      {done && <p className="admin-msg" role="status">{done}</p>}

      <div className="spot-board">
        <section className="desk-panel">
          <header>
            <h2>Waiting for payment check <span className="desk-count">{data.waiting.length}</span></h2>
            <p className="muted small">
              Those who say they have paid are at the top. Check the payment reached the account (payment app, bank SMS or soundbox), compare the UTR, then confirm.
              A success screen on the participant&apos;s phone can be faked.
            </p>
          </header>
          {data.waiting.length ? (
            <ul className="desk-list spot-wait">
              {[...data.waiting].sort((a, b) => Boolean(b.utr) - Boolean(a.utr)).map((r) => <Waiting key={r._id} r={r} act={act} />)}
            </ul>
          ) : (
            <p className="muted">Nobody is waiting. People appear here as soon as they send the form.</p>
          )}
        </section>

        <section className="desk-panel">
          <header>
            <h2>Registered &amp; arrived <span className="desk-count">{data.doneCount}</span></h2>
            <p className="muted small">Also in the arrived list on Desk and Attendance.</p>
          </header>
          {data.done.length ? (
            <ul className="desk-list">
              {data.done.map((r) => (
                <li key={r._id}>
                  <div className="desk-person">
                    <b>{r.fullName}</b>
                    <span className="muted small">{r.regNo} · {r.mobile} · {r.arrivedAt ? `arrived ${at(r.arrivedAt)}` : "not marked arrived"}</span>
                    <span className="muted small">
                      {rupees(r.amount)} · UTR {r.utr} {r.received !== undefined && <span className="desk-tag in">in bank statement</span>}
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">Nobody yet.</p>
          )}
        </section>
      </div>
    </div>
  );
}

function Waiting({ r, act }) {
  const [typed, setTyped] = useState(null); // null until the desk edits it, so the participant's own entry shows up
  const [busy, setBusy] = useState(false);
  const utr = typed ?? r.utr;
  const valid = !validateUtr(cleanUtr(utr));

  async function go(what, body) {
    setBusy(true);
    await act(r, what, body);
    setBusy(false);
  }

  return (
    <li>
      <div className="desk-person">
        <b>{r.fullName}</b>
        <span className="muted small">
          {r.regNo} · {r.mobile} · {at(r.createdAt)}{" "}
          <span className={`desk-tag ${r.utr ? "paid" : ""}`}>{r.utr ? "says paid" : "not paid yet"}</span>
        </span>
        <span className="muted small">{r.designation} · {r.department} · {r.district}</span>
        {r.received !== undefined && <span className="field-error">The bank statement shows {rupees(r.received)}, not {rupees(r.amount)}.</span>}
      </div>
      <div className="spot-act">
        <input aria-label={`UTR for ${r.fullName}`} placeholder="12-digit UTR" inputMode="numeric" maxLength={16} value={utr}
          onChange={(e) => setTyped(e.target.value.replace(/[^\d ]/g, ""))} />
        <button type="button" className="btn small green" disabled={busy || !valid} onClick={() => go("confirm", { utr })}>
          {busy ? "Saving…" : `${rupees(r.amount)} received · arrived`}
        </button>
        <button type="button" className="link danger" disabled={busy}
          onClick={() => window.confirm(`Remove ${r.fullName}? Only do this if they have not paid.`) && go("remove")}>
          Remove
        </button>
      </div>
    </li>
  );
}
