import { useCallback, useEffect, useState } from "react";
import { DISTRICTS, designationText } from "../../../shared/constants.js";
import { when } from "./Registrations.jsx";

// Attendance on the day: who has been scanned in at the gate, who hasn't turned up yet, and how each
// worker's scanner is doing. The gate workers use the scanning app at /scan (client/src/pages/Scan.jsx).
const REFRESH_MS = 20000;

const clock = (d) =>
  new Date(d).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" });

export default function Attendance({ call, token }) {
  const [view, setView] = useState("arrived");
  const [district, setDistrict] = useState("");
  const [q, setQ] = useState("");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const [data, setData] = useState(null);
  const [live, setLive] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    const t = setTimeout(() => { setQuery(q.trim()); setPage(1); }, 300);
    return () => clearTimeout(t);
  }, [q]);

  const params = new URLSearchParams({ view, district, q: query, page: String(page) }).toString();

  const load = useCallback(async () => {
    try {
      setData(await call(`/admin/attendance?${params}`));
      setError("");
    } catch (err) {
      setError(err.message);
    }
  }, [call, params]);

  useEffect(() => { load(); }, [load]);

  // The counts move all day, so the page refreshes itself unless an admin turns that off.
  useEffect(() => {
    if (!live) return;
    const t = setInterval(load, REFRESH_MS);
    return () => clearInterval(t);
  }, [live, load]);

  async function checkIn(id) {
    try {
      await call(`/admin/registrations/${id}/check-in`, { method: "POST" });
      await load();
    } catch (err) {
      setError(err.message);
    }
  }

  async function undo(id) {
    try {
      await call(`/admin/registrations/${id}/check-in`, { method: "DELETE" });
      await load();
    } catch (err) {
      setError(err.message);
    }
  }

  const s = data?.summary;
  const pct = s?.verified ? Math.round((s.arrived / s.verified) * 100) : 0;
  const items = data?.items || [];
  const exportHref = `/api/admin/attendance/export.csv?${new URLSearchParams({ t: token, view, district, q: query })}`;

  return (
    <div className="admin-main">
      <div className="stats four">
        <div className="stat"><b>{s?.verified ?? "–"}</b><span>Confirmed participants</span></div>
        <div className="stat accent"><b>{s?.arrived ?? "–"}</b><span>Came (scanned at the gate)</span></div>
        <div className="stat"><b>{s?.notArrived ?? "–"}</b><span>Not arrived yet</span></div>
        <div className="stat"><b>{s ? `${pct}%` : "–"}</b><span>Turnout</span></div>
      </div>

      {s && (
        <div className="turnout">
          <div className="turnout-bar"><span style={{ width: `${pct}%` }} /></div>
          <p className="muted small">
            {s.arrived} of {s.verified} confirmed participants have been scanned in.
            {" "}Workers scan passes at <a href="/scan" target="_blank" rel="noopener"><code>/scan</code></a>.
          </p>
        </div>
      )}

      {error && <div className="banner">{error}</div>}

      {data?.demoActive && (
        <p className="admin-hint">
          A <b>demo</b> is still set up. Clear it on the <a href="/admin/demo">Demo page</a> before the conference, so no
          worker signs in with the demo code by mistake on the day.
        </p>
      )}

      <Scanners call={call} />

      {data?.byHour?.length > 0 && <Arrivals byHour={data.byHour} />}

      <div className="toolbar">
        <div className="tabs" role="tablist">
          {[["arrived", "Came"], ["not-arrived", "Not arrived"]].map(([value, label]) => (
            <button key={value} role="tab" aria-selected={view === value} className={view === value ? "on" : ""} onClick={() => { setView(value); setPage(1); }}>
              {label}
              {s && <span>{value === "arrived" ? s.arrived : s.notArrived}</span>}
            </button>
          ))}
        </div>
        <div className="filters">
          <input type="search" placeholder="Search name, mobile, reg no…" value={q} onChange={(e) => setQ(e.target.value)} />
          <select value={district} onChange={(e) => { setDistrict(e.target.value); setPage(1); }}>
            <option value="">All districts</option>
            {DISTRICTS.map((d) => <option key={d.value} value={d.value}>{d.en}</option>)}
          </select>
          <label className="live-toggle">
            <input type="checkbox" checked={live} onChange={(e) => setLive(e.target.checked)} />
            Live
          </label>
          <a className="btn ghost small" href={exportHref}>Export CSV</a>
        </div>
      </div>

      <div className="table-wrap">
        <table className="reg-table">
          <thead>
            <tr>
              <th>Reg no.</th>
              <th>Name &amp; college</th>
              <th>District</th>
              <th>Mobile</th>
              {view === "arrived" ? <><th>Came at</th><th>Scanned by</th></> : <th>Designation</th>}
              <th />
            </tr>
          </thead>
          <tbody>
            {items.map((r) => (
              <tr key={r._id} className="static">
                <td className="mono">{r.regNo}</td>
                <td>
                  <b>{r.fullName}</b>
                  <span className="sub-line">{r.department || String(r.institution || "").split("\n")[0]}</span>
                </td>
                <td>{r.district}</td>
                <td className="mono">{r.mobile}</td>
                {view === "arrived" ? (
                  <>
                    <td className="nowrap"><b>{clock(r.checkIn.at)}</b><span className="sub-line">{when(r.checkIn.at)}</span></td>
                    <td className="small">
                      {r.checkIn.byName || "—"}
                      {r.checkIn.mode === "manual" && <span className="sub-line">by hand</span>}
                    </td>
                    <td className="nowrap">
                      <button type="button" className="btn ghost danger small" onClick={() => undo(r._id)}>Undo</button>
                    </td>
                  </>
                ) : (
                  <>
                    <td className="small">{designationText(r)}</td>
                    <td className="nowrap">
                      <button type="button" className="btn small" onClick={() => checkIn(r._id)}>Check in</button>
                    </td>
                  </>
                )}
              </tr>
            ))}
          </tbody>
        </table>
        {data && items.length === 0 && (
          <p className="empty">
            {query || district ? "Nobody matches these filters." : view === "arrived" ? "Nobody has been scanned in yet." : "Everybody who is confirmed has arrived."}
          </p>
        )}
        {!data && !error && <p className="empty">Loading…</p>}
      </div>

      {data && data.pages > 1 && (
        <div className="pager">
          <button className="btn ghost small" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</button>
          <span>Page {data.page} of {data.pages} · {data.total} results</span>
          <button className="btn ghost small" disabled={page >= data.pages} onClick={() => setPage(page + 1)}>Next</button>
        </div>
      )}

      {data?.byDistrict?.length > 0 && (
        <details className="districts">
          <summary>Turnout by district</summary>
          <ul>
            {data.byDistrict.map((d) => (
              <li key={d.district}>
                <span>{d.district}</span>
                <b>{d.arrived} / {d.registered}</b>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

// Arrivals per hour, so the desk can see the rush at the gate.
function Arrivals({ byHour }) {
  const peak = Math.max(...byHour.map((h) => h.count), 1);
  const label = (hour) => {
    const h = Number(hour.slice(-2));
    return `${((h + 11) % 12) + 1}${h < 12 ? "am" : "pm"}`;
  };
  return (
    <section className="panel-card arrivals">
      <h2>Arrivals by hour</h2>
      <ol>
        {byHour.map((h) => (
          <li key={h.hour}>
            <b>{h.count}</b>
            <span className="bar" style={{ height: `${Math.max(4, (h.count / peak) * 100)}%` }} />
            <small>{label(h.hour)}</small>
          </li>
        ))}
      </ol>
    </section>
  );
}

// ---- The workers' scanner logins ----

function Scanners({ call }) {
  const [items, setItems] = useState(null);
  const [name, setName] = useState("");
  const [open, setOpen] = useState(false);
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);

  const apply = (d) => { setItems(d.items); setMsg(""); };

  useEffect(() => {
    call("/admin/scanners").then(apply).catch((e) => setMsg(e.message));
  }, [call]);

  async function act(path, opts) {
    setBusy(true);
    try {
      apply(await call(path, opts));
    } catch (err) {
      setMsg(err.message);
    } finally {
      setBusy(false);
    }
  }

  const add = (e) => {
    e.preventDefault();
    if (!name.trim()) return;
    setName("");
    return act("/admin/scanners", { method: "POST", body: { name } });
  };

  const total = items?.length || 0;
  const working = items?.filter((x) => x.count > 0).length || 0;

  return (
    <section className="panel-card scanners">
      <div className="panel-row">
        <div>
          <h2>Gate scanners</h2>
          <p className="muted small">
            {total === 0
              ? "Add one login per worker. Each gets a code to sign in at /scan on their own phone."
              : `${total} scanner${total === 1 ? "" : "s"} · ${working} ${working === 1 ? "has" : "have"} scanned someone in.`}
          </p>
        </div>
        <button type="button" className="btn ghost small" onClick={() => setOpen(!open)}>
          {open ? "Hide" : "Manage scanners"}
        </button>
      </div>

      {items?.length > 0 && (
        <ul className="scanner-tally">
          {items.map((x) => (
            <li key={x._id} className={x.active ? "" : "off"}>
              <b>{x.count}</b>
              <span>{x.name}</span>
              <code>{x.code}</code>
            </li>
          ))}
        </ul>
      )}

      {open && (
        <div className="scanner-manage">
          <form className="scanner-add" onSubmit={add}>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Worker's name or “Gate 1”" />
            <button className="btn small" disabled={busy || !name.trim()}>Add scanner</button>
            <button type="button" className="btn ghost small" disabled={busy} onClick={() => act("/admin/scanners", { method: "POST", body: { count: 20 } })}>
              Add 20 at once
            </button>
          </form>

          {items?.length > 0 && (
            <div className="table-wrap">
              <table className="reg-table">
                <thead>
                  <tr><th>Scanner</th><th>Code</th><th>Scanned in</th><th>Last used</th><th /></tr>
                </thead>
                <tbody>
                  {items.map((x) => (
                    <tr key={x._id} className="static">
                      <td>
                        <b>{x.name}</b>
                        {!x.active && <span className="sub-line">turned off</span>}
                      </td>
                      <td className="mono"><b>{x.code}</b></td>
                      <td>{x.count}</td>
                      <td className="nowrap small">{x.lastSeenAt ? when(x.lastSeenAt) : <span className="muted">never</span>}</td>
                      <td className="nowrap">
                        <button type="button" className="btn ghost small" disabled={busy} onClick={() => act(`/admin/scanners/${x._id}`, { method: "PATCH", body: { newCode: true } })}>
                          New code
                        </button>
                        <button type="button" className="btn ghost small" disabled={busy} onClick={() => act(`/admin/scanners/${x._id}`, { method: "PATCH", body: { active: !x.active } })}>
                          {x.active ? "Turn off" : "Turn on"}
                        </button>
                        <button type="button" className="btn ghost danger small" disabled={busy} onClick={() => act(`/admin/scanners/${x._id}`, { method: "DELETE" })}>
                          Delete
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className="muted small">
            Read the code out to the worker; they type it once at <code>/scan</code> and their phone remembers it.
            <i> New code</i> signs their phone out. Deleting a login keeps the check-ins they already made.
          </p>
        </div>
      )}
      {msg && <p className="admin-msg">{msg}</p>}
    </section>
  );
}
