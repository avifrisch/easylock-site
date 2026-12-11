import { parseCode, makeResponse, signResponse } from "./lib/family.js";
import { children, pendingRequests, pauseEnd, pauseMinutes, status, time, amount, ago,
         appGroups, groupOpenUntil, groupNote, groupPhrase, UNTIL_CLOSED_MINUTES,
         history, dayTitle } from "./lib/model.js";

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
  if (!showSettings) render(); // don't wipe what's being typed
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

function confirmApplied() {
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
      h("button", { class: "plain", onclick: () => { historyFor = child.id; render(); } }, "History ›")),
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
    : historyFor && state.data ? historyScreen(historyFor) : homeScreen());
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
