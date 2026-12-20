import { useCallback, useEffect, useRef, useState } from "react";
import { EVENT } from "../../../shared/constants.js";
import { api, store } from "../api.js";
import { feedback, useQrScanner } from "../scanner.js";
import {
  dequeue, enqueue, findInRoster, hashToken, markArrived, passTokenOf, queued, queueDepth, rosterInfo, saveRoster,
  searchRoster, syncQueue, unqueueFor,
} from "../scanQueue.js";
import { Icon } from "../components/ui.jsx";

// The gate scanning app, used by the workers at the entrance on the day of the conference.
// A worker signs in with the code the organiser desk gives them, then scans Bhojan Pass QR codes:
// the first scan of a pass records that the participant came, and the organiser panel counts them.
const TOKEN_KEY = "abrsm26-scan";

export default function Scan() {
  const [session, setSession] = useState(() => store.get(TOKEN_KEY)); // { token, name }

  const signOut = useCallback(() => {
    store.remove(TOKEN_KEY);
    setSession(null);
  }, []);

  if (!session) {
    return <SignIn onSignIn={(s) => { store.set(TOKEN_KEY, s); setSession(s); }} />;
  }
  return <Gate session={session} signOut={signOut} />;
}

// ---- Working offline ----
//
// A scan is answered from the copy of the roster on the phone, then queued and sent (scanQueue.js).
// That is what keeps the queue at the gate moving when the venue wifi is saturated: the worker sees the
// participant's name instead of waiting on a round trip that may take seconds or time out.
//
// The phone's copy cannot know what the other gates have scanned since it was taken, so the server is
// given a moment to answer first (ANSWER_MS). Without that, a pass let in at one gate was shown ALLOW
// again at the next. Only when the server does not answer in time does the phone decide on its own.
const ANSWER_MS = 2500;
const ANSWER_MS_WHEN_SLOW = 700; // the last answer did not come in time: do not hold up every person

// Resolves to the promise's value, or to null if it fails or takes longer than `ms`.
const within = (promise, ms) =>
  Promise.race([promise.catch(() => null), new Promise((resolve) => setTimeout(() => resolve(null), ms))]);

// A scan whose first answer got lost is sent again, and the server then calls it "already": by this
// gate, at the very moment this phone recorded it. That is the same scan, not a second one.
const sameScan = (r, row, name) =>
  r.result === "already" && r.participant?.checkIn?.byName === name &&
  new Date(r.participant.checkIn.at).getTime() === new Date(row.at).getTime();

// A roster row in the same shape as the server's `brief`, so the result card needs no special case.
const fromRoster = (row) => ({
  regNo: row.regNo,
  fullName: row.fullName,
  designation: row.designation,
  district: row.district,
  institution: row.institution,
  status: "verified",
  checkIn: row.arrivedAt ? { at: row.arrivedAt, byName: row.arrivedBy, mode: "qr" } : null,
});

// What this phone can decide on its own. `null` means it cannot: the pass is not in its roster, which
// is not the same as the pass being invalid — the roster may simply predate that registration.
async function decideLocally({ raw, regNo }, byName) {
  let h = null;
  if (raw) {
    const token = passTokenOf(raw);
    if (!token) return { result: "unknown" };
    h = await hashToken(token);
  }
  const row = await findInRoster(h ? { h } : { regNo });
  if (!row) return null;
  if (raw && !row.issued) return { result: "no-pass", participant: fromRoster(row) };
  if (row.arrivedAt) return { result: "already", participant: fromRoster(row), h: row.h };
  // Recorded on the phone straight away, so scanning the same pass twice here is caught with no network.
  await markArrived(row.h, { at: new Date().toISOString(), byName });
  return { result: "ok", participant: { ...fromRoster(row), checkIn: null }, h: row.h };
}

// ---- Sign in with the worker's code ----

