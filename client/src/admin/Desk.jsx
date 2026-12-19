import { useCallback, useEffect, useState } from "react";

// The registration desk's working board on the day: the three lists side by side.
//
//   1. All registrations  — every confirmed participant, the list the desk works from. Nothing here is
//      changed by the desk; it is the record of who paid and is entitled to come.
//   2. Yet to arrive      — everyone who has not been scanned in. Shrinks as the day goes on.
//   3. Arrived, kit given — the proof list: who actually turned up and collected their kit.
//
// A phone scanning a pass at the counter moves someone from 2 to 3. This board does the same thing by
// hand, in both directions, for when the scan goes wrong: a pass that will not read, a worker who
// scanned the person behind, somebody who left before collecting their kit.
//
// It reuses the endpoints the gate already runs on (POST and DELETE /admin/registrations/:id/check-in),
// so a move made here and a move made by a scanner are the same operation and cannot disagree.

const at = (d) => (d ? new Date(d).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" }) : "");

export default function Desk({ call, token }) {
  const [summary, setSummary] = useState(null);
  const [msg, setMsg] = useState("");
  const [tick, setTick] = useState(0);

  // Bumping this reloads every panel, so a move shows up in all three at once.
  const refresh = useCallback(() => setTick((n) => n + 1), []);

  const move = useCallback(
    async (id, arrived) => {
      setMsg("");
      try {
        await call(`/admin/registrations/${id}/check-in`, { method: arrived ? "POST" : "DELETE" });
        refresh();
      } catch (err) {
        setMsg(err.message);
      }
    },
    [call, refresh]
  );

  useEffect(() => {
    call("/admin/attendance?view=arrived")
      .then((d) => setSummary(d.summary))
      .catch((e) => setMsg(e.message));
  }, [call, tick]);

  // The desk leaves this open all day while scanners work, so it has to follow them without a reload.
  useEffect(() => {
    const t = setInterval(refresh, 20000);
    return () => clearInterval(t);
  }, [refresh]);

  return (
    <div className="admin-main">
      <div className="admin-head">
        <h1>Registration desk</h1>
        <button type="button" className="link" onClick={refresh}>Refresh</button>
      </div>

      {msg && <p className="field-error">{msg}</p>}
      {summary && (
        <p className="muted small">
          <b>{summary.verified}</b> confirmed · <b>{summary.notArrived}</b> yet to arrive ·{" "}
          <b>{summary.arrived}</b> arrived and collected their kit. Updates by itself every 20 seconds
          while the scanners work.
        </p>
      )}

      <SetupPhone call={call} token={token} />

      <Phones call={call} tick={tick} refresh={refresh} />

      <div className="desk-board">
        <Panel
          call={call} tick={tick} view="all"
          title="All registrations"
          note="Everyone confirmed. The desk does not change this list."
          empty="No confirmed registrations."
        />
        <Panel
          call={call} tick={tick} view="not-arrived"
          title="Yet to arrive"
          note="Not scanned in yet."
          empty="Everybody confirmed has arrived."
          action={{ label: "Mark arrived →", onClick: (r) => move(r._id, true) }}
        />
        <Panel
          call={call} tick={tick} view="arrived"
          title="Arrived · kit given"
          note="The proof list: who came and collected their kit."
          empty="Nobody has been scanned in yet."
          action={{ label: "← Move back", onClick: (r) => move(r._id, false), subtle: true }}
          showTime
        />
      </div>

      <Reference call={call} />

      <Network call={call} />

      {summary && <ResetArrivals call={call} arrived={summary.arrived} refresh={refresh} />}
    </div>
  );
}

// Which phones are actually working. A scanner's app asks the server how it is doing every minute, so a
// phone heard from in the last two minutes is on the wifi and scanning; one that has gone quiet has lost
// the network, been locked, or the worker has wandered off with it. Worth knowing before a queue builds
// at a table nobody is covering.
// Undoing a rehearsal. Individual mistakes are fixed with "Move back" on a person; this is for the other
// case, where the desk has tested the gate on the real list and tomorrow has to start from nobody having
// arrived. RESET has to be typed, because on the day itself this would erase the attendance.
function ResetArrivals({ call, arrived, refresh }) {
  const [open, setOpen] = useState(false);
  const [word, setWord] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);

  async function go() {
    setBusy(true);
    setMsg("");
    try {
      const d = await call("/admin/attendance/reset", { method: "POST", body: { confirm: word } });
      setMsg(`Cleared ${d.cleared} arrival${d.cleared === 1 ? "" : "s"}. Everyone is back in "yet to arrive".`);
      setWord("");
      setOpen(false);
      refresh();
    } catch (err) {
      setMsg(err.message);
    }
    setBusy(false);
  }

  return (
    <section className="panel reset-panel">
      <h2>Undo a test run</h2>
      <p className="muted small">
        Puts everyone back to &ldquo;yet to arrive&rdquo; by clearing every scan. Registrations, payments and
        confirmations are untouched &mdash; only the arrivals are cleared. Use it after testing on the real
        list, so the day starts from zero.
      </p>
      {msg && <p className={msg.startsWith("Cleared") ? "muted small" : "field-error"}>{msg}</p>}
      {open ? (
        <div className="broadcast-confirm">
          <p>
            This clears <b>{arrived}</b> arrival{arrived === 1 ? "" : "s"}. Type <b>RESET</b> to confirm.
          </p>
          <input value={word} onChange={(e) => setWord(e.target.value)} placeholder="RESET" aria-label="Type RESET to confirm" />
          <button type="button" className="btn" disabled={busy || word.trim().toUpperCase() !== "RESET"} onClick={go}>
            {busy ? "Clearing…" : "Clear all arrivals"}
          </button>
          <button type="button" className="link" onClick={() => { setOpen(false); setWord(""); }}>Cancel</button>
        </div>
      ) : (
        <button type="button" className="link danger" onClick={() => setOpen(true)} disabled={!arrived}>
          {arrived ? `Clear all ${arrived} arrivals…` : "Nothing to clear"}
        </button>
      )}
    </section>
  );
}

