import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import QRCode from "qrcode";
import { CADRES, DESIGNATIONS, DISTRICTS, UNIVERSITIES, rupees } from "../../../shared/constants.js";
import { SPOT_FIELDS, cleanDetails, cleanUtr, validateSpot, validateUtr } from "../../../shared/validate.js";
import { api, store } from "../api.js";
import { useConfig } from "../config.js";
import { upiLink } from "../components/PaymentPanel.jsx";
import UtrField from "../components/UtrField.jsx";
import { Banner, Field, Icon, inputClass, primaryButton, secondaryButton } from "../components/ui.jsx";

// On-spot registration, opened by scanning the QR code at the desk (admin/Spot.jsx). A short form, then
// the payment, then a screen that turns green by itself when the desk has checked the payment.
// The registration's token is kept on the phone, so closing the page does not lose it.
const TOKEN_KEY = "abrsm26-spot";
const EMPTY = Object.fromEntries(SPOT_FIELDS.map((k) => [k, ""]));

export default function Spot() {
  const [params] = useSearchParams();
  const [reg, setReg] = useState(null);
  const [token, setToken] = useState(() => store.get(TOKEN_KEY));

  const keep = (r) => {
    store.set(TOKEN_KEY, r.token);
    setToken(r.token);
    setReg(r);
  };
  const restart = () => {
    store.remove(TOKEN_KEY);
    setToken(null);
    setReg(null);
  };

  // Follows the registration until the desk confirms it.
  const settled = reg && reg.status !== "pending";
  useEffect(() => {
    if (!token || settled) return;
    let stopped = false;
    const load = () =>
      api(`/spot/${token}`)
        .then((r) => !stopped && setReg(r))
        .catch((err) => !stopped && err.status === 404 && restart());
    load();
    const t = setInterval(load, 5000);
    return () => { stopped = true; clearInterval(t); };
  }, [token, settled]);

  let body;
  if (token && !reg) body = <p className="text-on-surface-variant">Loading…</p>;
  else if (!reg) body = <Details linkKey={params.get("k") || ""} onDone={keep} />;
  else if (reg.status === "verified") body = <Confirmed reg={reg} restart={restart} />;
  else if (reg.status === "rejected") body = <Removed restart={restart} />;
  else body = <Pay key={reg.token} reg={reg} setReg={setReg} restart={restart} />;

  return (
    <section className="mx-auto w-full max-w-md px-4 py-8">
      <div className="overflow-hidden rounded-2xl bg-surface-container-lowest shadow-xl">
        <div className="h-1.5 bg-gradient-to-r from-primary via-secondary to-primary-container" />
        <div className="space-y-6 p-5 sm:p-7">{body}</div>
      </div>
    </section>
  );
}

const Heading = ({ step, children }) => (
  <div>
    <p className="text-sm font-semibold uppercase tracking-wide text-primary">On-spot registration{step && ` · ${step}`}</p>
    <h1 className="mt-1 text-2xl font-semibold">{children}</h1>
  </div>
);

function Details({ linkKey, onDone }) {
  const config = useConfig();
  const [d, setD] = useState(EMPTY);
  const [errors, setErrors] = useState({});
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  if (!linkKey) {
    return (
      <>
        <Heading>Scan the QR code at the desk</Heading>
        <p className="text-[15px] text-on-surface-variant">On-spot registration opens from the QR code at the registration desk at the venue.</p>
      </>
    );
  }

  const showErrors = (fields) => {
    setErrors(fields);
    requestAnimationFrame(() => document.querySelector("[data-error]")?.scrollIntoView({ block: "center", behavior: "smooth" }));
  };

  async function submit(e) {
    e.preventDefault();
    setError("");
    const fields = validateSpot(cleanDetails(d));
    if (Object.keys(fields).length) return showErrors(fields);
    setBusy(true);
    try {
      onDone(await api("/spot", { method: "POST", body: { ...d, key: linkKey } }));
    } catch (err) {
      setError(err.message);
      showErrors(err.fields || {});
      setBusy(false);
    }
  }

  const set = (k) => (e) => {
    setD((prev) => ({ ...prev, [k]: e.target.value }));
    setErrors((prev) => ({ ...prev, [k]: undefined }));
  };
  const text = (k, label, props = {}, sub) => (
    <Field id={k} label={label} sub={sub} required error={errors[k]}>
      <input id={k} value={d[k]} onChange={set(k)} aria-invalid={!!errors[k]} className={inputClass(errors[k])} {...props} />
    </Field>
  );
  const select = (k, label, options) => (
    <Field id={k} label={label} required error={errors[k]}>
      <select id={k} value={d[k]} onChange={set(k)} aria-invalid={!!errors[k]} className={inputClass(errors[k])}>
        <option value="">Select</option>
        {options.map((o) => <option key={o.value} value={o.value}>{o.en}</option>)}
      </select>
    </Field>
  );

  return (
    <>
      <Heading step="Step 1 of 2">Your details</Heading>
      <form onSubmit={submit} noValidate className="space-y-5">
        {text("fullName", "Full name", { autoComplete: "name" }, "પૂરું નામ")}
        {text("mobile", "Mobile number", { type: "tel", inputMode: "numeric", autoComplete: "tel", placeholder: "98XXXXXXXX" }, "મોબાઈલ નંબર")}
        {text("email", "Email", { type: "email", autoComplete: "email", autoCapitalize: "none" }, "Your pass and certificate are sent here.")}
        {select("designation", "Designation", DESIGNATIONS)}
        {d.designation === "other" && text("designationOther", "Your designation")}
        {select("cadre", "Cadre", CADRES)}
        {select("university", "University", UNIVERSITIES)}
        {d.university === "other" && text("universityOther", "Name of your university")}
        {text("department", "College / department")}
        {select("district", "District", DISTRICTS)}
        {error && <Banner>{error}</Banner>}
        <button className={`${primaryButton} w-full`} disabled={busy}>{busy ? "Saving…" : `Next: pay ${rupees(config?.fee)}`}</button>
      </form>
    </>
  );
}

