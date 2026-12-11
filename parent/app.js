import { parseCode, makeResponse, signResponse } from "./lib/family.js";
import { children, pendingRequests, pauseEnd, pauseMinutes, status, time, amount, ago,
         appGroups, groupOpenUntil, groupNote, groupPhrase, UNTIL_CLOSED_MINUTES,
         history, dayTitle } from "./lib/model.js";
import { signSettings, canonicalJSON, normalize, seal, open } from "./lib/rules.js";
import { newID } from "./lib/family.js";

// The published site talks to real families; anywhere else (local testing)
// uses the server on iCloud's development database.
const SERVER = location.hostname.endsWith("github.io")
  ? "https://easylock-web-production.easylock-web-worker.workers.dev"
  : "https://easylock-web.easylock-web-worker.workers.dev";
const GRANTS = [15, 30, 60, 120];
const POLL_MS = 15000;

const state = {
  family: null,
  parentName: localStorage.getItem("parentName") ?? "",
  data: null,
  error: null,
  busy: false,
  // Sent actions waiting for a device to say it applied them: id -> {text, childID}
  waiting: new Map(),
  // Rules sent and not yet confirmed by every device: childID -> {id, config}
  pendingRules: new Map(),
};

// MARK: tiny DOM helper

function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid);
  return el;
}

let toastTimer;
function toast(text) {
  const el = document.getElementById("toast");
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 5000);
}

// MARK: server

async function load() {
  try {
    const res = await fetch(`${SERVER}/v1/family/${state.family.familyID}`, { cache: "no-store" });
    if (res.status === 429) return; // keep what's shown; the next poll catches up
    if (!res.ok) throw new Error(`server ${res.status}`);
    const data = await res.json();
    data.requests.forEach((r) => { r.createdAt = Number(r.createdAt); });
    data.responses.forEach((r) => { r.issuedAt = Number(r.issuedAt); });
    state.data = data;
    state.error = null;
    confirmApplied();
  } catch (e) {
    state.error = "Can't reach Easylock right now. Check the internet connection.";
  }
  if (!showSettings && !rulesDraft) render(); // don't wipe what's being typed
}