// Getting a worker's phone scanning. Twenty people typing an IP address correctly is twenty chances to
// get it wrong, so the address is on the screen as a QR code: point the phone's camera at the laptop
// and it opens. The certificate warning that follows is expected and has to be accepted once.
function SetupPhone({ call, token }) {
  const [net, setNet] = useState(null);
  const [stamp] = useState(Date.now());

  useEffect(() => {
    call("/admin/network").then(setNet).catch(() => setNet(null));
  }, [call]);

  const url = net?.urls?.[0]?.scan || `${window.location.origin}/scan`;
  const onLocalhost = /localhost|127\.0\.0\.1/.test(url);
  // A phone is only given its camera on a secure address, so an http:// one that is not localhost will
  // load the page and then refuse to scan — worth saying before twenty phones are set up on it.
  const insecure = url.startsWith("http://") && !onLocalhost;

  return (
    <section className="panel setup-panel">
      <h2>Set up a scanning phone</h2>
      <div className="setup-grid">
        <div>
          <ol className="setup-steps">
            <li><b>Point the phone&apos;s camera at the code</b> and open the link it offers.</li>
            <li>
              <b>Accept the security warning.</b> It appears because this laptop uses its own certificate,
              not one bought from the internet. On Android tap <i>Advanced</i> then <i>Proceed</i>; on an
              iPhone tap <i>Show Details</i> then <i>visit this website</i>. It is asked once per phone.
            </li>
            <li><b>Enter the worker&apos;s scanning code</b> from the list below. Each worker uses their own.</li>
            <li>Check the camera opens, then scan one real pass before the gate opens.</li>
          </ol>
          <p className="muted small">
            If the camera will not open, the phone is on <code>http</code> rather than <code>https</code> —
            browsers only give the camera to a secure address. Use exactly the address below.
          </p>
          <p className="setup-url"><b>{url}</b></p>
          {insecure && (
            <p className="field-error">
              This address is <code>http</code>, so phones will load the page but refuse the camera. The
              scanner has to be served over <code>https</code> — start the laptop&apos;s second instance with
              a certificate and set SCAN_ORIGIN to it.
            </p>
          )}
          {onLocalhost && (
            <p className="field-error">
              This is a localhost address, which only works on this laptop. Phones need the laptop&apos;s
              network address — check the Network panel below.
            </p>
          )}
        </div>
        <div className="net-qr">
          <img src={`/api/admin/network/qr.png?t=${encodeURIComponent(token)}&v=${stamp}`} alt="QR code that opens the scanner" width="220" height="220"
            onError={(e) => { e.currentTarget.replaceWith(Object.assign(document.createElement("p"), { className: "field-error", textContent: "The QR code could not be loaded — use the address below." })); }} />
          <p className="muted small">Scan to open the scanner</p>
        </div>
      </div>
    </section>
  );
}

