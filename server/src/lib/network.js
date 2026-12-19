import { execFile } from "node:child_process";
import os from "node:os";
import { promisify } from "node:util";

// Wi-Fi for the desk laptop on the day (see routes/admin.js, /admin/network).
//
// The laptop is the server and the workers' phones reach it over a phone's hotspot. Two phones take
// turns providing that hotspot, so the desk needs to move the laptop from one to the other without
// anyone crouching over the menu bar.
//
// What macOS allows has shrunk. The `airport` tool that used to list the networks in range was removed,
// and reading the SSIDs around you now needs Location Services, which a background process does not
// have. So this does not pretend to scan: it offers the networks this Mac already knows, which is all
// that is needed once both hotspot phones have been joined once by hand.
//
// Only available when DESK_MODE is set, so a hosted deploy can never be asked to change its network.
const run = promisify(execFile);
export const deskMode = process.env.DESK_MODE === "1";

const WIFI = process.env.WIFI_DEVICE || "en0";

// The address the phones type in. Picks the IPv4 of the wifi interface, falling back to any other
// non-loopback address, because the laptop may be on ethernet while its wifi is idle.
export function addresses() {
  const nets = os.networkInterfaces();
  const out = [];
  for (const [name, addrs] of Object.entries(nets)) {
    for (const a of addrs || []) {
      if (a.family === "IPv4" && !a.internal) out.push({ device: name, address: a.address });
    }
  }
  // The wifi interface first: on a hotspot that is the one the phones can reach.
  return out.sort((a, b) => (a.device === WIFI ? -1 : b.device === WIFI ? 1 : 0));
}

async function currentSsid() {
  try {
    const { stdout } = await run("/usr/sbin/networksetup", ["-getairportnetwork", WIFI], { timeout: 5000 });
    const m = /Current Wi-Fi Network:\s*(.+)/.exec(stdout);
    return m ? m[1].trim() : null;
  } catch {
    return null;
  }
}

async function knownNetworks() {
  try {
    const { stdout } = await run("/usr/sbin/networksetup", ["-listpreferredwirelessnetworks", WIFI], { timeout: 5000 });
    return stdout.split("\n").slice(1).map((l) => l.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

export async function networkState() {
  const [ssid, known] = await Promise.all([currentSsid(), knownNetworks()]);
  return { device: WIFI, ssid, known, addresses: addresses() };
}

// Joins a network this Mac already knows, or a new one when a password is given. macOS may still refuse
// without an administrator, in which case the error is passed back rather than swallowed.
export async function joinNetwork(ssid, password) {
  const args = ["-setairportnetwork", WIFI, ssid];
  if (password) args.push(password);
  try {
    const { stdout } = await run("/usr/sbin/networksetup", args, { timeout: 25000 });
    const text = String(stdout).trim();
    // networksetup reports a refusal on stdout with a zero exit code.
    if (/failed|could not|not find/i.test(text)) throw new Error(text);
    return { ok: true, message: text || `Joining ${ssid}…` };
  } catch (err) {
    throw new Error(err.message || `Could not join ${ssid}.`);
  }
}
