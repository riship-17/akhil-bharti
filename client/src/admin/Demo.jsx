import { useCallback, useEffect, useState } from "react";
import { EVENT } from "../../../shared/constants.js";

// A rehearsal of the gate scanning, for showing the organisers how the day will work.
// Everything here runs on made-up participants in their own collection (server/src/lib/demo.js):
// scanning them changes nothing in the real registrations or the real attendance count.
const REFRESH_MS = 3000;

const clock = (d) =>
  new Date(d).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", second: "2-digit", timeZone: "Asia/Kolkata" });

export default function Demo({ call }) {
  const [state, setState] = useState(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    try {
      setState(await call("/admin/demo"));
      setError("");
    } catch (err) {
      setError(err.message);
    }
  }, [call]);

  useEffect(() => { load(); }, [load]);

  // Fast refresh, so the room sees the count jump the moment somebody scans a pass.
  useEffect(() => {
    if (!state?.ready) return;
    const t = setInterval(load, REFRESH_MS);
    return () => clearInterval(t);
  }, [state?.ready, load]);

  async function act(kind, path, opts) {
    setBusy(kind);
    setError("");
    try {
      setState(await call(path, opts));
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  }

  const origin = window.location.origin;

  if (!state) return <div className="admin-main"><p className="empty">{error || "Loading…"}</p></div>;

  return (
    <div className="admin-main">
      <div className="demo-flag">
        <b>Demo mode</b>
        <span>
          Everything on this page is made up. These participants are numbered <code>DEMO-0001</code> and up and live
          apart from the real registrations — scanning them never changes a real registration or the real attendance count.
        </span>
      </div>

      {error && <div className="banner">{error}</div>}

      {!state.ready ? (
        <section className="panel-card demo-start">
          <h2>Run a demo of the gate scanning</h2>
          <p className="muted">
            This sets up eight sample participants with working Bhojan Passes and one practice scanner login,
            so you can show the organisers exactly how {EVENT.dateEn} will work at the entrance.
          </p>
          <button type="button" className="btn" disabled={busy === "reset"} onClick={() => act("reset", "/admin/demo/reset", { method: "POST" })}>
            {busy === "reset" ? "Setting up…" : "Set up the demo"}
          </button>
        </section>
      ) : (
        <>
          <Script code={state.code} origin={origin} />

          <div className="stats four">
            <div className="stat"><b>{state.summary.verified}</b><span>Confirmed participants</span></div>
            <div className="stat accent"><b>{state.summary.arrived}</b><span>Scanned in</span></div>
            <div className="stat"><b>{state.summary.notArrived}</b><span>Still to arrive</span></div>
            <div className="stat">
              <b>{state.summary.verified ? Math.round((state.summary.arrived / state.summary.verified) * 100) : 0}%</b>
              <span>Turnout</span>
            </div>
          </div>

          <div className="demo-actions">
            <button type="button" className="btn ghost small" disabled={busy === "reset"} onClick={() => act("reset", "/admin/demo/reset", { method: "POST" })}>
              {busy === "reset" ? "Resetting…" : "Reset — put everyone back to “not arrived”"}
            </button>
            <button type="button" className="btn ghost danger small" disabled={busy === "clear"} onClick={() => act("clear", "/admin/demo", { method: "DELETE" })}>
              {busy === "clear" ? "Clearing…" : "Finish and clear the demo"}
            </button>
            <span className="muted small">This board refreshes every {REFRESH_MS / 1000} seconds.</span>
          </div>

          <h2 className="demo-heading">Sample passes — scan these</h2>
          <p className="muted small demo-sub">
            Put this page on a screen and let people scan the codes with their phones, or open one pass on another
            phone and scan it from there. Scan the same pass twice to see it caught as already used.
          </p>
          <ul className="demo-passes">
            {state.participants.map((p) => <PassCard key={p.regNo} p={p} origin={origin} />)}
          </ul>
        </>
      )}
    </div>
  );
}

// What to say and do, in order, so the demo can be run without notes.
function Script({ code, origin }) {
  return (
    <section className="panel-card demo-script">
      <h2>How to run the demo</h2>
      <ol>
        <li>
          Ask everyone taking part to open <code>{origin}/scan</code> on their phone.
          {" "}Any number of people can do this at once, just like the twenty workers on the day.
        </li>
        <li>
          Tell them the code <b className="demo-code">{code}</b> and let them sign in and allow the camera.
        </li>
        <li>Have them scan the passes below. The screen turns green and the count here goes up.</li>
        <li>Ask someone to scan a pass that has already been scanned — it turns amber and names who scanned it first.</li>
        <li>Finish with <b>{"DEMO-0008"}</b>, whose payment is not confirmed: that one turns red and is turned away.</li>
      </ol>
      <p className="muted small">
        On the real day this is the same app, with each worker signing in with their own code from the
        <b> Attendance</b> page, and the counts coming from the real registrations.
      </p>
    </section>
  );
}

function PassCard({ p, origin }) {
  const arrived = Boolean(p.checkIn);
  const pending = p.status !== "verified";
  return (
    <li className={`demo-pass${arrived ? " in" : ""}${pending ? " pending" : ""}`}>
      <div className="demo-pass-head">
        <div>
          <b>{p.fullName}</b>
          <span className="sub-line">{p.regNo} · {p.district}</span>
        </div>
        {pending ? <span className="chip">not confirmed</span>
          : arrived ? <span className="chip verified">came</span>
          : <span className="chip waiting">waiting</span>}
      </div>
      <a href={`${origin}/pass/${p.token}`} target="_blank" rel="noopener" title="Open this pass in a new tab">
        <img src={`/api/pass/${p.token}/qr.png`} alt={`QR code for ${p.regNo}`} width="200" height="200" />
      </a>
      <p className="small">
        {arrived
          ? <>Scanned at <b>{clock(p.checkIn.at)}</b><span className="sub-line">by {p.checkIn.byName}{p.checkIn.mode === "manual" ? ", by hand" : ""}</span></>
          : pending ? <span className="muted">Scanning this one is refused at the gate.</span>
          : <span className="muted">Not scanned yet.</span>}
      </p>
    </li>
  );
}