// Everything the desk might need to look up on the day, in one place, so nobody has to remember which
// page does what or go hunting for a link while somebody waits.
function Reference({ call }) {
  const [net, setNet] = useState(null);
  useEffect(() => { call("/admin/network").then(setNet).catch(() => setNet(null)); }, [call]);
  const base = net?.urls?.[0] ? `${net.urls[0].scan.replace(/\/scan$/, "")}` : window.location.origin;

  const links = [
    ["Scanner", `${base}/scan`, "What the workers' phones open. Needs a scanning code; each worker has their own."],
    ["Participant's own QR code", `${base}/my-qr`, "For anyone who arrives without their code. They enter the mobile number they registered with and it appears on their screen. Send people here rather than looking them up yourself."],
    ["This desk board", `${window.location.origin}/admin/desk`, "The three lists, the phones, and the reset. Keep it open all day."],
    ["Registrations", `${window.location.origin}/admin`, "The full record: payments, status, notes. Use it to confirm somebody who registered on the day."],
    ["Attendance", `${window.location.origin}/admin/attendance`, "Arrivals by hour, by district and by worker, with a CSV export for afterwards."],
  ];

  const results = [
    ["Green, with a name", "Checked in. Hand over the kit."],
    ["ALREADY SCANNED", "That pass has been used. Either they have already collected, or somebody is using their code. Check the name and time shown."],
    ["NOT CONFIRMED", "The registration exists but the payment was never confirmed. Send them to the organiser desk."],
    ["PASS NOT ISSUED", "Confirmed, but no pass was ever issued. The organiser desk can issue one from Registrations."],
    ["NOT RECOGNISED", "Not a conference QR code at all, or a pass from a different event. Look them up by name instead."],
  ];

  return (
    <section className="panel">
      <h2>Links and what they do</h2>
      <ul className="ref-list">
        {links.map(([name, href, what]) => (
          <li key={name}>
            <a href={href} target="_blank" rel="noopener"><b>{name}</b></a>
            <span className="ref-url">{href}</span>
            <span className="muted small">{what}</span>
          </li>
        ))}
      </ul>

      <h2>What the scanner's screens mean</h2>
      <ul className="ref-list">
        {results.map(([what, means]) => (
          <li key={what}><b>{what}</b><span className="muted small">{means}</span></li>
        ))}
      </ul>

      <h2>If something goes wrong</h2>
      <ul className="ref-list">
        <li><b>A pass will not scan</b><span className="muted small">Use the search in the scanner app to find them by name, registration number or mobile, and check them in by hand. It does not need the QR code.</span></li>
        <li><b>Scanned the wrong person</b><span className="muted small">The worker can undo their own scan within ten minutes. After that, use <i>Move back</i> on this page.</span></li>
        <li><b>A phone drops off the list above</b><span className="muted small">It has lost the hotspot or been locked. Scans it already took are held on the phone and sent when it reconnects, so nothing is lost — but it cannot check anyone in meanwhile.</span></li>
        <li><b>Everything stops</b><span className="muted small">The laptop is the server. Check it is awake, on the hotspot, and that the address above still matches what the phones are using.</span></li>
      </ul>
    </section>
  );
}