function SignIn({ onSignIn }) {
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const d = await api("/scan/login", { method: "POST", body: { code } });
      onSignIn({ token: d.token, name: d.scanner.name });
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  }

  return (
    <div className="tw flex min-h-dvh flex-col justify-center bg-[#1b1a1a] px-5 py-10 text-white">
      <form onSubmit={submit} className="mx-auto w-full max-w-sm">
        <div className="flex items-center gap-3">
          <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-primary">
            <Icon name="qr_code_scanner" className="text-[28px] text-white" />
          </div>
          <div>
            <h1 className="text-xl font-bold leading-tight">Gate scanning</h1>
            <p className="text-sm text-white/60">{EVENT.titleEn}</p>
          </div>
        </div>

        <label htmlFor="code" className="mt-9 block text-base font-semibold">Your scanning code</label>
        <p className="mt-1 text-sm text-white/60">The organiser desk gives each worker a six-character code.</p>
        <input
          id="code"
          value={code}
          onChange={(e) => setCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8))}
          autoFocus
          autoComplete="off"
          autoCapitalize="characters"
          inputMode="text"
          placeholder="ABC234"
          className="mt-4 h-16 w-full rounded-xl bg-white/10 px-4 text-center font-mono text-3xl tracking-[0.3em] text-white ring-1 ring-inset ring-white/25 focus:ring-2 focus:ring-primary-container"
        />
        {error && <p className="mt-3 rounded-lg bg-error/25 p-3 text-[15px] font-medium text-[#ffdad6]" role="alert">{error}</p>}
        <button
          disabled={busy || code.length < 4}
          className="mt-5 h-16 w-full rounded-xl bg-primary text-lg font-bold text-white disabled:opacity-40"
        >
          {busy ? "Signing in…" : "Start scanning"}
        </button>
        <p className="mt-6 text-center text-[13px] text-white/45">
          Keep this page open all day. It remembers your code.
        </p>
      </form>
    </div>
  );
}

// ---- Scanning ----

const RESULTS = {
  ok: { title: "ALLOW", tone: "bg-[#0a6b3c]", icon: "check_circle", hold: 2200 },
  already: { title: "ALREADY SCANNED", tone: "bg-[#8a5000]", icon: "history", hold: 5000 },
  "not-valid": { title: "NOT CONFIRMED", tone: "bg-[#8c0f0f]", icon: "cancel", hold: 6000 },
  "no-pass": { title: "PASS NOT ISSUED", tone: "bg-[#8c0f0f]", icon: "cancel", hold: 6000 },
  unknown: { title: "NOT RECOGNISED", tone: "bg-[#44403f]", icon: "help", hold: 5000 },
  error: { title: "TRY AGAIN", tone: "bg-[#44403f]", icon: "wifi_off", hold: 8000 },
};

