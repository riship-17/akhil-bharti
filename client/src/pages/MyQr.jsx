import { useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../api.js";
import { Banner, Field, Icon, inputClass, primaryButton } from "../components/ui.jsx";

// "Show me my registration QR code" — the page the invitation email links to.
// Plenty of participants will have lost the confirmation email by the morning of the conference, and the
// registration counter cannot work through 3,000 of them by hand. This asks for the two things printed on
// every confirmation (the registration number and the mobile registered with) and puts the QR code
// straight on the screen, which is what the worker at the table scans. See POST /api/my-qr.
export default function MyQr() {
  const [choices, setChoices] = useState(null); // only when one mobile covers two registrations
  const [mobile, setMobile] = useState("");
  const [pass, setPass] = useState(null); // { token, regNo, fullName }
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e, regNo) {
    e?.preventDefault?.();
    setBusy(true);
    setError("");
    try {
      const d = await api("/my-qr", { method: "POST", body: { mobile, regNo } });
      if (d.choose) setChoices(d.choose);
      else { setPass(d); setChoices(null); }
    } catch (err) {
      setError(err.message);
    }
    setBusy(false);
  }

  return (
    <section className="mx-auto w-full max-w-md px-4 py-10">
      <div className="overflow-hidden rounded-2xl bg-surface-container-lowest shadow-xl">
        <div className="h-1.5 bg-gradient-to-r from-primary via-secondary to-primary-container" />
        <div className="space-y-6 p-5 sm:p-7">
          <div>
            <p className="text-sm font-semibold uppercase tracking-wide text-primary">State Conference 2026</p>
            <h1 className="mt-1 text-2xl font-semibold">
              {pass ? pass.fullName : "Show my registration QR code"}
            </h1>
          </div>

          {pass ? (
            <>
              <div className="rounded-2xl bg-white p-4 text-center ring-[1.5px] ring-outline-variant">
                <img
                  src={`/api/pass/${pass.token}/qr.png`}
                  width="260" height="260" alt={`Registration QR code for ${pass.regNo}`}
                  className="mx-auto block h-auto w-full max-w-[260px]"
                />
                <p className="mt-3 text-lg font-bold tracking-wide">{pass.regNo}</p>
              </div>
              <div className="flex items-start gap-2.5 rounded-xl bg-primary-container/50 p-3.5 text-[15px]">
                <Icon name="qr_code_scanner" fill className="mt-0.5 text-[20px] text-primary" />
                <div>
                  Show this QR code at the registration counter. Take a screenshot now, so you have it even
                  if the network is slow at the venue.
                </div>
              </div>
              <p className="text-[15px] leading-relaxed text-on-surface-variant">
                આ QR કોડ રજિસ્ટ્રેશન કાઉન્ટર પર દર્શાવો. સંમેલન સ્થળે નેટવર્ક ધીમું હોઈ શકે છે, તેથી હમણાં જ
                સ્ક્રીનશોટ લઈ લેવા વિનંતી છે.
              </p>
              <Link to={`/pass/${pass.token}`} className="font-semibold text-primary underline">
                Open the full pass, with the fee receipt
              </Link>
              <button type="button" className="block font-semibold text-primary underline"
                onClick={() => { setPass(null); setChoices(null); setMobile(""); setError(""); }}>
                Look up another registration
              </button>
            </>
          ) : (
            <>
              <p className="text-[15px] text-on-surface-variant">
                Lost the confirmation email? Enter the mobile number you registered with and your QR code
                will appear here straight away — nothing is emailed.
              </p>
              <p className="text-[15px] leading-relaxed text-on-surface-variant">
                રજિસ્ટ્રેશન QR કોડ મેળવવા માટે રજિસ્ટ્રેશન સમયે આપેલો મોબાઈલ નંબર નીચે ભરો.
                QR કોડ તરત જ આ સ્ક્રીન પર દેખાશે.
              </p>

              <form onSubmit={(e) => submit(e)} className="space-y-5">

                <Field id="mobile" label="Mobile number used when registering" sub="રજિસ્ટ્રેશન સમયે આપેલો મોબાઈલ નંબર" required>
                  <input id="mobile" type="tel" inputMode="numeric" autoComplete="tel" placeholder="98XXXXXXXX"
                    value={mobile} onChange={(e) => setMobile(e.target.value)} className={inputClass(false)} />
                </Field>

                {choices && (
                <div className="space-y-3 rounded-xl bg-surface-container p-3.5">
                  <p className="text-[15px]">
                    Two registrations use this mobile number. Which one is yours?
                  </p>
                  {choices.map((c) => (
                    <button key={c.regNo} type="button" className={`${primaryButton} w-full`} disabled={busy}
                      onClick={(e) => submit(e, c.regNo)}>
                      {c.fullName} · {c.regNo}
                    </button>
                  ))}
                </div>
              )}
              {error && <Banner>{error}</Banner>}

                <button className={`${primaryButton} w-full`} disabled={busy || mobile.replace(/\D/g, "").length < 10}>
                  {busy ? "Checking…" : "Show my QR code"}
                </button>
              </form>

              <p className="text-[13px] text-on-surface-variant">
                Only the mobile number on your registration will bring up your pass. You can also see it any
                time by{" "}
                <Link to="/login" className="font-semibold text-primary underline">logging in to your account</Link>.
              </p>
            </>
          )}
        </div>
      </div>
    </section>
  );
}
