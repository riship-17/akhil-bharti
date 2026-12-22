import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PDFDocument } from "pdf-lib";
import { EVENT } from "../../../shared/constants.js";

// Certificate of participation: drawn as SVG, rendered by sharp (librsvg + Pango, which shapes names typed in Gujarati
// correctly) and wrapped in an A4 landscape PDF. Fontconfig must point at the bundled fonts before sharp loads.
const ASSETS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../assets");
process.env.FONTCONFIG_FILE = path.join(ASSETS, "fonts/fonts.conf");
const { default: sharp } = await import("sharp");

const W = 1754; // A4 landscape at 150 dpi; rendered at 2× for print quality
const H = 1240;
const BRAND = "#a4380f";
const GOLD = "#b8892d";
const INK = "#1f1a17";
const MUTED = "#6b625b";
const FAMILY = "Noto Serif, Noto Serif Gujarati";

const esc = (s = "") =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const text = (y, size, content, { weight = 400, fill = INK, italic = false, spacing = 0 } = {}) =>
  `<text x="${W / 2}" y="${y}" text-anchor="middle" font-family="${FAMILY}" font-size="${size}" font-weight="${weight}"` +
  `${italic ? ' font-style="italic"' : ""}${spacing ? ` letter-spacing="${spacing}"` : ""} fill="${fill}">${esc(content)}</text>`;

const clip = (s, max) => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s);

// The theme of the conference, printed under "participated in".
export const THEME = "Role of Higher Education Teachers in Viksit Bharat @ 2047";

// The coordinator's signature (assets/signature-coordinator.png: ink on a transparent background), drawn above the
// first signatory's line.
const SIGNATURE = `data:image/png;base64,${fs.readFileSync(path.join(ASSETS, "signature-coordinator.png")).toString("base64")}`;

// A signatory's role can be two lines ("Coordinator" and their post), typed with a line break or " / " in Settings.
const roleLines = (role = "") => String(role).split(/\s*(?:\n|\s\/\s)\s*/).filter(Boolean).slice(0, 2);

const LINE_Y = 1000; // the signature line

function signatureBlock(x, { name, role }, signed) {
  const lines = roleLines(role);
  return `${signed ? `<image href="${SIGNATURE}" x="${x - 150}" y="${LINE_Y - 150}" width="300" height="152" preserveAspectRatio="xMidYMax meet"/>` : ""}
    <line x1="${x - 170}" y1="${LINE_Y}" x2="${x + 170}" y2="${LINE_Y}" stroke="${INK}" stroke-width="1.5"/>
    <text x="${x}" y="${LINE_Y + 36}" text-anchor="middle" font-family="${FAMILY}" font-size="26" font-weight="700" fill="${INK}">${esc(name)}</text>
    ${lines.map((l, i) => `<text x="${x}" y="${LINE_Y + 70 + i * 30}" text-anchor="middle" font-family="${FAMILY}" font-size="${i ? 21 : 23}" fill="${i ? MUTED : INK}">${esc(l)}</text>`).join("")}`;
}

export function certificateSvg(r, signatories = []) {
  const name = clip(r.fullName, 60);
  const nameSize = name.length > 40 ? 58 : name.length > 28 ? 68 : 80;
  const signs = (signatories.length ? signatories : [{ name: "Organising Committee", role: EVENT.titleEn }]).slice(0, 3);
  const step = W / (signs.length + 1);

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <rect width="${W}" height="${H}" fill="#fffaf3"/>
  <rect x="36" y="36" width="${W - 72}" height="${H - 72}" fill="none" stroke="${BRAND}" stroke-width="10"/>
  <rect x="62" y="62" width="${W - 124}" height="${H - 124}" fill="none" stroke="${GOLD}" stroke-width="2.5"/>
  ${[[62, 62], [W - 62, 62], [62, H - 62], [W - 62, H - 62]].map(([cx, cy]) => `<circle cx="${cx}" cy="${cy}" r="9" fill="${GOLD}"/>`).join("")}

  ${text(128, 24, "Education in the interest of the nation, the teacher in the interest of education,", { italic: true, fill: MUTED })}
  ${text(160, 24, "society in the interest of the teacher", { italic: true, fill: MUTED })}
  ${text(220, 40, EVENT.org, { weight: 700, fill: BRAND })}
  ${text(262, 26, "Higher Education", { fill: INK })}

  ${text(360, 72, "Certificate", { weight: 700 })}
  ${text(410, 30, "OF PARTICIPATION", { fill: GOLD, spacing: 1 })}
  <line x1="${W / 2 - 150}" y1="436" x2="${W / 2 + 150}" y2="436" stroke="${GOLD}" stroke-width="2"/>

  ${text(500, 30, "This is to certify that", { italic: true, fill: INK })}
  ${text(590, nameSize, name, { weight: 700, fill: BRAND })}

  ${text(668, 28, `participated in the ${EVENT.titleEn} of ABRSM Gujarat (Higher Education)`)}
  ${text(712, 26, "on the theme", { italic: true, fill: INK })}
  ${text(764, 34, `“${THEME}”`, { weight: 700, fill: BRAND })}
  ${text(816, 28, `held on ${EVENT.dateEn}, at Gujarat University Convention Centre, Ahmedabad.`)}

  ${signs.map((s, i) => signatureBlock(step * (i + 1), s, i === 0)).join("")}

  <text x="110" y="${H - 96}" font-family="${FAMILY}" font-size="20" fill="${MUTED}">Certificate No: ${esc(r.regNo)}</text>
  <text x="${W - 110}" y="${H - 96}" text-anchor="end" font-family="${FAMILY}" font-size="20" fill="${MUTED}">${esc(EVENT.dateEn.replace(/^\w+,\s*/, ""))}</text>
</svg>`;
}

export function certificatePng(r, signatories) {
  // density 144 = 2× the SVG's 72 dpi size → 3508 × 2480 px, i.e. 300 dpi on A4
  return sharp(Buffer.from(certificateSvg(r, signatories)), { density: 144 }).png().toBuffer();
}

// One-page PDF holding a rendered PNG that fills the page. `size` is in points.
export async function pngPdf(pngBuffer, size, title) {
  const pdf = await PDFDocument.create();
  pdf.setTitle(title);
  pdf.setAuthor(EVENT.orgEn);
  const png = await pdf.embedPng(pngBuffer);
  const page = pdf.addPage(size);
  page.drawImage(png, { x: 0, y: 0, width: page.getWidth(), height: page.getHeight() });
  return Buffer.from(await pdf.save());
}

export async function certificatePdf(r, signatories) {
  return pngPdf(await certificatePng(r, signatories), [841.89, 595.28], `Certificate – ${r.fullName}`); // A4 landscape
}

export const certificateFilename = (r) => `${r.regNo}-certificate.pdf`;
