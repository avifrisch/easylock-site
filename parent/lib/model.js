// Turns the records the Worker returns into what the parent screen shows,
// following ChildSummary, AppModel.loadRequests and LockPolicy.pauseEnd.

const APPLE_EPOCH = 978307200; // JSONEncoder's default dates count from 2001.
export const MAX_AGE_MS = 12 * 60 * 60 * 1000;
export const MAX_LOCK_MINUTES = 24 * 60;
const MORNING_HOUR = 7;

const appleDate = (v) => (typeof v === "number" ? new Date((v + APPLE_EPOCH) * 1000) : null);
const parse = (text, fallback) => {
  try { return text ? JSON.parse(text) : fallback; } catch { return fallback; }
};

export function device(record) {
  const live = parse(record.liveState, null);
  return {
    deviceID: record.id,
    childID: record.childID ?? "",
    childName: record.childName ?? "",
    deviceName: record.deviceName ?? "",
    lastSeen: new Date(record.lastSeen ?? 0),
    config: parse(record.config, {}),
    appGroups: parse(record.appGroups, []),
    events: parse(record.events, []),
    battery: typeof record.batteryLevel === "number"
      ? { level: record.batteryLevel, state: record.batteryState ?? "unplugged" } : null,
    live: live && {
      grantExpiry: appleDate(live.grantExpiry),
      lockExpiry: appleDate(live.lockExpiry),
      lastResponseID: live.lastResponseID ?? null,
      makeUpBalance: live.makeUpBalance ?? null,
    },
  };
}

export function children(deviceRecords) {
  const groups = new Map();
  for (const d of deviceRecords.map(device)) {
    if (!d.childID) continue;
    if (!groups.has(d.childID)) groups.set(d.childID, []);
    groups.get(d.childID).push(d);
  }
  return [...groups.entries()].map(([id, devices]) => {
    devices.sort((a, b) => b.lastSeen - a.lastSeen);
    const name = devices.map((d) => d.childName).find((n) => n) ?? `Child ${id.slice(-4)}`;
    return { id, name, devices, lastSeen: devices[0].lastSeen, config: devices[0].config };
  }).sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
}

export function pendingRequests(requests, responses, now = Date.now()) {
  const answered = new Set(responses.map((r) => r.requestID).filter(Boolean));
  return requests
    .filter((r) => !answered.has(r.id) && r.createdAt > now - MAX_AGE_MS)
    .sort((a, b) => b.createdAt - a.createdAt);
}

// MARK: lock times

const minuteOfDay = (d) => d.getHours() * 60 + d.getMinutes();
const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, d.getHours(), d.getMinutes());
const atMinute = (day, minute) => new Date(day.getFullYear(), day.getMonth(), day.getDate(), 0, minute);
const weekday = (d) => d.getDay() + 1; // Swift: 1 = Sunday

function windowContains(w, date) {
  const { startMinute: s, endMinute: e } = w.time;
  if (s === e) return false;
  const m = minuteOfDay(date);
  const inside = s < e ? m >= s && m < e : m >= s || m < e;
  if (!inside) return false;
  const days = w.weekdays ?? [];
  if (days.length === 0 || days.length === 7) return true;
  return days.includes(weekday(sessionDay(w, date)));
}

function sessionDay(w, date) {
  const { startMinute: s, endMinute: e } = w.time;
  return s > e && minuteOfDay(date) < e ? addDays(date, -1) : date;
}

function sessionEnd(w, day) {
  const overnight = w.time.startMinute > w.time.endMinute;
  return atMinute(addDays(startOfDay(day), overnight ? 1 : 0), w.time.endMinute);
}

export function activeLockWindow(config, now) {
  return (config.lockWindows ?? []).find((w) => windowContains(w, now)) ?? null;
}

/** When a pause started now ends: the end of the current or next lock time, else 7 AM. */
export function pauseEnd(config, now = new Date()) {
  const active = activeLockWindow(config, now);
  if (active) {
    const end = sessionEnd(active, sessionDay(active, now));
    if (end > now) return { end, window: active };
  }
  const today = startOfDay(now);
  const upcoming = (config.lockWindows ?? [])
    .filter((w) => w.time.startMinute !== w.time.endMinute)
    .filter((w) => { const d = w.weekdays ?? []; return d.length === 0 || d.length === 7 || d.includes(weekday(today)); })
    .map((w) => ({ start: atMinute(today, w.time.startMinute), w }))
    .filter((x) => x.start > now)
    .sort((a, b) => a.start - b.start);
  if (upcoming.length) return { end: sessionEnd(upcoming[0].w, today), window: upcoming[0].w };
  const thisMorning = new Date(today.getFullYear(), today.getMonth(), today.getDate(), MORNING_HOUR);
  return { end: thisMorning > now ? thisMorning : addDays(thisMorning, 1), window: null };
}