function Gate({ session, signOut }) {
  const [counts, setCounts] = useState(null);
  const [result, setResult] = useState(null); // { result, participant, error }
  const [finder, setFinder] = useState(false);
  const busyRef = useRef(false);
  const timerRef = useRef(null);
  const syncingRef = useRef(false);
  const [depth, setDepth] = useState(0);        // scans waiting to be sent
  const [offline, setOffline] = useState(false);
  const [roster, setRoster] = useState(null);   // { at, count }
  const [checking, setChecking] = useState(false);
  const [late, setLate] = useState(null);       // a participant let in here who turned out to be scanned elsewhere
  const slowRef = useRef(false);

  const call = useCallback(
    async (path, opts = {}) => {
      try {
        return await api(path, { ...opts, token: session.token });
      } catch (err) {
        if (err.status === 401 || err.status === 403) signOut();
        throw err;
      }
    },
    [session.token, signOut]
  );

  const clear = useCallback(() => {
    clearTimeout(timerRef.current);
    setResult(null);
  }, []);

  // Shows the outcome, then goes back to the camera by itself so a worker never has to tap between people.
  const show = useCallback((r) => {
    feedback(r.result === "ok");
    setResult(r);
    clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setResult(null), (RESULTS[r.result] || RESULTS.error).hold);
  }, []);

  // Sends whatever is waiting. Safe to call at any time: it does nothing when the queue is empty, and a
  // failure leaves the queue untouched for the next attempt.
  const sync = useCallback(async () => {
    if (syncingRef.current) return;
    syncingRef.current = true;
    try {
      const out = await syncQueue((scans) => call("/scan/sync", { method: "POST", body: { scans } }));
      if (out.counts) setCounts(out.counts);
      setDepth(await queueDepth());
      setOffline(false);
      for (const r of out.results) {
        const row = out.rows.find((x) => x.id === r.id);
        if (r.result === "already" && row && !sameScan(r, row, session.name)) setLate(r.participant);
      }
    } catch {
      setOffline(true);
    } finally {
      syncingRef.current = false;
    }
  }, [call, session.name]);

  // Sends one scan that is already safe in the queue, and returns what the server made of it.
  const sendNow = useCallback(async (row) => {
    const { id, raw, regNo, at } = row;
    const d = await call("/scan/sync", { method: "POST", body: { scans: [{ id, raw, regNo, at }] } });
    const r = d.results?.find((x) => x.id === id);
    if (!r) return null;
    await dequeue([id]);
    if (d.counts) setCounts(d.counts);
    setDepth(await queueDepth());
    setOffline(false);
    if (r.result !== "already") return r;
    if (sameScan(r, row, session.name)) return { ...r, result: "ok" };
    await markArrived(row.h, r.participant.checkIn);
    return r;
  }, [call, session.name]);

  const submit = useCallback(
    async (body) => {
      if (busyRef.current) return;
      busyRef.current = true;
      try {
        const local = await decideLocally(body, session.name);
        const wait = slowRef.current ? ANSWER_MS_WHEN_SLOW : ANSWER_MS;
        if (local?.result === "ok") {
          // Queued before it is sent, so nothing is lost if the network drops half way.
          const row = await enqueue({ ...body, h: local.h });
          setChecking(true);
          let shown = false;
          const sent = sendNow(row).then((r) => {
            if (shown && r?.result === "already") setLate(r.participant); // too late to stop them: say so
            return r;
          });
          const verdict = await within(sent, wait);
          shown = true;
          slowRef.current = !verdict;
          show(verdict || local);
          const left = await queueDepth();
          setDepth(left);
          if (verdict && left) sync();
        } else if (local?.result === "already" && !(await queued()).some((q) => q.h === local.h)) {
          // The desk may have undone that arrival since this phone's copy was taken, so ask. (Not while
          // this phone's own scan of it is still waiting to be sent: the server has not heard of that one.)
          setChecking(true);
          const d = await within(call("/scan/check-in", { method: "POST", body }), wait);
          slowRef.current = !d;
          if (d?.counts) setCounts(d.counts);
          show(d || local);
        } else if (local) {
          show(local);
        } else {
          // Not in this phone's roster: only the server can say, so this one does wait.
          const d = await call("/scan/check-in", { method: "POST", body });
          if (d.counts) setCounts(d.counts);
          setOffline(false);
          show(d);
        }
      } catch (err) {
        setOffline(true);
        show({ result: "error", error: `${err.message} This pass is not in the list on this phone, so the desk has to check it.` });
      } finally {
        busyRef.current = false;
        setChecking(false);
      }
    },
    [call, sendNow, show, sync, session.name]
  );

  const onResult = useCallback((raw) => submit({ raw }), [submit]);
  const { videoRef, state, error, forget } = useQrScanner({ onResult, paused: Boolean(result) || finder });

  useEffect(() => {
    call("/scan/me").then((d) => { setCounts(d.counts); setOffline(false); }).catch(() => setOffline(true));
  }, [call]);

  // Takes a copy of the confirmed participants so scans can be answered without the network. Refreshed
  // on every sign-in, and again if it is more than a few hours old, so late registrations are included.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const have = await rosterInfo();
      if (!cancelled) setRoster(have);
      // Always fetched when the app opens, never only when the stored copy looks old. The copy on the
      // phone can be from a different list altogether -- a rehearsal, another server, last year -- and
      // an hours-based check cannot tell. It is a few hundred kilobytes once per sign-in, and if the
      // request fails the copy already on the phone carries on being used.
      try {
        const d = await call("/scan/roster");
        await saveRoster(d.items, d.at);
        if (!cancelled) setRoster(await rosterInfo());
      } catch {
        // No network: whatever copy is already on the phone carries on being used.
      }
    })();
    return () => { cancelled = true; };
  }, [call]);

  // Keeps the running totals fresh, and pushes anything still waiting, while the page sits at the gate.
  useEffect(() => {
    const t = setInterval(() => {
      call("/scan/me").then((d) => { setCounts(d.counts); setOffline(false); }).catch(() => setOffline(true));
      sync();
    }, 60000);
    return () => clearInterval(t);
  }, [call, sync]);

  // The moment the phone sees a network again, send what is waiting rather than waiting for the timer.
  useEffect(() => {
    const onOnline = () => sync();
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", () => setOffline(true));
    queueDepth().then(setDepth).catch(() => {});
    return () => window.removeEventListener("online", onOnline);
  }, [sync]);

  useEffect(() => () => clearTimeout(timerRef.current), []);

  async function undo(regNo) {
    try {
      const d = await call("/scan/undo", { method: "POST", body: { regNo } });
      if (d.counts) setCounts(d.counts);
      forget();
      clear();
    } catch (err) {
      // The server could not be reached: if the scan is still sitting in the queue it never counted,
      // so taking it out of the queue is the whole undo.
      if (await unqueueFor({ regNo })) {
        setDepth(await queueDepth());
        forget();
        clear();
        return;
      }
      show({ result: "error", error: err.message });
    }
  }

  return (
    <div className="tw flex min-h-dvh flex-col bg-[#1b1a1a] text-white">
      {counts?.demo && (
        <p className="bg-[#8a5000] py-1 text-center text-[12px] font-bold tracking-wide text-white">
          DEMO — PRACTICE PASSES ONLY
        </p>
      )}
      <header className="flex items-center justify-between gap-3 px-4 py-3">
        <div className="min-w-0">
          <p className="truncate text-[15px] font-bold">{session.name}</p>
          <p className="text-xs text-white/50">
            {counts?.demo ? "Demo — nothing is recorded for real" : `Gate scanning · ${EVENT.titleEn}`}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-3">
          <QueueState depth={depth} offline={offline} roster={roster} onSync={sync} />
          <Tally counts={counts} />
          <button type="button" onClick={signOut} className="rounded-lg px-2 py-1 text-[13px] font-semibold text-white/60 underline">
            Sign out
          </button>
        </div>
      </header>

      <div className="relative flex-1 overflow-hidden bg-black">
        <video ref={videoRef} playsInline muted autoPlay className="h-full w-full object-cover" />
        {state === "live" && !result && !finder && !checking && <Reticle />}
        {checking && !result && <Notice icon="hourglass_top" title="Checking…" />}
        {state === "starting" && <Notice icon="photo_camera" title="Starting the camera…" />}
        {(state === "denied" || state === "unavailable") && <Notice icon="videocam_off" title="Camera not available" body={error} />}
        {result && <Result data={result} onDone={clear} onUndo={undo} />}
        {late && (
          <button type="button" onClick={() => setLate(null)} className="absolute inset-x-3 top-3 rounded-xl bg-[#8a5000] px-4 py-3 text-left text-[14px] font-semibold text-white shadow-lg ring-1 ring-white/40" role="alert">
            Scanned twice: {late.fullName} ({late.regNo}) was already in
            {late.checkIn?.byName ? ` by ${late.checkIn.byName}` : ""}. Tap to close.
          </button>
        )}
      </div>

      <div className="px-4 py-3">
        <button
          type="button"
          onClick={() => setFinder(true)}
          className="flex h-14 w-full items-center justify-center gap-2 rounded-xl bg-white/10 text-base font-bold text-white ring-1 ring-inset ring-white/20"
        >
          <Icon name="person_search" className="text-[22px]" />
          Find by name or reg. no.
        </button>
        <p className="mt-2 text-center text-[13px] text-white/45">Use this when a pass can't be scanned.</p>
      </div>

      {finder && <Finder call={call} onClose={() => setFinder(false)} onPick={(regNo) => { setFinder(false); submit({ regNo }); }} />}
    </div>
  );
}

