// Keeps the scanning app working when the venue wifi does not (see server/src/routes/scan.js).
//
// Two things live in IndexedDB rather than memory, so closing the app or a phone running out of battery
// loses nothing: a copy of the confirmed participants taken at sign-in, and the scans that have not
// reached the server yet. A scan is answered from the local copy in a few milliseconds, which is what
// makes the queue at the gate move, and is sent afterwards.
//
// The server remains the only judge of who checked a pass in first: two phones can both be offline and
// both scan the same pass, and only the sync tells them which one counted.

const DB_NAME = "abrsm-scan";
const DB_VERSION = 1;

function open() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      // The roster, one row per participant, found by the hash of their pass token.
      if (!db.objectStoreNames.contains("roster")) {
        const roster = db.createObjectStore("roster", { keyPath: "h" });
        roster.createIndex("regNo", "regNo", { unique: false });
      }
      // Scans waiting to be sent, oldest first.
      if (!db.objectStoreNames.contains("queue")) {
        db.createObjectStore("queue", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("meta")) {
        db.createObjectStore("meta", { keyPath: "key" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// A miss has to come back as undefined, not as the request that missed. `request.result` is undefined
// when a key is not in the store, so reading it with `??` hands back the IDBRequest itself, which is
// an object and therefore truthy: a pass the phone had never heard of then looked like a row with no
// fields set, and the gate told a real participant their pass had not been issued.
const valueOf = (r) => (typeof IDBRequest !== "undefined" && r instanceof IDBRequest ? r.result : r);

function tx(db, store, mode, fn) {
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const result = fn(t.objectStore(store));
    t.oncomplete = () => resolve(valueOf(result));
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

// Same hash the server uses, so a scanned token can be matched against the roster without the roster
// ever holding the token itself.
export async function hashToken(token) {
  const bytes = new TextEncoder().encode(String(token));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 16);
}

// The token out of whatever the camera read: a pass link, or the token on its own. Mirrors passTokenOf
// on the server, so the phone and the server agree on what a QR code means.
export function passTokenOf(raw) {
  const text = String(raw || "").trim();
  if (!text || text.length > 300) return null;
  const token = text.includes("/") ? text.split(/[?#]/)[0].replace(/\/+$/, "").split("/").pop() : text;
  return /^[A-Za-z0-9_-]{8,40}$/.test(token) ? token : null;
}

// ---- Roster ----

export async function saveRoster(items, at) {
  const db = await open();
  await tx(db, "roster", "readwrite", (store) => {
    store.clear();
    items.forEach((item) => item.h && store.put(item));
  });
  await tx(db, "meta", "readwrite", (store) => store.put({ key: "rosterAt", value: at || new Date().toISOString(), n: items.length }));
  db.close();
}

export async function rosterInfo() {
  const db = await open();
  const meta = await tx(db, "meta", "readonly", (store) => store.get("rosterAt"));
  const n = await tx(db, "roster", "readonly", (store) => store.count());
  db.close();
  return { at: meta?.value || null, count: n };
}

// Who the scanned pass belongs to, from the copy on the phone. `null` means this phone has never heard
// of that pass, which is not the same as the pass being invalid: the roster may simply be out of date.
export async function findInRoster({ h, regNo }) {
  const db = await open();
  const found = h
    ? await tx(db, "roster", "readonly", (store) => store.get(h))
    : await tx(db, "roster", "readonly", (store) => store.index("regNo").get(String(regNo || "").trim().toUpperCase()));
  db.close();
  return found || null;
}

export async function searchRoster(term) {
  const q = String(term || "").trim().toLowerCase();
  if (q.length < 3) return [];
  const db = await open();
  const all = await tx(db, "roster", "readonly", (store) => store.getAll());
  db.close();
  return all
    .filter((r) => r.fullName?.toLowerCase().includes(q) || r.regNo?.toLowerCase().includes(q))
    .sort((a, b) => a.fullName.localeCompare(b.fullName))
    .slice(0, 12);
}

// Marks the roster copy as arrived, so scanning the same pass twice on this phone is caught even with
// no network at all. The server still has the final say when the queue syncs.
export async function markArrived(h, { at, byName }) {
  if (!h) return;
  const db = await open();
  const row = await tx(db, "roster", "readonly", (store) => store.get(h));
  if (row) {
    row.arrivedAt = at;
    row.arrivedBy = byName;
    await tx(db, "roster", "readwrite", (store) => store.put(row));
  }
  db.close();
}

// ---- Queue ----

const newId = () => `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

export async function enqueue(scan) {
  const row = { id: newId(), at: new Date().toISOString(), tries: 0, ...scan };
  const db = await open();
  await tx(db, "queue", "readwrite", (store) => store.put(row));
  db.close();
  return row;
}

export async function queued() {
  const db = await open();
  const all = await tx(db, "queue", "readonly", (store) => store.getAll());
  db.close();
  return all.sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

export async function queueDepth() {
  const db = await open();
  const n = await tx(db, "queue", "readonly", (store) => store.count());
  db.close();
  return n;
}

export async function dequeue(ids) {
  if (!ids.length) return;
  const db = await open();
  await tx(db, "queue", "readwrite", (store) => ids.forEach((id) => store.delete(id)));
  db.close();
}

// Sends everything waiting, in the order it was scanned, and drops what the server has accounted for.
// `send` is passed in so this file does nothing network-related itself and stays testable.
// Anything the server did not answer for is left in the queue to go again next time.
export async function syncQueue(send) {
  const rows = await queued();
  if (!rows.length) return { sent: 0, rows: [], results: [] };
  const scans = rows.map(({ id, raw, regNo, at }) => ({ id, raw, regNo, at }));
  const { results = [], counts } = await send(scans);
  const answered = new Set(results.map((r) => r.id));
  await dequeue(rows.filter((r) => answered.has(r.id)).map((r) => r.id));
  return { sent: answered.size, rows, results, counts, left: rows.length - answered.size };
}

export async function clearAll() {
  const db = await open();
  await Promise.all([
    tx(db, "roster", "readwrite", (store) => store.clear()),
    tx(db, "queue", "readwrite", (store) => store.clear()),
    tx(db, "meta", "readwrite", (store) => store.clear()),
  ]);
  db.close();
}

// Takes back a scan that has not been sent yet, for a worker who scanned the wrong person while the
// network was down. Once a scan has reached the server, only the server can undo it.
export async function unqueueFor({ h, regNo }) {
  const rows = await queued();
  const match = rows.find((r) => (regNo && String(r.regNo || "").toUpperCase() === String(regNo).toUpperCase()) || (h && r.h === h));
  if (!match) return false;
  await dequeue([match.id]);
  if (match.h || h) {
    const db = await open();
    const row = await tx(db, "roster", "readonly", (store) => store.get(match.h || h));
    if (row) {
      delete row.arrivedAt;
      delete row.arrivedBy;
      await tx(db, "roster", "readwrite", (store) => store.put(row));
    }
    db.close();
  }
  return true;
}
