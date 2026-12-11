// The family code and signatures, matching FamilyPairing.swift and
// TimeResponse.signingPayload byte for byte. Children's devices check these
// signatures; the server never sees the secret.

const enc = new TextEncoder();

function fromBase64URL(text) {
  let b64 = text.replace(/-/g, "+").replace(/_/g, "/");
  while (b64.length % 4) b64 += "=";
  const bin = atob(b64);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

export function toBase64(bytes) {
  let bin = "";
  for (const b of new Uint8Array(bytes)) bin += String.fromCharCode(b);
  return btoa(bin);
}

function uuidString(bytes) {
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Swift's UUID().uuidString: upper case. */
export const newID = () => crypto.randomUUID().toUpperCase();

/** Parses "SP1-…" into { familyID, secret }, or null. */
export function parseCode(code) {
  const trimmed = (code ?? "").trim();
  if (!trimmed.startsWith("SP1-")) return null;
  let data;
  try {
    data = fromBase64URL(trimmed.slice(4));
  } catch {
    return null;
  }
  if (data.length !== 48) return null;
  return { familyID: uuidString(data.slice(0, 16)), secret: data.slice(16), code: trimmed };
}

/** The exact text a child's device verifies (TimeResponse.signingPayload). */
export function responsePayload(r) {
  const opened = r.decision === "openedGroup";
  const fields = [
    opened ? "v3" : r.targetChildID == null ? "v1" : "v2",
    r.id,
    r.familyID,
    r.requestID ?? "-",
    r.targetDeviceID ?? "*",
  ];
  if (r.targetChildID != null) fields.push(r.targetChildID);
  fields.push(r.decision, String(r.minutes), String(Math.trunc(r.issuedAt / 1000)));
  if (opened) fields.push(r.note ?? "");
  return fields.join("|");
}

async function hmac(secret, text) {
  const key = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(text)));
}

/** Adds the base64 signature to a response. issuedAt is in milliseconds. */
export async function signResponse(family, response) {
  return { ...response, signature: toBase64(await hmac(family.secret, responsePayload(response))) };
}

/**
 * A parent's answer or action, as Answering.response builds it on the iPhone.
 * `request` is the request answered, or null for an action on a child.
 */
export function makeResponse(family, { request = null, decision, minutes, targetChildID = null,
                                       issuedBy = "", note = "", now = Date.now() }) {
  const childless = !request?.childID;
  const chore = request?.kind === "chore";
  return {
    id: newID(),
    familyID: family.familyID,
    requestID: request?.id ?? null,
    // An answer follows the child, so every device unlocks; a chore is
    // credited only on the device that asked. Old requests carry no child.
    targetDeviceID: request && (childless || chore) ? request.deviceID : null,
    targetChildID: request ? (childless || chore ? null : request.childID) : targetChildID,
    decision,
    minutes,
    // Whole seconds: the device signs Int64(seconds), so no rounding question.
    issuedAt: Math.floor(now / 1000) * 1000,
    issuedBy: issuedBy.slice(0, 40),
    note,
  };
}
