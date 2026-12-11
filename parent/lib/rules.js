// Rules changes signed in the browser. A child's device decodes the rules it
// receives, encodes them again the way Swift does, and checks the signature
// over those bytes, so this file must write exactly what Swift's JSONEncoder
// (sorted keys) writes. test/vectors/rules.json holds the proof.

import { toBase64, newID } from "./family.js";

const enc = new TextEncoder();

function swiftString(text) {
  let out = '"';
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (ch === "/") out += "\\/";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (ch === "\b") out += "\\b";
    else if (ch === "\f") out += "\\f";
    else if (code < 0x20) out += "\\u" + code.toString(16).padStart(4, "0");
    else out += ch;
  }
  return out + '"';
}

/** Swift's `.sortedKeys`. Every key Easylock uses is plain ASCII. */
const byKey = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function canonicalJSON(value) {
  if (value === null) return "null";
  if (typeof value === "string") return swiftString(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isInteger(value)) throw new Error("Rules hold whole numbers only");
    return String(value);
  }
  if (Array.isArray(value)) return "[" + value.map(canonicalJSON).join(",") + "]";
  return "{" + Object.keys(value).filter((k) => value[k] !== undefined).sort(byKey)
    .map((k) => swiftString(k) + ":" + canonicalJSON(value[k])).join(",") + "}";
}

// MARK: normalizing, as the Swift initializers do

const clamp = (n, lo, hi) => Math.min(Math.max(Math.trunc(Number(n) || 0), lo), hi);
const minuteOfDay = (m) => ((Math.trunc(m) % 1440) + 1440) % 1440;

function lockWindow(w) {
  return {
    id: w.id || newID(),
    name: String(w.name ?? ""),
    time: { startMinute: minuteOfDay(w.time.startMinute), endMinute: minuteOfDay(w.time.endMinute) },
    weekdays: [...new Set((w.weekdays ?? []).filter((d) => d >= 1 && d <= 7))].sort((a, b) => a - b),
  };
}

function chore(c) {
  const partner = (c.partnerBundleID ?? "").trim();
  return {
    id: c.id || newID(),
    name: [...String(c.name ?? "").trim()].slice(0, 40).join(""),
    minutes: clamp(c.minutes, 1, 120),
    actualTime: c.actualTime === true,
    partnerBundleID: partner || undefined,
  };
}

/**
 * Rules as Swift would hold them after decoding: limits applied, and the
 * optional parts left out when they are off, so devices on older versions
 * (which reject settings with fields they don't know) keep accepting them.
 */
export function normalize(config) {
  const out = {
    childName: String(config.childName ?? ""),
    dailyLimitMinutes: config.dailyLimitMinutes == null ? undefined : Math.trunc(config.dailyLimitMinutes),
    lockWindows: (config.lockWindows ?? []).slice(0, 8).map(lockWindow),
    defaultRequestMinutes: Math.trunc(config.defaultRequestMinutes ?? 30),
    requestLimit: config.requestLimit ?? { period: { lockPeriod: {} }, maxRequests: 1 },
  };
  if (config.messaging) {
    out.messaging = {
      separate: config.messaging.separate !== false,
      lockWindows: (config.messaging.lockWindows ?? []).slice(0, 4).map(lockWindow),
    };
  }
  const p = config.protection;
  if (p && (p.lockClock || p.lockPasscode)) {
    out.protection = { lockClock: p.lockClock === true, lockPasscode: p.lockPasscode === true };
  }
  if (config.chores) {
    out.chores = {
      chores: (config.chores.chores ?? []).slice(0, 12).map(chore),
      maxBalanceMinutes: clamp(config.chores.maxBalanceMinutes ?? 120, 5, 600),
      expiryDays: clamp(config.chores.expiryDays ?? 7, 1, 30),
      maxPerLockMinutes: clamp(config.chores.maxPerLockMinutes ?? 20, 5, 60),
    };
  }
  if (config.requestsByMessage === false) out.requestsByMessage = false;
  if (typeof config.messageTo === "string") out.messageTo = config.messageTo;
  return out;
}

// MARK: signing

async function hmac(keyBytes, bytes) {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes));
}

/** A signed rules change for one child, ready to send. `config` is the canonical text. */
export async function signSettings(family, { id = newID(), targetChildID, config, now = Date.now() }) {
  const issuedAt = Math.floor(now / 1000) * 1000;
  const text = canonicalJSON(normalize(config));
  const payload = `cs1|${id}|${family.familyID}|${targetChildID}|${issuedAt / 1000}|` + text;
  return { id, targetChildID, issuedAt, config: text, signature: toBase64(await hmac(family.secret, enc.encode(payload))) };
}

// MARK: parents' numbers, sealed with the family secret (FamilyPairing.seal)

async function sealingKey(family) {
  const base = await crypto.subtle.importKey("raw", family.secret, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: enc.encode("easylock.private-text.v1") }, base, 256));
}

export async function seal(family, text) {
  const raw = await sealingKey(family);
  const plain = enc.encode(text);
  // The same text always seals to the same value, so unchanged rules compare equal.
  const nonce = (await hmac(raw, plain)).slice(0, 12);
  const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt"]);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, plain));
  const combined = new Uint8Array(12 + sealed.length);
  combined.set(nonce);
  combined.set(sealed, 12);
  return toBase64(combined);
}

/** The text `seal` hid, or null if it wasn't sealed by this family. */
export async function open(family, sealed) {
  try {
    const data = Uint8Array.from(atob(sealed), (c) => c.charCodeAt(0));
    const key = await crypto.subtle.importKey("raw", await sealingKey(family), "AES-GCM", false, ["decrypt"]);
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: data.slice(0, 12) }, key, data.slice(12));
    return new TextDecoder().decode(plain);
  } catch {
    return null;
  }
}