// What is still only on this phone: scans not yet sent, and whether the network is answering. A worker
// can see the queue drain, and knows to keep the app open until it reaches zero before signing out.
function QueueState({ depth, offline, roster, onSync }) {
  if (!depth && !offline) return null;
  const title = depth
    ? `${depth} scan${depth === 1 ? "" : "s"} still to send${roster?.count ? ` · ${roster.count} passes held on this phone` : ""}`
    : "No connection — scans are being saved on this phone";
  return (
    <button
      type="button"
      onClick={onSync}
      title={title}
      className={`flex items-center gap-1 rounded-lg px-2 py-1 text-[13px] font-semibold ${depth ? "bg-[#8a5000] text-white" : "text-white/60"}`}
    >
      <Icon name={offline ? "wifi_off" : "sync"} className="text-[16px]" />
      {depth > 0 && <span>{depth}</span>}
    </button>
  );
}

function Tally({ counts }) {
  if (!counts) return null;
  return (
    <div className="text-right leading-tight">
      <p className="text-lg font-bold">{counts.arrived}<span className="text-sm font-medium text-white/50">/{counts.verified}</span></p>
      <p className="text-xs text-white/50">you: {counts.mine}</p>
    </div>
  );
}

function Reticle() {
  return (
    <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-5">
      <div className="relative h-60 w-60 max-w-[70vw]">
        {[
          "left-0 top-0 border-l-4 border-t-4 rounded-tl-xl",
          "right-0 top-0 border-r-4 border-t-4 rounded-tr-xl",
          "left-0 bottom-0 border-l-4 border-b-4 rounded-bl-xl",
          "right-0 bottom-0 border-r-4 border-b-4 rounded-br-xl",
        ].map((c) => <span key={c} className={`absolute h-10 w-10 border-white/90 ${c}`} />)}
      </div>
      <p className="rounded-full bg-black/55 px-4 py-1.5 text-sm font-semibold">Point at the Bhojan Pass QR code</p>
    </div>
  );
}