// The laptop's own network. Two phones take turns providing the hotspot that the twenty scanners sit
// on, and moving between them changes the laptop's address, which is the thing that quietly breaks the
// gate: every phone is pointed at the old one. So this shows the address the phones must use, as a QR
// code they can scan rather than type, and lets the laptop be moved between networks it already knows.
//
// It cannot list the networks in range. macOS removed the tool that did it and now gates SSIDs behind
// Location Services, so what is offered is the networks this Mac has joined before -- which is enough
// once both hotspot phones have been joined by hand once.
function Network({ call }) {
  const [net, setNet] = useState(null);
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const [password, setPassword] = useState("");
  const [chosen, setChosen] = useState("");

  const load = useCallback(() => {
    call("/admin/network")
      .then(setNet)
      .catch((err) => setNet(err.status === 404 ? { off: true } : null));
  }, [call]);

  useEffect(() => { load(); }, [load]);

  async function join() {
    setBusy(true);
    setMsg("");
    try {
      const d = await call("/admin/network/join", { method: "POST", body: { ssid: chosen, password } });
      setNet(d);
      setPassword("");
      setMsg(`Now on ${d.ssid || chosen}. Check the address below — if it has changed, every phone has to be pointed at the new one.`);
    } catch (err) {
      setMsg(err.message);
    }
    setBusy(false);
  }

  if (!net || net.off) return null;

  return (
    <section className="panel">
      <div className="admin-head">
        <h2>Network &amp; phone address</h2>
        <button type="button" className="link" onClick={load}>Refresh</button>
      </div>

      <div>
          <p className="muted small">The phones open this address. If it changes, they all have to be re-pointed.</p>
          {net.urls?.length ? (
            <ul className="net-urls">
              {net.urls.map((u) => (
                <li key={u.address}><b>{u.scan}</b> <span className="muted small">({u.device})</span></li>
              ))}
            </ul>
          ) : (
            <p className="field-error">This laptop has no network address — the phones cannot reach it.</p>
          )}
          <p className="muted small">
            Currently on <b>{net.ssid || "an unknown network"}</b>{net.device && <> via {net.device}</>}.
          </p>

          <label className="field-label" htmlFor="ssid"><span className="field-en">Move to another network</span></label>
          <div className="net-join">
            <select id="ssid" value={chosen} onChange={(e) => setChosen(e.target.value)}>
              <option value="">Choose a known network…</option>
              {(net.known || []).map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
            <input type="password" placeholder="Password (only if it asks)" value={password}
              onChange={(e) => setPassword(e.target.value)} autoComplete="off" />
            <button type="button" className="btn small" disabled={busy || !chosen} onClick={join}>
              {busy ? "Joining…" : "Join"}
            </button>
          </div>
          <p className="muted small">
            Only networks this laptop has joined before are listed; macOS no longer lets a program see the
            ones in range. Join each hotspot phone once by hand and both appear here from then on.
          </p>
          {msg && <p className={msg.startsWith("Now on") ? "muted small" : "field-error"}>{msg}</p>}
      </div>
    </section>
  );
}

const ONLINE_MS = 2 * 60 * 1000;

function Phones({ call, tick, refresh }) {
  const [items, setItems] = useState(null);
  const [msg, setMsg] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    call("/admin/scanners").then((d) => setItems(d.items)).catch((e) => setMsg(e.message));
  }, [call, tick]);

  async function act(path, opts) {
    setBusy(true);
    setMsg("");
    try {
      const d = await call(path, opts);
      setItems(d.items);
      refresh();
    } catch (err) {
      setMsg(err.message);
    }
    setBusy(false);
  }

  const now = Date.now();
  const online = (items || []).filter((s) => s.active && s.lastSeenAt && now - new Date(s.lastSeenAt).getTime() < ONLINE_MS);

  return (
    <section className="panel">
      <div className="admin-head">
        <h2>
          Scanning phones
          {items && <span className="desk-count">{online.length} of {items.filter((s) => s.active).length} online</span>}
        </h2>
        <button type="button" className="link" onClick={refresh}>Refresh</button>
      </div>
      <p className="muted small">
        A phone counts as online if it has reported in within the last two minutes. The app checks in every
        minute while it is open, so a phone that drops off here has lost the wifi or been locked.
      </p>
      {msg && <p className="field-error">{msg}</p>}

      {!items ? (
        <p className="muted">Loading…</p>
      ) : !items.length ? (
        <p className="muted">No scanning codes yet. Make the day&apos;s set below.</p>
      ) : (
        <ul className="phone-list">
          {items.map((s) => {
            const live = s.active && s.lastSeenAt && now - new Date(s.lastSeenAt).getTime() < ONLINE_MS;
            return (
              <li key={s._id}>
                <span className={`dot ${!s.active ? "off" : live ? "on" : "idle"}`} aria-hidden="true" />
                <div className="desk-person">
                  <b>{s.name}</b>
                  <span className="muted small">
                    code <b>{s.code}</b> · {s.count} scanned ·{" "}
                    {!s.active ? "turned off" : live ? "online now" : s.lastSeenAt ? `last seen ${at(s.lastSeenAt)}` : "never signed in"}
                  </span>
                </div>
                <button type="button" className="link" disabled={busy}
                  onClick={() => act(`/admin/scanners/${s._id}`, { method: "PATCH", body: { active: !s.active } })}>
                  {s.active ? "Turn off" : "Turn on"}
                </button>
              </li>
            );
          })}
        </ul>
      )}

      <div className="phone-add">
        <input placeholder="Name for one phone, e.g. Table 3 · Worker B" value={name} onChange={(e) => setName(e.target.value)} />
        <button type="button" className="btn small" disabled={busy || !name.trim()}
          onClick={() => act("/admin/scanners", { method: "POST", body: { name } }).then(() => setName(""))}>
          Add phone
        </button>
        <button type="button" className="link" disabled={busy}
          onClick={() => act("/admin/scanners", { method: "POST", body: { count: 20, prefix: "Table" } })}>
          Make 20 codes for the day
        </button>
      </div>
    </section>
  );
}