export function pauseMinutes(end, now = new Date()) {
  return Math.min(Math.max(Math.ceil((end - now) / 60000), 1), MAX_LOCK_MINUTES);
}

/**
 * A pause in effect for a child, from the family's answers rather than one
 * phone's memory: the newest action that reaches the child decides.
 */
function newestReaching(childID, responses) {
  return responses
    .filter((r) => !["denied", "openedGroup", "choreCredited"].includes(r.decision))
    .filter((r) => r.targetChildID === childID || (r.targetChildID == null && r.targetDeviceID == null))
    .sort((a, b) => b.issuedAt - a.issuedAt)[0] ?? null;
}

export function activePause(childID, responses, now = Date.now()) {
  const newest = newestReaching(childID, responses);
  if (!newest || newest.decision !== "locked" || newest.note !== "pause") return null;
  const until = newest.issuedAt + newest.minutes * 60000;
  return until > now ? new Date(until) : null;
}

/** One line about where a child stands now. */
export function status(child, responses, now = new Date()) {
  const latest = (pick) => child.devices.map((d) => d.live?.[pick]).filter((d) => d && d > now)
    .sort((a, b) => b - a)[0] ?? null;
  const paused = activePause(child.id, responses, now.getTime());
  if (paused) return { kind: "paused", text: `Paused until ${time(paused)}`, until: paused };
  // Sent since the device last reported: show what it will do, as the
  // iPhone's receipt does, until the device confirms.
  const sent = newestReaching(child.id, responses);
  if (sent && child.devices.every((d) => d.live?.lastResponseID !== sent.id)
      && sent.issuedAt > Math.max(...child.devices.map((d) => d.lastSeen.getTime()))) {
    const until = new Date(sent.issuedAt + sent.minutes * 60000);
    if (sent.decision === "locked" && until > now) return { kind: "locked", text: `Locked until ${time(until)} (sent)`, until };
    if (sent.decision === "lockedUntilMorning") return { kind: "locked", text: "Locked until morning (sent)" };
    if (sent.decision === "approved" && until > now) return { kind: "extra", text: `Extra time until ${time(until)} (sent)`, until };
    if (sent.decision === "unlocked") {
      const window = activeLockWindow(child.config, now);
      if (!window) return { kind: "open", text: "Back to the schedule (sent)" };
    }
  }
  const lock = latest("lockExpiry");
  if (lock) return { kind: "locked", text: `Locked until ${time(lock)}`, until: lock };
  const grant = latest("grantExpiry");
  if (grant) return { kind: "extra", text: `Extra time until ${time(grant)}`, until: grant };
  const window = activeLockWindow(child.config, now);
  if (window) {
    const end = sessionEnd(window, sessionDay(window, now));
    return { kind: "schedule", text: `${window.name || "Lock time"} until ${time(end)}`, until: end };
  }
  const limit = child.config.dailyLimitMinutes;
  return { kind: "open", text: limit ? `Daily limit ${amount(limit)}` : "No daily limit" };
}

export function time(date) {
  return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

export function amount(minutes) {
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60), m = minutes % 60;
  return m ? `${h} hr ${m} min` : `${h} hr`;
}