function Notice({ icon, title, body }) {
  return (
    <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-[#1b1a1a] px-8 text-center">
      <Icon name={icon} className="text-[44px] text-white/70" />
      <p className="text-lg font-bold">{title}</p>
      {body && <p className="text-[15px] leading-snug text-white/60">{body}</p>}
    </div>
  );
}

// The full-screen outcome, readable at arm's length in daylight.
function Result({ data, onDone, onUndo }) {
  const meta = RESULTS[data.result] || RESULTS.error;
  const p = data.participant;
  const at = p?.checkIn?.at;

  return (
    <button type="button" onClick={onDone} className={`absolute inset-0 flex w-full flex-col items-center justify-center gap-3 px-6 text-center ${meta.tone}`}>
      <Icon name={meta.icon} fill className="text-[72px] text-white" />
      <p className="text-3xl font-extrabold tracking-wide">{meta.title}</p>

      {p && (
        <div className="mt-1">
          <p className="text-xl font-bold leading-tight">{p.fullName}</p>
          <p className="font-mono text-base text-white/80">{p.regNo}</p>
          <p className="mt-0.5 text-[15px] text-white/75">{[p.designation, p.district].filter(Boolean).join(" · ")}</p>
        </div>
      )}

      {data.result === "already" && at && (
        <p className="mt-1 rounded-lg bg-black/25 px-4 py-2 text-[15px] font-semibold">
          Scanned at {new Date(at).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" })}
          {p.checkIn.byName ? ` by ${p.checkIn.byName}` : ""}
        </p>
      )}
      {data.result === "not-valid" && <p className="text-[15px] text-white/85">This registration is not confirmed. Send them to the organiser desk.</p>}
      {data.result === "no-pass" && <p className="text-[15px] text-white/85">No Bhojan Pass has been issued yet. Send them to the organiser desk.</p>}
      {data.result === "unknown" && <p className="text-[15px] text-white/85">This QR code is not a Bhojan Pass for this conference.</p>}
      {data.result === "error" && <p className="text-[15px] text-white/85">{data.error} Nothing was recorded — scan the pass again.</p>}

      {data.result === "ok" && (
        <span
          role="button"
          tabIndex={0}
          onClick={(e) => { e.stopPropagation(); onUndo(p.regNo); }}
          onKeyDown={(e) => { if (e.key === "Enter") { e.stopPropagation(); onUndo(p.regNo); } }}
          className="mt-3 rounded-lg bg-black/25 px-4 py-2 text-[15px] font-semibold underline"
        >
          Undo — wrong person
        </span>
      )}
      <p className="absolute bottom-6 text-[13px] text-white/60">Tap anywhere for the next person</p>
    </button>
  );
}

// ---- Finding a participant by hand, when the QR code can't be read ----

function Finder({ call, onClose, onPick }) {
  const [q, setQ] = useState("");
  const [items, setItems] = useState([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const term = q.trim();
    if (term.length < 3) { setItems([]); return; }
    setBusy(true);
    const t = setTimeout(() => {
      call(`/scan/lookup?q=${encodeURIComponent(term)}`)
        .then((d) => setItems(d.items))
        .catch(() => setItems([]))
        .finally(() => setBusy(false));
    }, 300);
    return () => clearTimeout(t);
  }, [q, call]);

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-[#1b1a1a]">
      <div className="flex items-center gap-2 border-b border-white/10 px-3 py-3">
        <button type="button" onClick={onClose} className="flex h-12 w-12 items-center justify-center rounded-xl text-white/70">
          <Icon name="arrow_back" className="text-[26px]" />
        </button>
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          autoFocus
          placeholder="Name, reg. no. or mobile"
          className="h-12 flex-1 rounded-xl bg-white/10 px-4 text-base text-white ring-1 ring-inset ring-white/20 focus:ring-2 focus:ring-primary-container"
        />
      </div>

      <div className="flex-1 overflow-y-auto px-3 py-3">
        {q.trim().length < 3 ? (
          <p className="px-2 py-6 text-center text-[15px] text-white/50">Type at least three letters of the name, or the registration number.</p>
        ) : busy && items.length === 0 ? (
          <p className="px-2 py-6 text-center text-[15px] text-white/50">Searching…</p>
        ) : items.length === 0 ? (
          <p className="px-2 py-6 text-center text-[15px] text-white/50">No confirmed participant matches that. Send them to the organiser desk.</p>
        ) : (
          <ul className="space-y-2">
            {items.map((p) => (
              <li key={p._id}>
                <button
                  type="button"
                  onClick={() => onPick(p.regNo)}
                  className="flex w-full items-center justify-between gap-3 rounded-xl bg-white/[0.07] px-4 py-3 text-left ring-1 ring-inset ring-white/10"
                >
                  <span className="min-w-0">
                    <span className="block truncate font-bold">{p.fullName}</span>
                    <span className="block truncate text-[13px] text-white/55">
                      <span className="font-mono">{p.regNo}</span> · {p.district}
                    </span>
                  </span>
                  {p.checkIn ? (
                    <span className="shrink-0 rounded-full bg-[#8a5000] px-2.5 py-1 text-xs font-bold">SCANNED</span>
                  ) : (
                    <span className="shrink-0 rounded-full bg-[#0a6b3c] px-2.5 py-1 text-xs font-bold">CHECK IN</span>
                  )}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