function Panel({ call, tick, view, title, note, empty, action, showTime }) {
  const [q, setQ] = useState("");
  const [data, setData] = useState(null);
  const [msg, setMsg] = useState("");

  useEffect(() => {
    // Waits out typing, so a search does not fire a request per keystroke on a venue connection.
    const timer = setTimeout(() => {
      call(`/admin/attendance?${new URLSearchParams({ view, q })}`)
        .then(setData)
        .catch((e) => setMsg(e.message));
    }, q ? 250 : 0);
    return () => clearTimeout(timer);
  }, [call, view, q, tick]);

  return (
    <section className="desk-panel">
      <header>
        <h2>{title} {data && <span className="desk-count">{data.total}</span>}</h2>
        <p className="muted small">{note}</p>
      </header>
      <input placeholder="Search name, reg no., mobile" value={q} onChange={(e) => setQ(e.target.value)} />
      {msg && <p className="field-error">{msg}</p>}
      {!data ? (
        <p className="muted">Loading…</p>
      ) : !data.items.length ? (
        <p className="muted">{q ? "Nobody matches that search." : empty}</p>
      ) : (
        <>
          <ul className="desk-list">
            {data.items.map((r) => (
              <li key={r._id}>
                <div className="desk-person">
                  <b>{r.fullName}</b>
                  <span className="muted small">
                    {r.regNo} · {r.district}
                    {showTime && r.checkIn?.at && <> · {at(r.checkIn.at)}{r.checkIn.byName && ` · ${r.checkIn.byName}`}</>}
                    {view === "all" && (r.checkIn?.at
                      ? <> · <span className="desk-tag in">arrived</span></>
                      : <> · <span className="desk-tag">waiting</span></>)}
                  </span>
                </div>
                {action && (
                  <button type="button" className={action.subtle ? "link" : "btn small"} onClick={() => action.onClick(r)}>
                    {action.label}
                  </button>
                )}
              </li>
            ))}
          </ul>
          {data.pages > 1 && (
            <p className="muted small">
              Showing the first {data.items.length} of {data.total}. Search to find somebody further down.
            </p>
          )}
        </>
      )}
    </section>
  );
}
