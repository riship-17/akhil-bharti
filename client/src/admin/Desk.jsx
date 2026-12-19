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
    </div>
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
