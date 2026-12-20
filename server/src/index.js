import dotenv from "dotenv";
dotenv.config({ quiet: true });
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import mongoose from "mongoose";
import sharp from "sharp";

// Render's instance has 512 MB. libvips' cache and thread pool keep the large receipt / certificate images
// (2480 × 3508 px) in memory between bulk emails until the process is killed, so turn both down.
sharp.cache(false);
sharp.concurrency(1);

for (const key of ["MONGODB_URI", "ADMIN_PASSWORD", "JWT_SECRET"]) {
  if (!process.env[key]) {
    console.error(`Missing ${key}. Copy server/.env.example to server/.env and fill it in.`);
    process.exit(1);
  }
}

// Routes read env at import time, so load them after the check above.
const { default: publicRoutes } = await import("./routes/public.js");
const { default: adminRoutes } = await import("./routes/admin.js");
const { default: accountRoutes } = await import("./routes/account.js");
const { default: scanRoutes } = await import("./routes/scan.js");
const { spotPublic } = await import("./routes/spot.js");

const app = express();
app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use((req, res, next) => {
  res.set({ "X-Content-Type-Options": "nosniff", "Referrer-Policy": "same-origin" });
  next();
});
app.use(express.json({ limit: "100kb" }));

app.use("/api/admin", adminRoutes);
app.use("/api", accountRoutes);
app.use("/api", spotPublic);
app.use("/api", scanRoutes);
app.use("/api", publicRoutes);
app.use("/api", (req, res) => res.status(404).json({ error: "Not found." }));

// In production the built React app is served from here.
const dist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../client/dist");
if (fs.existsSync(dist)) {
  app.use(express.static(dist, { index: false, maxAge: "1h" }));
  app.use((req, res, next) => (req.method === "GET" ? res.sendFile(path.join(dist, "index.html")) : next()));
}

app.use((err, req, res, next) => {
  if (err.code === "LIMIT_FILE_SIZE") return res.status(400).json({ error: "File is too large. Maximum size is 10 MB.", fields: { [err.field]: "Maximum size is 10 MB." } });
  if (err.status && err.status < 500) return res.status(err.status).json({ error: err.message, fields: err.field ? { [err.field]: err.message } : undefined });
  console.error(err);
  res.status(500).json({ error: "Something went wrong on our side. Please try again." });
});

await mongoose.connect(process.env.MONGODB_URI);
// The form no longer asks for a UTR, so the old unique index on it would reject every registration after the first.
const { Registration } = await import("./models.js");
await Registration.collection.dropIndex("utr_1").catch(() => {});
// Carry on bulk emails (passes, certificates) that were waiting for the daily limit or cut off by a restart.
const { startBulkScheduler } = await import("./lib/bulk.js");
startBulkScheduler();
const { startCampaignScheduler } = await import("./lib/campaign.js");
startCampaignScheduler();
const port = Number(process.env.PORT) || 5050;

// On the day the venue wifi is its own island: a laptop runs this and the workers' phones scan against
// it. A phone will not open its camera on a plain http:// address -- browsers only hand the camera to a
// secure context -- so for that setup the server is given a certificate and serves https instead. A
// self-signed one is enough: each phone accepts the warning once and the camera then works.
// Set SSL_KEY and SSL_CERT to use it. With neither (a normal hosted deploy) nothing changes.
const { SSL_KEY, SSL_CERT } = process.env;
if (SSL_KEY && SSL_CERT) {
  const [{ createServer }, { readFileSync }] = await Promise.all([import("node:https"), import("node:fs")]);
  createServer({ key: readFileSync(SSL_KEY), cert: readFileSync(SSL_CERT) }, app)
    .listen(port, () => console.log(`API ready on https://localhost:${port} (TLS)`));
} else {
  app.listen(port, () => console.log(`API ready on http://localhost:${port}`));
}
