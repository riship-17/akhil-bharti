import { useCallback, useEffect, useRef, useState } from "react";

// Reads QR codes from the phone's rear camera for the gate scanning app (pages/Scan.jsx).
// Chrome on Android decodes in the browser itself (BarcodeDetector), which is much faster on cheap phones;
// everywhere else (iPhones, older Android) jsQR does it in JavaScript.

const FPS = 8;
// Frames are shrunk to this width before decoding, so an old phone keeps up.
const DECODE_WIDTH = 480;

async function makeDecoder() {
  try {
    if ("BarcodeDetector" in window) {
      const formats = await window.BarcodeDetector.getSupportedFormats();
      if (formats.includes("qr_code")) {
        const detector = new window.BarcodeDetector({ formats: ["qr_code"] });
        return async (canvas) => (await detector.detect(canvas))[0]?.rawValue || null;
      }
    }
  } catch {
    // No BarcodeDetector, or the browser refused it: fall through to jsQR.
  }
  // Loaded only here, so the rest of the site doesn't carry the decoder.
  const { default: jsQR } = await import("jsqr");
  return async (canvas, ctx) => {
    const { width, height } = canvas;
    const image = ctx.getImageData(0, 0, width, height);
    return jsQR(image.data, width, height, { inversionAttempts: "dontInvert" })?.data || null;
  };
}

// Shows the camera in `videoRef` and calls onResult(text) for each QR code read, at most once every
// `cooldown` ms for the same code (a pass stays in front of the camera for several frames).
export function useQrScanner({ onResult, paused = false, cooldown = 2500 }) {
  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const lastRef = useRef({ text: "", at: 0 });
  const pausedRef = useRef(paused);
  const resultRef = useRef(onResult);
  const [state, setState] = useState("starting"); // starting | live | denied | unavailable
  const [error, setError] = useState("");

  pausedRef.current = paused;
  resultRef.current = onResult;

  useEffect(() => {
    let stream, timer, stopped = false;

    async function start() {
      if (!navigator.mediaDevices?.getUserMedia) {
        setState("unavailable");
        setError("This browser can't use the camera. Open the link in Chrome (Android) or Safari (iPhone).");
        return;
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } },
          audio: false,
        });
      } catch (err) {
        setState(err?.name === "NotAllowedError" ? "denied" : "unavailable");
        setError(
          err?.name === "NotAllowedError"
            ? "Camera access was blocked. Allow the camera for this site in your browser settings, then reload."
            : "No camera was found on this phone. Use “Find by name” below instead."
        );
        return;
      }
      if (stopped) return stream.getTracks().forEach((t) => t.stop());

      const video = videoRef.current;
      if (!video) return;
      video.srcObject = stream;
      await video.play().catch(() => {});
      setState("live");

      const decode = await makeDecoder();
      const canvas = (canvasRef.current ||= document.createElement("canvas"));
      const ctx = canvas.getContext("2d", { willReadFrequently: true });

      const tick = async () => {
        if (stopped) return;
        try {
          if (!pausedRef.current && video.videoWidth) {
            const scale = Math.min(1, DECODE_WIDTH / video.videoWidth);
            canvas.width = Math.round(video.videoWidth * scale);
            canvas.height = Math.round(video.videoHeight * scale);
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
            const text = await decode(canvas, ctx);
            const now = Date.now();
            if (text && !(text === lastRef.current.text && now - lastRef.current.at < cooldown)) {
              lastRef.current = { text, at: now };
              resultRef.current?.(text);
            }
          }
        } catch {
          // A dropped frame is not worth reporting; the next one will be along shortly.
        }
        timer = setTimeout(tick, 1000 / FPS);
      };
      tick();
    }

    start();
    return () => {
      stopped = true;
      clearTimeout(timer);
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, [cooldown]);

  // Lets the same pass be scanned again straight away (after an undo).
  const forget = useCallback(() => { lastRef.current = { text: "", at: 0 }; }, []);

  return { videoRef, state, error, forget };
}

// Short beep and buzz, so a worker knows a scan registered without looking at the screen.
let audio;
export function feedback(ok) {
  try {
    navigator.vibrate?.(ok ? 60 : [60, 70, 60]);
  } catch {}
  try {
    audio ||= new (window.AudioContext || window.webkitAudioContext)();
    if (audio.state === "suspended") audio.resume();
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    osc.frequency.value = ok ? 1150 : 420;
    gain.gain.value = 0.08;
    osc.connect(gain).connect(audio.destination);
    osc.start();
    osc.stop(audio.currentTime + (ok ? 0.1 : 0.32));
  } catch {}
}