export function ago(date, now = new Date()) {
  const minutes = Math.round((now - date) / 60000);
  if (minutes < 2) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} hr ago`;
  return date.toLocaleDateString([], { month: "short", day: "numeric" });
}

// MARK: app groups

export const UNTIL_CLOSED_MINUTES = 7 * 24 * 60;
const groupKey = (name) => name.trim().toLowerCase();
export const groupNote = (name) => "group:" + name.trim();
const groupFromNote = (note) => (note?.startsWith("group:") ? note.slice(6) : null);

/** Group names across a child's devices, each once, in the order first seen. */
export function appGroups(child) {
  const seen = new Set();
  return child.devices.flatMap((d) => d.appGroups).filter((n) => {
    const k = groupKey(n);
    return seen.has(k) ? false : (seen.add(k), true);
  });
}

/** When a group a parent opened closes again, or null if it isn't open. */
export function groupOpenUntil(childID, name, responses, now = Date.now()) {
  let until = 0;
  const mine = responses
    .filter((r) => r.decision === "openedGroup" && r.targetChildID === childID
      && groupKey(groupFromNote(r.note) ?? "") === groupKey(name))
    .sort((a, b) => a.issuedAt - b.issuedAt);
  for (const r of mine) {
    // Closing sends 0 minutes; opening again keeps whichever end is later.
    until = r.minutes === 0 ? 0 : Math.max(until > r.issuedAt ? until : 0, r.issuedAt + r.minutes * 60000);
  }
  return until > now ? new Date(until) : null;
}

export const groupPhrase = (minutes) =>
  minutes >= UNTIL_CLOSED_MINUTES ? "until a parent closes it" : `for ${amount(minutes)}`;

// MARK: history

/** What iCloud holds (about a week), newest first, as ChildHistory.entries builds it. */
export function history(data, kids) {
  const childOfDevice = new Map(kids.flatMap((k) => k.devices.map((d) => [d.deviceID, k.id])));
  const requestByID = new Map(data.requests.map((r) => [r.id, r]));
  const childOf = (r) => r.childID || childOfDevice.get(r.deviceID) || "";
  const entries = data.requests.map((r) => ({
    id: r.id, childID: childOf(r), at: new Date(r.createdAt),
    text: r.kind === "chore" ? `Finished ${r.choreName || "a chore"} (${amount(r.minutes)})`
      : `Asked for ${amount(r.minutes)} more`,
  }));
  for (const r of data.responses) {
    const request = r.requestID ? requestByID.get(r.requestID) : null;
    const childID = r.targetChildID ?? (request ? childOf(request) : null)
      ?? (r.targetDeviceID ? childOfDevice.get(r.targetDeviceID) : null) ?? "";
    const who = r.issuedBy || "A parent";
    const everyone = !childID;
    const amt = amount(r.minutes);
    const group = groupFromNote(r.note) ?? "some apps";
    const text = {
      approved: r.requestID ? `${who} said yes: ${amt}` : `${who} gave ${everyone ? "everyone " : ""}${amt}`,
      denied: `${who} said no`,
      locked: r.note === "pause" ? `${who} paused until ${time(new Date(r.issuedAt + r.minutes * 60000))}`
        : `${who} locked ${everyone ? "everyone " : ""}for ${amt}`,
      lockedUntilMorning: `${who} locked ${everyone ? "everyone " : ""}for the rest of today`,
      unlocked: `${who} ended the lock${everyone ? " for everyone" : ""}`,
      openedGroup: r.minutes === 0 ? `${who} closed ${group}` : `${who} opened ${group} ${groupPhrase(r.minutes)}`,
      choreCredited: `${who} credited ${amt} make-up time${request?.choreName ? ` for ${request.choreName}` : ""}`,
    }[r.decision];
    if (text) entries.push({ id: r.id, childID, at: new Date(r.issuedAt), text });
  }
  for (const kid of kids) {
    for (const d of kid.devices) {
      for (const e of d.events) {
        const amt = amount(e.minutes ?? 0);
        const text = {
          pinUnlock: `Unlocked with the parent PIN for ${amt}`,
          pinEndedTime: "Extra time ended with the parent PIN",
          pinEndedLock: "Lock ended with the parent PIN",
          pinOpenedGroup: `Opened ${e.name ?? "some apps"} with the parent PIN ${groupPhrase(e.minutes ?? 0)}`,
          partnerCredited: `${e.name ?? "A partner app"}: +${amt} make-up time`,
          usedMakeUp: `Used ${amt} make-up time`,
          pinLockedOut: `Too many wrong tries at the parent PIN; it locked for ${amt}`,
        }[e.kind];
        if (text) entries.push({ id: e.id, childID: kid.id, at: appleDate(e.at) ?? new Date(0), text });
      }
    }
  }
  return entries.sort((a, b) => b.at - a.at);
}

export function dayTitle(date, now = new Date()) {
  const days = Math.round((startOfDay(now) - startOfDay(date)) / 86400000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  return date.toLocaleDateString([], { weekday: "long", month: "short", day: "numeric" });
}