async function send(options, describe) {
  if (state.busy) return;
  if (state.data?.access === "view") { toast("Start your free trial in Easylock on an iPhone to answer from the web."); return; }
  state.busy = true;
  render();
  try {
    const response = await signResponse(state.family,
      makeResponse(state.family, { ...options, issuedBy: state.parentName }));
    const res = await fetch(`${SERVER}/v1/family/${state.family.familyID}/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(response),
    });
    if (res.status === 403) { toast("Start your free trial in Easylock on an iPhone to answer from the web."); return; }
    if (!res.ok) throw new Error(`server ${res.status}`);
    state.waiting.set(response.id, { text: describe, childID: response.targetChildID });
    toast(`${describe}. Waiting for the device…`);
    state.data?.responses.push(response);
    pollSoon();
  } catch {
    toast("Couldn't send. Check the internet connection and try again.");
  } finally {
    state.busy = false;
    render();
  }
}

function confirmRules() {
  for (const [childID, sent] of state.pendingRules) {
    const mine = state.data.devices.filter((d) => d.childID === childID);
    if (mine.length && mine.every((d) => d.appliedSettingsID === sent.id || d.config === sent.config)) {
      state.pendingRules.delete(childID);
      toast("The new rules are on the device.");
    }
  }
}

function confirmApplied() {
  confirmRules();
  const applied = new Set(state.data.devices.map((d) => {
    try { return JSON.parse(d.liveState ?? "null")?.lastResponseID; } catch { return null; }
  }).filter(Boolean));
  for (const [id, info] of state.waiting) {
    if (applied.has(id)) {
      toast(`${info.text}. The device has it.`);
      state.waiting.delete(id);
    }
  }
}

let pollTimer;
function schedulePoll(ms = POLL_MS) {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(async () => { if (!document.hidden) await load(); schedulePoll(); }, ms);
}
function pollSoon() { schedulePoll(4000); }
document.addEventListener("visibilitychange", () => { if (!document.hidden && state.family) { load(); schedulePoll(); } });

// MARK: screens

function linkScreen() {
  const code = h("textarea", { rows: 3, placeholder: "SP1-…", autocomplete: "off", spellcheck: "false" });
  const name = h("input", { value: state.parentName, placeholder: "Mom, Dad…", maxlength: 40 });
  const error = h("p", { class: "error", hidden: true });
  return h("div", {},
    h("div", { class: "card" },
      h("p", { class: "title" }, "Link this browser to your family"),
      h("p", { class: "muted small" },
        "On a parent's iPhone, open Easylock, tap the menu (…) and Family code, and copy it. Paste it here. ",
        "The code stays in this browser and is never sent to the server."),
      h("label", {}, "Family code"), code,
      h("label", {}, "Your name, shown to your children"), name,
      error,
      h("p", {}, h("button", { class: "solid", onclick: () => {
        const family = parseCode(code.value);
        if (!family) { error.textContent = "That isn't an Easylock family code."; error.hidden = false; return; }
        link(family, name.value.trim());
      } }, "Link"))));
}

function link(family, parentName) {
  localStorage.setItem("familyCode", family.code);
  localStorage.setItem("parentName", parentName);
  state.family = family;
  state.parentName = parentName;
  load();
  schedulePoll();
}

function settingsScreen() {
  const name = h("input", { value: state.parentName, maxlength: 40 });
  return h("div", {},
    h("div", { class: "card" },
      h("label", {}, "Your name, shown to your children"), name,
      h("p", {}, h("button", { class: "solid", onclick: () => {
        state.parentName = name.value.trim();
        localStorage.setItem("parentName", state.parentName);
        showSettings = false; render();
      } }, "Save"))),
    h("div", { class: "card" },
      h("p", { class: "title" }, "Unlink this browser"),
      h("p", { class: "muted small" }, "Removes the family code from this browser. Your children's devices aren't changed."),
      h("button", { class: "no", onclick: () => {
        if (!confirm("Unlink this browser from your family?")) return;
        localStorage.removeItem("familyCode");
        state.family = null; state.data = null; showSettings = false;
        clearTimeout(pollTimer); render();
      } }, "Unlink")),
    h("p", {}, h("button", { class: "plain", onclick: () => { showSettings = false; render(); } }, "‹ Back")));
}

function requestCard(r) {
  const name = r.childName || "Your child";
  const chore = r.kind === "chore";
  const answer = (decision, minutes, text) => send({ request: r, decision, minutes }, text);
  return h("div", { class: "card" },
    h("div", { class: "row between" },
      h("span", { class: "title" }, chore
        ? `${name} finished ${r.choreName || "a chore"}`
        : `${name} wants ${amount(r.minutes)} more`),
      h("span", { class: "muted small" }, ago(new Date(r.createdAt)))),
    h("p", { class: "muted small" }, chore
      ? `Credit ${amount(r.minutes)} of make-up time${r.deviceName ? ` on ${r.deviceName}` : ""}.`
      : r.deviceName ? `On ${r.deviceName}` : ""),
    chore
      ? h("div", { class: "row" },
          h("button", { class: "solid give", disabled: state.busy,
            onclick: () => answer("choreCredited", Math.min(r.minutes, 120), `Credited ${name} ${amount(r.minutes)}`) },
            `Credit ${amount(r.minutes)}`),
          h("button", { class: "no", disabled: state.busy, onclick: () => answer("denied", 0, "Said not now") }, "Not now"))
      : h("div", { class: "row" },
          h("button", { class: "solid give", disabled: state.busy,
            onclick: () => answer("approved", r.minutes, `Gave ${name} ${amount(r.minutes)}`) },
            `Yes, ${amount(r.minutes)}`),
          ...GRANTS.filter((m) => m !== r.minutes).map((m) =>
            h("button", { class: "give", disabled: state.busy,
              onclick: () => answer("approved", m, `Gave ${name} ${amount(m)}`) }, amount(m))),
          h("button", { class: "no", disabled: state.busy, onclick: () => answer("denied", 0, "Said not now") }, "Not now")));
}

function childCard(child, responses) {
  const now = new Date();
  const s = status(child, responses, now);
  const act = (decision, minutes, text, note = "") =>
    send({ decision, minutes, targetChildID: child.id, note }, text);
  const pause = pauseEnd(child.config, now);
  const battery = child.devices.find((d) => d.battery)?.battery;
  const waiting = [...state.waiting.values()].some((w) => w.childID === child.id);
  return h("div", { class: "card" },
    h("div", { class: "row between" },
      h("span", { class: "title" }, child.name),
      h("span", { class: "muted small" },
        `Seen ${ago(child.lastSeen, now)}`,
        battery ? ` · ${Math.round(battery.level * 100)}%${battery.state === "charging" ? " charging" : ""}` : "")),
    h("p", { class: `status ${s.kind}` }, s.text, waiting ? h("span", { class: "pill" }, " waiting for device") : null),
    h("div", { class: "row" },
      ...GRANTS.map((m) => h("button", { class: "give", disabled: state.busy,
        onclick: () => act("approved", m, `Gave ${child.name} ${amount(m)}`) }, `+${amount(m)}`))),
    h("div", { class: "row", style: "margin-top:8px" },
      s.kind === "paused"
        ? h("button", { class: "solid pause", disabled: state.busy,
            onclick: () => act("unlocked", 0, `Resumed ${child.name}`) }, "Resume")
        : h("button", { class: "pause", disabled: state.busy,
            onclick: () => act("locked", pauseMinutes(pause.end, now), `Paused ${child.name} until ${time(pause.end)}`, "pause") },
            `Pause until ${time(pause.end)}`),
      h("button", { class: "lock", disabled: state.busy,
        onclick: () => act("lockedUntilMorning", 0, `Locked ${child.name} until morning`) }, "Lock until morning"),
      h("button", { class: "lock", disabled: state.busy,
        onclick: () => act("locked", 60, `Locked ${child.name} for 1 hr`) }, "Lock 1 hr"),
      (s.kind === "locked" || s.kind === "paused" || s.kind === "extra")
        ? h("button", { disabled: state.busy, onclick: () => act("unlocked", 0, `Back to the schedule for ${child.name}`) },
            "Back to schedule")
        : null),
    groupsSection(child, responses, act),
    h("div", { class: "row", style: "margin-top:8px" },
      h("button", { class: "plain", onclick: () => openRules(child) }, "Rules ›"),
      h("button", { class: "plain", onclick: () => { historyFor = child.id; render(); } }, "History ›"),
      state.pendingRules.has(child.id) ? h("span", { class: "pill" }, "new rules waiting for device") : null),
    h("details", {},
      h("summary", {}, `${child.devices.length} device${child.devices.length === 1 ? "" : "s"}`),
      ...child.devices.map((d) => h("p", { class: "small muted" },
        `${d.deviceName || "Device"} · seen ${ago(d.lastSeen, now)}`))));
}

function groupsSection(child, responses, act) {
  const names = appGroups(child);
  if (!names.length) return null;
  return h("div", { style: "margin-top:12px" },
    h("div", { class: "muted small" }, "App groups"),
    ...names.map((name) => {
      const until = groupOpenUntil(child.id, name, responses);
      const open = (minutes) => act("openedGroup", minutes, `Opened ${name} ${groupPhrase(minutes)}`, groupNote(name));
      return h("div", { class: "row between", style: "margin-top:6px" },
        h("span", {}, name, until ? h("span", { class: "pill", style: "margin-left:6px" },
          until - Date.now() > 2 * 24 * 3600_000 ? "open" : `open until ${time(until)}`) : null),
        h("span", { class: "row" },
          until ? h("button", { class: "no", disabled: state.busy,
            onclick: () => act("openedGroup", 0, `Closed ${name}`, groupNote(name)) }, "Close") : null,
          ...[30, 60].map((m) => h("button", { class: "give", disabled: state.busy, onclick: () => open(m) }, amount(m))),
          h("button", { class: "give", disabled: state.busy, onclick: () => open(UNTIL_CLOSED_MINUTES) }, "Until I close it")));
    }));
}

function historyScreen(childID) {
  const kids = children(state.data.devices);
  const child = kids.find((k) => k.id === childID);
  // Actions for everyone belong in every child's history.
  const entries = history(state.data, kids).filter((e) => e.childID === childID || e.childID === "");
  const days = new Map();
  for (const e of entries) {
    const title = dayTitle(e.at);
    if (!days.has(title)) days.set(title, []);
    days.get(title).push(e);
  }
  return h("div", {},
    h("p", {}, h("button", { class: "plain", onclick: () => { historyFor = null; render(); } }, "‹ Back")),
    h("h2", {}, `${child?.name ?? "Child"}: history`),
    h("p", { class: "muted small" }, "What iCloud still holds, usually about a week. The Easylock app on an iPhone keeps 90 days."),
    entries.length ? [...days.entries()].map(([title, list]) => h("div", { class: "card" },
      h("div", { class: "title" }, title),
      ...list.map((e) => h("div", { class: "row between", style: "margin-top:8px" },
        h("span", {}, e.text), h("span", { class: "muted small" }, time(e.at))))))
      : h("p", { class: "muted" }, "Nothing yet."));
}

// MARK: rules

const DAYS = ["S", "M", "T", "W", "T", "F", "S"];
const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const minutesOf = (text) => { const [h, m] = (text || "0:0").split(":").map(Number); return h * 60 + m; };

let rulesDraft = null; // { child, config, numbers, numbersChanged, error }

async function openRules(child) {
  // Start from what the child has, or is about to get.
  const base = state.pendingRules.get(child.id)?.config ?? canonicalJSON(normalize(child.config));
  const config = JSON.parse(base);
  const numbers = typeof config.messageTo === "string" ? (await open(state.family, config.messageTo)) ?? "" : "";
  rulesDraft = { child, config, original: base, numbers, numbersChanged: false, error: null };
  render();
}

function windowsEditor(list, max, redraw) {
  return h("div", {},
    ...list.map((w, i) => h("div", { class: "card", style: "background:var(--bg)" },
      h("div", { class: "row" },
        h("input", { value: w.name, placeholder: "Name, e.g. Bedtime", maxlength: 40, style: "flex:1;min-width:140px",
          oninput: (e) => { w.name = e.target.value; } }),
        h("button", { class: "no", onclick: () => { list.splice(i, 1); redraw(); } }, "Remove")),
      h("div", { class: "row", style: "margin-top:8px" },
        h("input", { type: "time", value: hhmm(w.time.startMinute), style: "width:auto",
          onchange: (e) => { w.time.startMinute = minutesOf(e.target.value); } }),
        h("span", {}, "to"),
        h("input", { type: "time", value: hhmm(w.time.endMinute), style: "width:auto",
          onchange: (e) => { w.time.endMinute = minutesOf(e.target.value); } })),
      h("div", { class: "row", style: "margin-top:8px" },
        ...DAYS.map((label, d) => {
          const on = w.weekdays.length === 0 || w.weekdays.includes(d + 1);
          return h("button", { class: on ? "solid" : "", style: "padding:6px 11px", "aria-pressed": String(on),
            onclick: () => {
              const all = w.weekdays.length === 0 ? [1, 2, 3, 4, 5, 6, 7] : w.weekdays;
              const next = on ? all.filter((x) => x !== d + 1) : [...all, d + 1];
              if (next.length === 0) return; // a lock time needs at least one day
              w.weekdays = next.length === 7 ? [] : next;
              redraw();
            } }, label);
        })))),
    list.length < max ? h("button", { onclick: () => {
      list.push({ id: newID(), name: "", time: { startMinute: 21 * 60, endMinute: 7 * 60 }, weekdays: [] });
      redraw();
    } }, "Add a lock time") : null);
}

function check(label, checked, onchange) {
  const box = h("input", { type: "checkbox", style: "width:auto;margin-right:8px", onchange: (e) => onchange(e.target.checked) });
  box.checked = checked;
  return h("label", { style: "font-weight:400" }, box, label);
}

function select(options, value, onchange) {
  const el = h("select", { style: "font:inherit;padding:8px;border-radius:10px", onchange: (e) => onchange(e.target.value) },
    ...options.map(([v, text]) => h("option", { value: v }, text)));
  el.value = String(value);
  return el;
}

function rulesScreen() {
  const d = rulesDraft, c = d.config;
  const redraw = () => render();
  const limit = c.requestLimit;
  const period = Object.keys(limit.period)[0];
  const setPeriod = (p) => {
    limit.period = p === "hours" ? { hours: { _0: 4 } } : { [p]: {} };
    if (p !== "day" && p !== "hours") limit.maxRequests = 1;
    redraw();
  };
  const chores = c.chores?.chores ?? [];
  return h("div", {},
    h("p", {}, h("button", { class: "plain", onclick: () => { rulesDraft = null; render(); } }, "‹ Cancel")),
    h("h2", {}, `${d.child.name}: rules`),
    h("p", { class: "muted small" }, "Which apps are limited is chosen on the child's device; Apple doesn't allow that from the web."),

    h("div", { class: "card" },
      h("div", { class: "title" }, "Daily limit"),
      check("Limit time on limited apps each day", c.dailyLimitMinutes != null, (on) => {
        if (on) c.dailyLimitMinutes = 120; else delete c.dailyLimitMinutes;
        redraw();
      }),
      c.dailyLimitMinutes != null ? h("div", { class: "row" },
        h("input", { type: "number", min: 5, max: 1440, step: 5, value: c.dailyLimitMinutes, style: "width:110px",
          onchange: (e) => { c.dailyLimitMinutes = Math.min(Math.max(Number(e.target.value) || 5, 5), 1440); } }),
        h("span", {}, "minutes a day")) : null),

    h("div", { class: "card" },
      h("div", { class: "title" }, "Lock times"),
      h("p", { class: "muted small" }, "Limited apps lock during these times. An overnight time belongs to the day it starts."),
      windowsEditor(c.lockWindows, 8, redraw)),

    h("div", { class: "card" },
      h("div", { class: "title" }, "Asking for more time"),
      h("div", { class: "row" }, h("span", {}, "The Ask button asks for"),
        select([[15, "15 min"], [30, "30 min"], [60, "1 hr"]].concat(
          [15, 30, 60].includes(c.defaultRequestMinutes) ? [] : [[c.defaultRequestMinutes, amount(c.defaultRequestMinutes)]]),
          c.defaultRequestMinutes, (v) => { c.defaultRequestMinutes = Number(v); })),
      h("div", { class: "row", style: "margin-top:8px" }, h("span", {}, "Your child may ask"),
        select([["lockPeriod", "once each time apps lock"], ["day", "a few times a day"], ["hours", "every few hours"],
                ["unlimited", "as often as they like"], ["never", "never"]], period, setPeriod)),
      period === "day" ? h("div", { class: "row", style: "margin-top:8px" },
        select([1, 2, 3, 4, 5].map((n) => [n, `${n} time${n === 1 ? "" : "s"} a day`]), limit.maxRequests,
          (v) => { limit.maxRequests = Number(v); })) : null,
      period === "hours" ? h("div", { class: "row", style: "margin-top:8px" },
        select([1, 2, 3, 4, 6, 8, 12].map((n) => [n, `once every ${n} hour${n === 1 ? "" : "s"}`]), limit.period.hours._0,
          (v) => { limit.period.hours._0 = Number(v); })) : null),

    h("div", { class: "card" },
      h("div", { class: "title" }, "Requests by text message"),
      check("Requests can also be sent to parents as a text", c.requestsByMessage !== false, (on) => {
        if (on) delete c.requestsByMessage; else c.requestsByMessage = false;
      }),
      h("label", {}, "Parents' numbers or emails, separated by commas"),
      h("input", { value: d.numbers, placeholder: typeof c.messageTo === "string" ? "" : "Set on the child's device",
        oninput: (e) => { d.numbers = e.target.value; d.numbersChanged = true; } }),
      h("p", { class: "muted small" }, "Needs Easylock 1.14 or later on the child's device. The numbers are scrambled with your family code before they leave this browser.")),

    h("div", { class: "card" },
      h("div", { class: "title" }, "Messaging apps"),
      check("Messaging apps stay open when other apps lock, with their own lock times", c.messaging?.separate === true, (on) => {
        if (on) c.messaging = { separate: true, lockWindows: c.messaging?.lockWindows ?? [] };
        else if (c.messaging) c.messaging.separate = false;
        redraw();
      }),
      c.messaging?.separate ? windowsEditor(c.messaging.lockWindows, 4, redraw) : null),

    h("div", { class: "card" },
      h("div", { class: "title" }, "Chores and make-up time"),
      ...chores.map((ch, i) => h("div", { class: "row", style: "margin-top:8px" },
        h("input", { value: ch.name, maxlength: 40, placeholder: "Chore", style: "flex:1;min-width:120px",
          disabled: !!ch.partnerBundleID, oninput: (e) => { ch.name = e.target.value; } }),
        h("input", { type: "number", min: 1, max: 120, value: ch.minutes, style: "width:80px",
          onchange: (e) => { ch.minutes = Number(e.target.value) || 1; } }),
        h("span", { class: "small muted" }, "min"),
        h("button", { class: "no", onclick: () => { chores.splice(i, 1); if (!chores.length) delete c.chores; redraw(); } }, "Remove"))),
      chores.length < 12 ? h("p", {}, h("button", { onclick: () => {
        c.chores ??= { chores: [], maxBalanceMinutes: 120, expiryDays: 7, maxPerLockMinutes: 20 };
        c.chores.chores.push({ id: newID(), name: "", minutes: 15, actualTime: false });
        redraw();
      } }, "Add a chore")) : null,
      c.chores ? h("div", { class: "row" }, h("span", {}, "Most make-up time each time apps lock"),
        select([10, 15, 20, 30].concat([10, 15, 20, 30].includes(c.chores.maxPerLockMinutes) ? [] : [c.chores.maxPerLockMinutes])
          .map((n) => [n, `${n} min`]), c.chores.maxPerLockMinutes, (v) => { c.chores.maxPerLockMinutes = Number(v); })) : null),

    h("div", { class: "card" },
      h("div", { class: "title" }, "Device locks"),
      check("Lock the clock, so changing the time can't skip a lock", c.protection?.lockClock === true, (on) => {
        c.protection = { lockClock: on, lockPasscode: c.protection?.lockPasscode === true };
      }),
      check("Stop the device passcode being changed", c.protection?.lockPasscode === true, (on) => {
        c.protection = { lockClock: c.protection?.lockClock === true, lockPasscode: on };
      })),

    d.error ? h("p", { class: "error" }, d.error) : null,
    h("p", {}, h("button", { class: "solid", disabled: state.busy, onclick: saveRules }, "Send to the device")));
}

async function saveRules() {
  const d = rulesDraft;
  if (state.data?.access === "view") { d.error = "Start your free trial in Easylock on an iPhone to change rules from the web."; render(); return; }
  const config = JSON.parse(JSON.stringify(d.config));
  if ([...(config.lockWindows ?? []), ...(config.messaging?.lockWindows ?? [])]
      .some((w) => w.time.startMinute === w.time.endMinute)) {
    d.error = "A lock time needs different start and end times."; render(); return;
  }
  if ((config.chores?.chores ?? []).some((ch) => !ch.name.trim())) { d.error = "Give each chore a name."; render(); return; }
  if (d.numbersChanged) config.messageTo = await seal(state.family, d.numbers.trim());
  const text = canonicalJSON(normalize(config));
  if (text === d.original) { rulesDraft = null; toast("Nothing changed."); render(); return; }
  state.busy = true; render();
  try {
    const settings = await signSettings(state.family, { targetChildID: d.child.id, config });
    const res = await fetch(`${SERVER}/v1/family/${state.family.familyID}/settings`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(settings) });
    if (res.status === 403) throw new Error("subscription");
    if (!res.ok) throw new Error(`server ${res.status}`);
    state.pendingRules.set(d.child.id, { id: settings.id, config: settings.config });
    rulesDraft = null;
    toast(`New rules sent to ${d.child.name}. Waiting for the device…`);
    pollSoon();
  } catch (e) {
    d.error = e.message === "subscription" ? "Start your free trial in Easylock on an iPhone to change rules from the web."
      : "Couldn't send. Check the internet connection and try again.";
  } finally {
    state.busy = false; render();
  }
}

function homeScreen() {
  const { data } = state;
  if (!data) return h("p", { class: "muted" }, state.error ?? "Loading…");
  const pending = pendingRequests(data.requests, data.responses);
  const kids = children(data.devices);
  return h("div", {},
    state.error ? h("p", { class: "error" }, state.error) : null,
    data.access === "view" ? h("div", { class: "card" },
      h("p", { class: "title" }, "View only"),
      h("p", { class: "muted small" }, "Answering from the web is part of Easylock Yearly. ",
        "Start the free trial in Easylock on a parent's iPhone, then come back here.")) : null,
    h("h2", {}, "Requests"),
    pending.length ? pending.map(requestCard) : h("p", { class: "muted" }, "No one is asking for time right now."),
    h("h2", {}, "Children"),
    kids.length ? kids.map((k) => childCard(k, data.responses))
      : h("p", { class: "muted" }, "No children's devices have checked in yet."));
}

let showSettings = false;
let historyFor = null;
function render() {
  const root = document.getElementById("root");
  const menu = document.getElementById("menu");
  menu.hidden = !state.family || showSettings;
  root.replaceChildren(!state.family ? linkScreen() : showSettings ? settingsScreen()
    : rulesDraft ? rulesScreen() : historyFor && state.data ? historyScreen(historyFor) : homeScreen());
}

document.getElementById("menu").addEventListener("click", () => { showSettings = true; render(); });

// A link from the iPhone carries the code after "#", which browsers never send to a server.
const fromLink = parseCode(decodeURIComponent(location.hash.slice(1)));
if (fromLink) history.replaceState(null, "", location.pathname);
const saved = fromLink ?? parseCode(localStorage.getItem("familyCode"));
if (saved) {
  if (fromLink) localStorage.setItem("familyCode", fromLink.code);
  state.family = saved;
  load();
  schedulePoll();
}
render();
