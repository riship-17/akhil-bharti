import { useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../api.js";
import { Banner, Field, Icon, inputClass, primaryButton } from "../components/ui.jsx";

// "Send me my registration QR code again" — the page the invitation email links to.
// Plenty of participants will have lost the confirmation email by the morning of the conference, and the
// registration desk cannot work through 3,000 of them by phone. This asks for the two things printed on
// every confirmation (the registration number and the mobile registered with) and sends the pass to the
// address already on the registration, never to one typed in here. See POST /api/my-qr.
export default function MyQr() {
  const [regNo, setRegNo] = useState("");
  const [mobile, setMobile] = useState("");
  const [sent, setSent] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      setSent(await api("/my-qr", { method: "POST", body: { regNo, mobile } }));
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
              {sent ? "QR code sent" : "Get my registration QR code"}
            </h1>
          </div>

          {sent ? (
            <>
              <div className="flex items-start gap-2.5 rounded-xl bg-primary-container/50 p-3.5 text-[15px]">
                <Icon name="check_circle" fill className="mt-0.5 text-[20px] text-primary" />
                <div>
                  Your registration QR code and fee receipt are on their way to <b>{sent.sentTo}</b>.
                  It usually arrives within a minute.
                </div>
              </div>
              <p className="text-[15px] text-on-surface-variant">
                Not there? Look in Spam and Promotions. If it still has not arrived, call the registration
                desk on the numbers in your invitation email.
              </p>
              <p className="text-[15px] leading-relaxed text-on-surface-variant">
                તમારો રજિસ્ટ્રેશન QR કોડ તમારા ઈ-મેઇલ પર મોકલવામાં આવ્યો છે. જો ન મળે તો Spam ફોલ્ડર તપાસો.
              </p>
              <button type="button" className="font-semibold text-primary underline"
                onClick={() => { setSent(null); setRegNo(""); setMobile(""); setError(""); }}>
                Send to another registration
              </button>
            </>
          ) : (
            <>
              <p className="text-[15px] text-on-surface-variant">
                Lost the confirmation email? Enter your registration number and the mobile number you
                registered with, and we will send the QR code again to the email address on your registration.
              </p>
              <p className="text-[15px] leading-relaxed text-on-surface-variant">
                રજિસ્ટ્રેશન QR કોડ ફરીથી મેળવવા માટે તમારો રજિસ્ટ્રેશન નંબર અને રજિસ્ટ્રેશન સમયે આપેલો
                મોબાઈલ નંબર નીચે ભરો. QR કોડ તમારા રજિસ્ટર્ડ ઈ-મેઇલ પર મોકલવામાં આવશે.
              </p>

              <form onSubmit={submit} className="space-y-5">
                <Field id="regNo" label="Registration number" sub="રજિસ્ટ્રેશન નંબર" required>
                  <input id="regNo" autoFocus autoCapitalize="characters" placeholder="ABRSM26-0123"
                    value={regNo} onChange={(e) => setRegNo(e.target.value)} className={inputClass(false)} />
                </Field>

                <Field id="mobile" label="Mobile number used when registering" sub="રજિસ્ટ્રેશન સમયે આપેલો મોબાઈલ નંબર" required>
                  <input id="mobile" type="tel" inputMode="numeric" autoComplete="tel" placeholder="98XXXXXXXX"
                    value={mobile} onChange={(e) => setMobile(e.target.value)} className={inputClass(false)} />
                </Field>

                {error && <Banner>{error}</Banner>}

                <button className={`${primaryButton} w-full`} disabled={busy || !regNo.trim() || !mobile.trim()}>
                  {busy ? "Sending…" : "Email me my QR code"}
                </button>
              </form>

              <p className="text-[13px] text-on-surface-variant">
                The QR code is only ever sent to the email address already on your registration, never to an
                address typed in here. You can also see it any time by{" "}
                <Link to="/login" className="font-semibold text-primary underline">logging in to your account</Link>.
              </p>
            </>
          )}
        </div>
      </div>
    </section>
  );
}