function Pay({ reg, setReg, restart }) {
  const config = useConfig();
  const [utr, setUtr] = useState(reg.utr);
  const [editing, setEditing] = useState(!reg.utr);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [qr, setQr] = useState("");
  const link = config ? upiLink(config, reg.amount) : "";

  useEffect(() => {
    if (link && !config.qrUrl) QRCode.toDataURL(link, { width: 480, margin: 1 }).then(setQr).catch(() => {});
  }, [link, config]);

  async function submit(e) {
    e.preventDefault();
    const bad = validateUtr(cleanUtr(utr));
    setError(bad || "");
    if (bad) return;
    setBusy(true);
    try {
      setReg(await api(`/spot/${reg.token}/utr`, { method: "PUT", body: { utr } }));
      setEditing(false);
    } catch (err) {
      setError(err.message);
    }
    setBusy(false);
  }

  const who = (
    <p className="rounded-xl bg-surface-container p-3.5 text-[15px]">
      <b>{reg.fullName}</b><br />Registration no. <b>{reg.regNo}</b>
    </p>
  );

  if (!editing) {
    return (
      <>
        <Heading>Show this at the desk</Heading>
        {who}
        <div className="flex items-start gap-2.5 rounded-xl bg-primary-fixed/50 p-3.5 text-[15px]" role="status">
          <Icon name="hourglass_top" className="mt-0.5 text-[20px] text-primary" />
          <div>The desk is checking your payment of <b>{rupees(reg.amount)}</b> (UTR <b>{reg.utr}</b>). This page changes by itself when it is confirmed.</div>
        </div>
        <button type="button" className={`${secondaryButton} w-full`} onClick={() => setEditing(true)}>Correct the UTR</button>
      </>
    );
  }

  return (
    <>
      <Heading step="Step 2 of 2">Pay {rupees(reg.amount)}</Heading>
      {who}
      <div className="rounded-xl border-2 border-dashed border-primary/40 bg-[#fff5eb] p-4 text-center">
        <p className="text-[15px]">Scan the payment QR code at the desk, or pay from this phone:</p>
        {link && <a className={`${primaryButton} mt-3 w-full sm:hidden`} href={link}>Pay {rupees(reg.amount)} in UPI app</a>}
        {(config?.qrUrl || qr) && <img src={config.qrUrl || qr} alt="UPI QR code for the registration fee" className="mx-auto mt-3 aspect-square w-full max-w-[240px] object-contain" />}
        {config?.qrUrl && <p className="mt-2 text-[15px] font-semibold">Enter {rupees(reg.amount)} as the amount.</p>}
        <p className="mt-2 break-words text-[15px]">UPI ID: <b>{config?.upiId}</b></p>
      </div>
      <form onSubmit={submit} noValidate className="space-y-5">
        <UtrField value={utr} onChange={(v) => { setUtr(v); setError(""); }} payMode="upi" error={error} disabled={busy} />
        <button className={`${primaryButton} w-full`} disabled={busy}>{busy ? "Sending…" : "I have paid"}</button>
      </form>
      <button type="button" className="text-[15px] font-semibold text-primary underline"
        onClick={() => window.confirm("Start a new registration for somebody else?") && restart()}>
        Not {reg.fullName}? Start again
      </button>
    </>
  );
}

function Confirmed({ reg, restart }) {
  const [qr, setQr] = useState("");
  // Drawn here rather than fetched, so a room full of phones does not run into the image's request limit.
  useEffect(() => {
    QRCode.toDataURL(`${window.location.origin}/pass/${reg.token}`, { width: 640, margin: 2, errorCorrectionLevel: "M" }).then(setQr).catch(() => {});
  }, [reg.token]);

  return (
    <>
      <div className="flex items-center gap-3 rounded-xl bg-tertiary-container p-4 text-white" role="status">
        <Icon name="check_circle" fill className="text-[32px]" />
        <div><p className="text-xl font-bold">Payment confirmed</p><p>You are registered and marked as arrived.</p></div>
      </div>
      <div className="rounded-2xl bg-white p-4 text-center ring-[1.5px] ring-outline-variant">
        <p className="text-lg font-semibold">{reg.fullName}</p>
        {qr && <img src={qr} width="260" height="260" alt={`Bhojan Pass QR code for ${reg.regNo}`} className="mx-auto my-2 h-auto w-full max-w-[260px]" />}
        <p className="text-lg font-bold tracking-wide">{reg.regNo}</p>
      </div>
      <p className="text-[15px]">This is your Bhojan Pass. Take a screenshot now and show it at the food counter.</p>
      <button type="button" className={`${secondaryButton} w-full`} onClick={restart}>Register another person</button>
    </>
  );
}

function Removed({ restart }) {
  return (
    <>
      <Heading>Registration not completed</Heading>
      <p className="text-[15px]">The desk could not confirm a payment for this registration. If you have paid, please speak to the desk before paying again.</p>
      <button type="button" className={`${primaryButton} w-full`} onClick={restart}>Start again</button>
    </>
  );
}
