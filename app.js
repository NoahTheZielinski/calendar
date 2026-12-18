const DEFAULT_URL = "https://task-mcp.oneshatteredguy.workers.dev";
const KEY_URL = "tasks.url", KEY_SESSION = "tasks.session", KEY_PROFILE = "tasks.profile";
const KEY_KEY = "tasks.key"; // the pre-account API key. Only ever read to detect an old install and move it to an account.
const $ = (s) => document.querySelector(s);
const state = {
  tasks: [], events: [], notes: [], today: "", now: "",
  view: "tasks", filter: "open", tag: null, q: "", editing: null,
  month: "", sel: "", editingEvent: null,
  nq: "", ntag: null, editingNote: null, noteSnap: "",
  queue: [], sent: new Set(), syncing: false, again: false, seq: 0, tmp: 0, map: {}, tmpReal: {}, win: null,
  base: { tasks: [], notes: [], events: [] }, // the server's copy as of the last sync
  account: null, profiles: [], profile: null, legacyKey: "", // who is signed in, and which profile is on screen
};

const store = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} },
};
// Unsent edits are kept per profile, so switching profiles can never send one profile's edits to another.
const qkey = (id = state.profile) => "tasks.queue." + id;
const readQueue = (key) => { try { return JSON.parse(store.get(key) || "[]"); } catch { return []; } };
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const shift = (d, n) => { const x = new Date(d + "T00:00:00Z"); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const monthStart = (d) => d.slice(0, 7) + "-01";
const addMonth = (d, n) => { const x = new Date(d + "T00:00:00Z"); x.setUTCDate(1); x.setUTCMonth(x.getUTCMonth() + n); return x.toISOString().slice(0, 10); };
// The month grid is always 6 weeks, starting on the Sunday on or before the 1st.
const gridRange = (m) => { const from = shift(m, -new Date(m + "T00:00:00Z").getUTCDay()); return [from, shift(from, 41)]; };
const longDay = (d) => new Date(d + "T00:00:00Z").toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" });
const dpart = (t) => (t.due ? t.due.slice(0, 10) : null);
const splitTags = (s) => s.split(/[,\s]+/).filter(Boolean);

function toast(msg) {
  const el = $("#toast");
  el.textContent = msg; el.classList.add("show");
  clearTimeout(toast.t); toast.t = setTimeout(() => el.classList.remove("show"), 3500);
}

// ---------- API ----------
const baseUrl = () => (store.get(KEY_URL) || DEFAULT_URL).replace(/\/+$/, "");
const authHeaders = (token = store.get(KEY_SESSION)) => ({
  Authorization: "Bearer " + token, "Content-Type": "application/json", ...(state.profile ? { "X-Profile": String(state.profile) } : {}),
});
// One request. `token` overrides the saved session (old key, sign-up key); `anon` sends no credentials (sign in).
async function request(path, { method = "GET", body, token, anon } = {}) {
  let res;
  try {
    res = await fetch(baseUrl() + path, { method, headers: anon ? { "Content-Type": "application/json" } : authHeaders(token), body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    throw new Error("Can't reach the server. Check your connection and the Worker URL.");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || res.statusText), { status: res.status, code: data.code });
  return data;
}
// A request made as the signed-in user. A rejected session sends you back to sign-in.
async function api(path, opts = {}) {
  try { return await request(path, opts); }
  catch (e) {
    if (e.status === 401) { signOut("Your session ended. Sign in again."); throw new Error("unauthorized"); }
    if (e.code === "bad_profile") { store.set(KEY_PROFILE, null); location.reload(); } // that profile was deleted somewhere else
    throw e;
  }
}
// ---------- local-first sync ----------
// Edits apply on screen at once and wait in a queue (saved in this browser). The queue goes to the server in ONE
// request when you press Refresh, when the tab is hidden or closed, or on your next visit. That same request
// returns fresh data. Every op has a unique id, so a resend after a cut-off request is harmless.
const saveQueue = () => state.profile && store.set(qkey(), state.queue.length ? JSON.stringify(state.queue) : null);
const localToday = () => new Date().toLocaleDateString("en-CA");
const lower = (a) => [...new Set([].concat(a || []).map((t) => String(t).trim().toLowerCase().replace(/^#/, "")).filter(Boolean))];
const autoTitle = (b) => (b.split("\n").find((l) => l.trim()) || "").trim().slice(0, 60) || "Untitled";
const tk = (o) => o.ref || o.id;
const idOf = (o) => o.id ?? state.map[o.ref] ?? state.queue.find((q) => q.opId === o.ref)?.tmp;
// How a queued op points at an item: its real id, or (for an item created this session) the op that created it.
const tgt = (item) => item.id > 0 ? { id: item.id } : state.tmpReal[item.id] ? { id: state.tmpReal[item.id] } : { ref: state.queue.find((o) => o.tmp === item.id)?.opId };

function applyLocal(op) {
  const id = op.op === "create" ? op.tmp : idOf(op), d = op.data || {}, now = new Date().toISOString();
  if (op.op === "delete") { state[op.kind] = state[op.kind].filter((x) => x.id !== id); return; }
  if (op.kind === "tasks") {
    if (op.op === "create") state.tasks.push({ id, text: d.text, done: false, created: now, completed: null, due: d.due || null, priority: d.priority || "normal", tags: lower(d.tags), notes: d.notes || "", repeat: d.repeat && d.repeat !== "none" ? d.repeat : null });
    else {
      const t = state.tasks.find((x) => x.id === id);
      if (!t) return;
      if ("text" in d) t.text = d.text;
      if ("due" in d) t.due = d.due || null;
      if ("priority" in d) t.priority = d.priority;
      if ("tags" in d) t.tags = lower(d.tags);
      if ("notes" in d) t.notes = d.notes;
      if ("repeat" in d) t.repeat = d.repeat === "none" ? null : d.repeat;
      if ("done" in d) { t.done = d.done; t.completed = d.done ? now : null; }
    }
  } else if (op.kind === "notes") {
    if (op.op === "create") state.notes.push({ id, title: d.title || autoTitle(d.body || ""), body: d.body || "", tags: lower(d.tags), pinned: !!d.pinned, created: now, updated: now });
    else { // `updated` stays the server's stamp: it is what the stale-save guard compares against
      const n = state.notes.find((x) => x.id === id);
      if (!n) return;
      if ("body" in d) n.body = d.body;
      if ("tags" in d) n.tags = lower(d.tags);
      if ("pinned" in d) n.pinned = d.pinned;
      if ("title" in d) n.title = d.title || autoTitle(n.body);
    }
  } else if (op.op === "create") { // events: state.events holds expanded occurrences
    const rep = d.repeat && d.repeat !== "none" ? d.repeat : null;
    state.events.push({ id, title: d.title, start: d.start, end: d.end || null, location: d.location || "", notes: d.notes || "", tags: lower(d.tags), repeat: rep, until: d.until || null, allDay: d.start.length === 10, recurring: !!rep, seriesStart: d.start, seriesEnd: d.end || null });
  } else {
    for (const e of state.events.filter((x) => x.id === id)) {
      for (const k of ["title", "location", "notes"]) if (k in d) e[k] = d[k];
      if ("tags" in d) e.tags = lower(d.tags);
      // Repeating events get their new dates/times from the server on the next sync.
      if (!e.recurring && "start" in d) Object.assign(e, { start: d.start, end: d.end || null, allDay: d.start.length === 10, seriesStart: d.start, seriesEnd: d.end || null });
    }
  }
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const norm = (k, v) => k === "tags" ? lower(v) : ["due", "end", "repeat", "until"].includes(k) ? (v === "" || v === "none" || v == null ? null : v) : v;
// True when an edit puts the item back exactly as the server has it, so there is nothing left to send.
function isNoop(op) {
  const item = state.base[op.kind].find((x) => x.id === op.id);
  if (!item) return false;
  const was = (k) => op.kind === "events" ? ({ start: item.seriesStart, end: item.seriesEnd }[k] ?? item[k]) : item[k];
  return Object.entries(op.data).every(([k, v]) => k === "if_updated" || same(norm(k, v), norm(k, was(k))));
}
function queueOp(op) {
  const newId = () => "o" + Date.now().toString(36) + (++state.seq).toString(36) + Math.random().toString(36).slice(2, 5);
  // Adding something and deleting it again before it ever left this browser cancels out completely.
  if (op.op === "delete" && op.ref) {
    const cr = state.queue.find((o) => o.opId === op.ref);
    if (cr && !state.sent.has(cr.opId) && !cr.flushed) {
      state.queue = state.queue.filter((o) => o.opId !== cr.opId && o.ref !== cr.opId);
      state[op.kind] = state[op.kind].filter((x) => x.id !== cr.tmp);
      saveQueue();
      if (state.today) render();
      return;
    }
  }
  op.opId = newId();
  if (op.op === "create") op.tmp = --state.tmp;
  const prev = op.op === "update" && state.queue.find((o) => o.op === "update" && o.kind === op.kind && tk(o) === tk(op) && !state.sent.has(o.opId));
  let cur = op, safe = !state.syncing;
  if (prev) { // fold into the earlier unsent edit of the same item
    if (prev.flushed) { delete prev.data.if_updated; delete op.data.if_updated; prev.flushed = false; prev.opId = op.opId; safe = false; }
    Object.assign(prev.data, op.data);
    cur = prev;
  } else state.queue.push(op);
  applyLocal(op);
  // Changed back to how the server has it? Then there is nothing to send (not if part of it may already be on the server).
  if (safe && cur.op === "update" && cur.id > 0 && state.queue.filter((o) => tk(o) === tk(cur)).length === 1 && isNoop(cur))
    state.queue = state.queue.filter((o) => o !== cur);
  saveQueue();
  if (state.today) render();
}
async function sync() {
  if (state.syncing) { state.again = true; return; }
  state.syncing = true; $("#refresh").disabled = true;
  try {
    do {
      state.again = false;
      const batch = state.queue.slice(0, 200), center = state.month || monthStart(localToday());
      state.sent = new Set(batch.map((o) => o.opId));
      const r = await api("/api/sync", { method: "POST", body: { ops: batch, from: shift(center, -92), to: shift(center, 400) } });
      state.queue = state.queue.filter((o) => !state.sent.has(o.opId));
      for (const o of batch) if (o.op === "create" && r.created[o.opId]) state.tmpReal[o.tmp] = r.created[o.opId];
      Object.assign(state, { tasks: r.tasks, notes: r.notes, events: r.events, today: r.today, now: r.now, win: [r.from, r.to], map: { ...state.map, ...r.created } });
      state.base = JSON.parse(JSON.stringify({ tasks: r.tasks, notes: r.notes, events: r.events }));
      if (!state.month) { state.month = monthStart(state.today); state.sel = state.today; }
      for (const o of state.queue) applyLocal(o); // edits made while the request was in flight go back on top
      for (const err of r.errors) {
        const op = batch.find((o) => o.opId === err.opId);
        if (op?.kind === "notes" && op.op === "update" && "body" in op.data && /changed somewhere else/.test(err.error)) {
          queueOp({ kind: "notes", op: "create", data: { title: "Conflict copy", body: op.data.body, tags: op.data.tags } });
          toast("A note changed elsewhere. Your version was saved as a new note.");
        } else toast(err.error);
      }
      saveQueue(); render();
    } while (state.queue.length || state.again);
  } catch (e) { if (e.message !== "unauthorized") toast(e.message); }
  finally { state.syncing = false; state.sent = new Set(); $("#refresh").disabled = false; }
}
const load = () => sync();
// Best-effort send when the tab is hidden or closed. The queue is kept until a normal sync confirms it,
// so if this request is cut off the edits are simply sent again (the server skips what it already applied).
function flushOnExit() {
  if (!state.queue.length || state.syncing || $("#app").hidden || !state.month || !state.profile) return;
  const body = JSON.stringify({ ops: state.queue.slice(0, 200), from: shift(state.month, -92), to: shift(state.month, 400) });
  if (body.length > 60000) return; // too big for a background request: stays queued for next visit
  for (const o of state.queue) o.flushed = true;
  saveQueue();
  fetch(baseUrl() + "/api/sync", { method: "POST", keepalive: true, body, headers: authHeaders() }).catch(() => {});
}

// ---------- tasks ----------
function bucket(t) {
  if (t.done) return "done";
  const d = dpart(t);
  if (!d) return "none";
  if (d < state.today || (d === state.today && t.due.length > 10 && t.due.slice(11) < state.now)) return "overdue";
  return d === state.today ? "today" : "upcoming";
}
const rank = { high: 0, normal: 1, low: 2 };
const byDue = (a, b) => (a.due || "9999").localeCompare(b.due || "9999") || rank[a.priority] - rank[b.priority] || a.id - b.id;

function dueLabel(t) {
  const d = dpart(t), diff = Math.round((new Date(d + "T00:00:00Z") - new Date(state.today + "T00:00:00Z")) / 864e5);
  let l = diff === 0 ? "Today" : diff === 1 ? "Tomorrow" : diff === -1 ? "Yesterday" : diff < 0 ? `${-diff} days overdue`
    : new Date(d + "T00:00:00Z").toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
  return t.due.length > 10 ? `${l}, ${t.due.slice(11)}` : l;
}
function taskHTML(t) {
  const b = bucket(t);
  const due = t.due ? `<span class="${b === "overdue" ? "late" : b === "today" ? "soon" : ""}">${esc(dueLabel(t))}</span>` : "";
  const bits = [due, t.repeat ? `<span>Repeats ${t.repeat}</span>` : "", t.priority === "low" ? "<span>Low priority</span>" : "",
    ...t.tags.map((x) => `<span>#${esc(x)}</span>`)].filter(Boolean).join("");
  return `<article class="task ${b} p-${t.priority}${t.done ? " done" : ""}" data-id="${t.id}">
    <button class="check" aria-label="${t.done ? "Mark not done" : "Mark done"}">${t.done ? "✓" : ""}</button>
    <div><div class="title">${esc(t.text)}</div>${bits ? `<div class="meta">${bits}</div>` : ""}${t.notes ? `<div class="notes">${esc(t.notes)}</div>` : ""}</div>
    <button class="edit">Edit</button></article>`;
}
function counts() {
  const c = { open: 0, today: 0, overdue: 0, done: 0 };
  for (const t of state.tasks) {
    const b = bucket(t);
    if (b === "done") c.done++; else c.open++;
    if (b === "overdue") c.overdue++; if (b === "today") c.today++;
  }
  return c;
}
function renderTasks() {
  const all = state.tasks, q = state.q.toLowerCase(), c = counts();
  const chips = [["open", "Open", c.open], ["today", "Today", c.today + c.overdue], ["overdue", "Overdue", c.overdue], ["done", "Done", c.done], ["all", "All", all.length]];
  $("#chips").innerHTML = chips.map(([k, l, n]) => `<button class="chip" data-f="${k}" aria-pressed="${state.filter === k}">${l} ${n}</button>`).join("");
  const tags = [...new Set(all.flatMap((t) => t.tags))].sort();
  $("#tags").innerHTML = tags.map((x) => `<button class="tagbtn" data-tag="${esc(x)}" aria-pressed="${state.tag === x}">#${esc(x)}</button>`).join("");

  const shown = all.filter((t) => {
    const b = bucket(t);
    const ok = { open: b !== "done", today: b === "today" || b === "overdue", overdue: b === "overdue", done: b === "done", all: true }[state.filter];
    return ok && (!state.tag || t.tags.includes(state.tag)) && (!q || (t.text + " " + t.notes).toLowerCase().includes(q));
  }).sort(byDue);

  const groups = [["overdue", "Overdue"], ["today", "Today"], ["upcoming", "Upcoming"], ["none", "No date"], ["done", "Done"]];
  const html = groups.map(([k, l]) => {
    const l2 = shown.filter((t) => bucket(t) === k);
    return l2.length ? `<section class="group ${k}"><h2>${l}</h2>${l2.map(taskHTML).join("")}</section>` : "";
  }).join("");
  $("#list").innerHTML = html || `<p class="empty">${all.length ? "Nothing matches this filter." : "No tasks yet. Add one above."}</p>`;
}

// ---------- calendar ----------
const byStart = (a, b) => a.start.localeCompare(b.start) || a.title.localeCompare(b.title);
const eventsOn = (d) => state.events.filter((e) => e.start.slice(0, 10) <= d && (e.end || e.start).slice(0, 10) >= d).sort(byStart);
const tasksOn = (d) => state.tasks.filter((t) => !t.done && dpart(t) === d);
function evTime(e) {
  const sd = e.start.slice(0, 10), ed = (e.end || e.start).slice(0, 10);
  if (e.allDay) return sd === ed ? "All day" : `All day, ${sd} to ${ed}`;
  if (!e.end) return e.start.slice(11);
  return sd === ed ? `${e.start.slice(11)}–${e.end.slice(11)}` : `${e.start} to ${e.end}`;
}
function eventHTML(e) {
  const bits = [`<span>${esc(evTime(e))}</span>`, e.location ? `<span>${esc(e.location)}</span>` : "", e.recurring ? `<span>Repeats ${e.repeat}</span>` : "",
    ...e.tags.map((x) => `<span>#${esc(x)}</span>`)].filter(Boolean).join("");
  return `<article class="task event" data-id="${e.id}"><span class="dot"></span>
    <div><div class="title">${esc(e.title)}</div><div class="meta">${bits}</div>${e.notes ? `<div class="notes">${esc(e.notes)}</div>` : ""}</div>
    <button class="edit">Edit</button></article>`;
}
function renderCal() {
  const first = state.month, [from] = gridRange(first), mo = first.slice(0, 7);
  $("#monthLabel").textContent = new Date(first + "T00:00:00Z").toLocaleDateString(undefined, { month: "long", year: "numeric", timeZone: "UTC" });
  let html = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((d) => `<div class="dow">${d}</div>`).join("");
  for (let i = 0; i < 42; i++) {
    const d = shift(from, i), ev = eventsOn(d), tk = tasksOn(d);
    const items = [
      ...ev.map((e) => `<div class="chip-ev${e.allDay ? " allday" : ""}">${!e.allDay && e.start.slice(0, 10) === d ? esc(e.start.slice(11)) + " " : ""}${esc(e.title)}</div>`),
      ...tk.map((t) => `<div class="chip-tk">${esc(t.text)}</div>`),
    ];
    const n = items.length;
    html += `<button class="day${d.slice(0, 7) !== mo ? " out" : ""}${d === state.today ? " today" : ""}${d === state.sel ? " sel" : ""}" data-d="${d}" aria-label="${esc(longDay(d))}, ${n} item${n === 1 ? "" : "s"}">
      <span class="num">${+d.slice(8)}</span><div class="chips">${items.slice(0, 3).join("")}${n > 3 ? `<div class="more">+${n - 3} more</div>` : ""}</div></button>`;
  }
  $("#cal").innerHTML = html;
  const ev = eventsOn(state.sel), tk = tasksOn(state.sel).sort(byDue);
  $("#dayTitle").textContent = longDay(state.sel);
  $("#dayEvents").innerHTML = ev.map(eventHTML).join("") || (tk.length ? "" : `<p class="empty">Nothing scheduled.</p>`);
  $("#dayTasks").innerHTML = tk.map(taskHTML).join("");
}
async function goMonth(m, sel) {
  state.month = m; if (sel) state.sel = sel;
  const [f, t] = gridRange(m);
  if (state.win && (f < state.win[0] || t > state.win[1])) await sync(); // outside the loaded window: one sync re-centres it
  else render();
}

// ---------- notes ----------
function noteHTML(n) {
  const snip = n.body.replace(/\s+/g, " ").trim();
  const bits = [n.pinned ? "<span>Pinned</span>" : "", `<span>${esc(new Date(n.updated).toLocaleDateString())}</span>`, ...n.tags.map((x) => `<span>#${esc(x)}</span>`)].filter(Boolean).join("");
  return `<article class="note${n.pinned ? " pinned" : ""}" data-id="${n.id}">
    <div><div class="title">${esc(n.title)}</div><div class="meta">${bits}</div>${snip ? `<div class="snippet">${esc(snip.slice(0, 160))}${snip.length > 160 ? "…" : ""}</div>` : ""}</div>
    <button class="edit">Open</button></article>`;
}
function renderNotes() {
  const q = state.nq.toLowerCase();
  const tags = [...new Set(state.notes.flatMap((n) => n.tags))].sort();
  $("#noteTags").innerHTML = tags.map((x) => `<button class="tagbtn" data-tag="${esc(x)}" aria-pressed="${state.ntag === x}">#${esc(x)}</button>`).join("");
  const shown = state.notes
    .filter((n) => (!state.ntag || n.tags.includes(state.ntag)) && (!q || `${n.title} ${n.body} ${n.tags.join(" ")}`.toLowerCase().includes(q)))
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updated.localeCompare(a.updated));
  $("#notes").innerHTML = shown.length ? shown.map(noteHTML).join("") : `<p class="empty">${state.notes.length ? "No notes match." : "No notes yet. Start one above."}</p>`;
}

// ---------- shared render ----------
function render() {
  if (!state.today) return; // nothing loaded yet for this profile
  $("#date").textContent = longDay(state.today);
  $("#refresh").textContent = state.queue.length ? `Refresh (${state.queue.length})` : "Refresh";
  $("#refresh").classList.toggle("dirty", state.queue.length > 0);
  const c = counts(), [f, t] = gridRange(state.month);
  const evToday = state.today >= f && state.today <= t ? eventsOn(state.today).length : 0; // only known while today is on screen's grid
  const bits = [];
  if (c.overdue) bits.push(`<span class="late">${c.overdue} overdue</span>`);
  if (c.today) bits.push(`${c.today} due today`);
  if (evToday) bits.push(`${evToday} event${evToday === 1 ? "" : "s"} today`);
  $("#summary").innerHTML = bits.length ? bits.join(", ") : `${c.open} open, nothing due today`;
  document.querySelectorAll("#tabs button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.view === state.view)));
  for (const v of ["tasks", "cal", "notes"]) $("#view-" + v).hidden = state.view !== v;
  if (state.view === "tasks") renderTasks();
  else if (state.view === "cal") renderCal();
  else renderNotes();
}

// ---------- quick add ----------
function resolveDate(v) {
  if (v === "today") return state.today;
  if (v === "tomorrow") return shift(state.today, 1);
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
  if (!/^(sun|mon|tue|wed|thu|fri|sat)[a-z]*$/.test(v)) return null;
  const i = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"].indexOf(v.slice(0, 3));
  return shift(state.today, ((i - new Date(state.today + "T00:00:00Z").getUTCDay() + 6) % 7) + 1);
}
function parseQuick(s) {
  const o = { tags: [] };
  o.text = s.replace(/(^|\s)([#!@])(\S+)/g, (m, sp, k, v) => {
    v = v.toLowerCase();
    if (k === "#") { o.tags.push(v); return sp; }
    if (k === "!" && ["high", "normal", "low"].includes(v)) { o.priority = v; return sp; }
    if (k === "@") { const d = resolveDate(v); if (d) { o.due = d; return sp; } }
    return m;
  }).replace(/\s+/g, " ").trim();
  return o;
}

// ---------- task dialog ----------
function openDialog(t) {
  state.editing = t;
  $("#dlgTitle").textContent = t ? "Edit task" : "New task";
  $("#fText").value = t ? t.text : $("#quickText").value;
  $("#fDate").value = t?.due ? t.due.slice(0, 10) : "";
  $("#fTime").value = t?.due?.length > 10 ? t.due.slice(11) : "";
  $("#fPri").value = t?.priority || "normal";
  $("#fRep").value = t?.repeat || "none";
  $("#fTags").value = t ? t.tags.join(", ") : "";
  $("#fNotes").value = t?.notes || "";
  $("#fDel").hidden = !t;
  $("#dlg").showModal();
}

// ---------- event dialog ----------
function syncEvent() {
  $("#eSTL").hidden = $("#eETL").hidden = $("#eAll").checked;
  $("#eUL").hidden = $("#eRep").value === "none";
}
function openEvent(e, day) {
  state.editingEvent = e;
  $("#eHead").textContent = e ? "Edit event" : "New event";
  const s = e ? e.seriesStart : day, en = e ? e.seriesEnd : null;
  $("#eTitle").value = e ? e.title : "";
  $("#eAll").checked = e ? e.allDay : false;
  $("#eSD").value = s.slice(0, 10);
  $("#eST").value = e ? (s.length > 10 ? s.slice(11) : "") : "09:00";
  $("#eED").value = e ? (en ? en.slice(0, 10) : "") : s.slice(0, 10);
  $("#eET").value = e ? (en && en.length > 10 ? en.slice(11) : "") : "10:00";
  $("#eLoc").value = e?.location || "";
  $("#eRep").value = e?.repeat || "none";
  $("#eUntil").value = e?.until || "";
  $("#eTags").value = e ? e.tags.join(", ") : "";
  $("#eNotes").value = e?.notes || "";
  $("#eHint").hidden = !e?.recurring;
  $("#eDel").hidden = !e;
  $("#eErr").textContent = "";
  syncEvent();
  $("#edlg").showModal();
}

// ---------- note dialog ----------
const noteSnap = () => JSON.stringify([$("#nTitle").value, $("#nBody").value, $("#nTags").value, $("#nPin").checked]);
function openNote(n) {
  state.editingNote = n;
  $("#nHead").textContent = n ? "Edit note" : "New note";
  $("#nTitle").value = n ? n.title : "";
  $("#nBody").value = n?.body || "";
  $("#nTags").value = n ? n.tags.join(", ") : "";
  $("#nPin").checked = !!n?.pinned;
  $("#nDel").hidden = !n;
  $("#nErr").textContent = "";
  state.noteSnap = noteSnap();
  $("#ndlg").showModal();
  if (!n) $("#nBody").focus();
}

// ---------- accounts, profiles and sign-in ----------
const show = (id) => { for (const x of ["#login", "#setup", "#app"]) $(x).hidden = x !== id; };
const label = (id) => state.profiles.find((p) => p.id === id)?.label ?? "";
const tz = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { return undefined; } };
const when = (iso) => new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });

function setMode(mode) {
  document.querySelectorAll("#loginTabs button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.mode === mode)));
  for (const f of ["loginForm", "createForm", "legacyForm"]) $("#" + f).hidden = $("#" + f).dataset.mode !== mode;
  $("#loginErr").textContent = "";
}
function signOut(msg) {
  store.set(KEY_SESSION, null); store.set(KEY_KEY, null);
  Object.assign(state, { month: "", profile: null, account: null, profiles: [], legacyKey: "", today: "" });
  for (const d of ["#acdlg", "#pdlg"]) if ($(d).open) $(d).close();
  for (const f of document.querySelectorAll("#login input:not(#url), #setup input[type=password]")) f.value = "";
  delete $("#sHandle").dataset.touched;
  show("#login"); setMode("signin");
  $("#url").value = store.get(KEY_URL) || DEFAULT_URL; $("#loginErr").textContent = msg || "";
}
// Looks at a token and decides where it goes. An old API key (no account yet) is sent straight to account setup.
// An old login token is just a session, so it is adopted as one and the user carries on without noticing.
async function resume(token, { typed } = {}) {
  try {
    const me = await request("/auth/me", { token });
    if (me.legacy) { store.set(KEY_KEY, token); return showSetup(token, me); }
    store.set(KEY_SESSION, token); store.set(KEY_KEY, null);
    enterApp(me);
  } catch (e) {
    if (e.status === 401 || e.status === 403) {
      store.set(KEY_SESSION, null); store.set(KEY_KEY, null);
      signOut(typed ? "That key wasn't recognised." : "Your saved sign-in is no longer valid. Sign in with your username and password.");
    } else { show("#login"); $("#loginErr").textContent = e.message; } // offline: keep what's saved and let them retry
  }
}
function showSetup(key, me) {
  state.legacyKey = key;
  const c = me.counts || {}, n = (k, w) => `${c[k] || 0} ${w}${c[k] === 1 ? "" : "s"}`;
  $("#setupFound").textContent = `We found your data under your old API key: ${n("tasks", "task")}, ${n("events", "event")} and ${n("notes", "note")}. Choose a username and password and all of it moves into your new account as your first profile.`;
  $("#setupErr").textContent = "";
  show("#setup"); $("#sUser").focus();
}
// Signed in. `me` has { account, profiles }. Opens the profile you used last, or the first one.
function enterApp(me) {
  Object.assign(state, { account: me.account, profiles: me.profiles, legacyKey: "" });
  const want = Number(store.get(KEY_PROFILE));
  activateProfile(state.profiles.some((p) => p.id === want) ? want : state.profiles[0].id);
  show("#app"); renderProfiles(); load();
}
// Puts a profile on screen with a clean slate: its own data, its own unsent edits.
function activateProfile(id) {
  state.profile = id; store.set(KEY_PROFILE, String(id));
  Object.assign(state, { tasks: [], events: [], notes: [], today: "", now: "", month: "", sel: "", win: null, map: {}, tmpReal: {}, sent: new Set(),
    tag: null, q: "", nq: "", ntag: null, base: { tasks: [], notes: [], events: [] } });
  state.queue = readQueue(qkey());
  state.tmp = Math.min(0, ...state.queue.map((o) => o.tmp || 0));
  for (const x of ["#list", "#cal", "#dayEvents", "#dayTasks", "#notes", "#date"]) $(x).textContent = "";
  $("#summary").textContent = "Loading…"; $("#search").value = ""; $("#noteSearch").value = "";
}
function renderProfiles() {
  const sel = $("#profileSel");
  sel.innerHTML = state.profiles.map((p) => `<option value="${p.id}">${esc(p.label)}</option>`).join("");
  sel.value = String(state.profile);
}
async function switchProfile(id) {
  if (id === state.profile) return;
  if (state.syncing) { toast("Still saving. Try again in a moment."); return renderProfiles(); }
  if (state.queue.length) {
    await sync(); // send this profile's pending edits first
    if (state.queue.length) { toast("Couldn't save your changes, so the profile wasn't switched."); return renderProfiles(); }
  }
  activateProfile(id); renderProfiles(); await load();
}
async function refreshProfiles() {
  const r = await api("/auth/profiles");
  state.profiles = r.profiles; renderProfiles(); renderAccount();
}

// ---------- account dialog ----------
function renderAccount() {
  $("#acWho").textContent = state.account ? `Signed in as ${state.account.username}` : "";
  $("#profList").innerHTML = state.profiles.map((p) => `<div class="item" data-id="${p.id}">
    <div class="info"><strong>${esc(p.label)}</strong>${p.id === state.profile ? '<span class="pill">Open now</span>' : ""}<div class="sub">@${esc(p.handle)} · ${esc(p.timezone)}</div></div>
    ${p.id === state.profile ? "" : '<button data-act="switch">Switch</button>'}<button data-act="rename">Rename</button>${state.profiles.length > 1 ? '<button data-act="delete" class="danger">Delete</button>' : ""}</div>`).join("");
  const was = $("#kProf").value;
  $("#kProf").innerHTML = state.profiles.map((p) => `<option value="${p.id}">${esc(p.label)} (@${esc(p.handle)})</option>`).join("");
  $("#kProf").value = state.profiles.some((p) => String(p.id) === was) ? was : String(state.profile);
}
async function renderKeys() {
  const { keys } = await api("/auth/keys");
  $("#keyList").innerHTML = keys.length ? keys.map((k) => {
    const life = k.expired ? '<span class="pill warn">Expired</span>' : "", ends = k.expires ? (k.expired ? `Expired ${when(k.expires)}` : `Expires ${when(k.expires)}`) : "Never expires";
    return `<div class="item" data-id="${k.id}"><div class="info"><strong>${esc(k.label || "Connector")}</strong>${life}
      <div class="sub">Opens @${esc(k.handle)} · ends in ${esc(k.hint)} · ${ends} · ${k.last_used ? "last used " + when(k.last_used) : "never used"}</div></div>
      <button data-act="revoke" class="danger">Revoke</button></div>`;
  }).join("") : '<p class="hint">No connector keys yet, so no connector can reach your data.</p>';
}
async function openAccount() {
  $("#acErr").textContent = ""; $("#keyOut").hidden = true; $("#kOut").value = "";
  $("#kProf").value = String(state.profile);
  renderAccount(); $("#acdlg").showModal();
  try { await refreshProfiles(); await renderKeys(); } catch (e) { if (e.message !== "unauthorized") $("#acErr").textContent = e.message; }
}
const acFail = (e) => { if (e.message !== "unauthorized") $("#acErr").textContent = e.message; };

// ---------- events: shell + tasks ----------
$("#loginTabs").onclick = (e) => { if (e.target.dataset.mode) setMode(e.target.dataset.mode); };
const needUrl = () => {
  const u = $("#url").value.trim();
  if (!/^https?:\/\//.test(u)) { $("#loginErr").textContent = "Enter the Worker URL first."; return false; }
  store.set(KEY_URL, u); $("#loginErr").textContent = ""; return true;
};
function finishLogin(r) { store.set(KEY_SESSION, r.token); store.set(KEY_KEY, null); enterApp(r); }
const loginErr = (e) => { $("#loginErr").textContent = e.message; };
$("#loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!needUrl()) return;
  try { finishLogin(await request("/auth/login", { method: "POST", anon: true, body: { username: $("#lUser").value, password: $("#lPw").value, label: "web app" } })); } catch (err) { loginErr(err); }
});
$("#createForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!needUrl()) return;
  try { finishLogin(await request("/auth/register", { method: "POST", token: $("#cKey").value.trim(), body: { username: $("#cUser").value, password: $("#cPw").value } })); } catch (err) { loginErr(err); }
});
$("#legacyForm").addEventListener("submit", (e) => {
  e.preventDefault();
  if (needUrl()) resume($("#oKey").value.trim(), { typed: true });
});
// Account setup for an old API key: the account is created and the old data becomes its first profile.
$("#sUser").addEventListener("input", () => { if (!$("#sHandle").dataset.touched) $("#sHandle").value = $("#sUser").value.toLowerCase(); });
$("#sHandle").addEventListener("input", (e) => { e.target.dataset.touched = "1"; });
$("#setupCancel").onclick = () => signOut();
$("#setupForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const err = $("#setupErr"), pw = $("#sPw").value;
  err.textContent = "";
  if (pw !== $("#sPw2").value) { err.textContent = "The two passwords don't match."; return; }
  try {
    const r = await request("/auth/claim", { method: "POST", token: state.legacyKey, body: {
      username: $("#sUser").value.trim().toLowerCase(), password: pw, profile_name: $("#sLabel").value, handle: $("#sHandle").value.trim().toLowerCase(), keep_old_key: $("#sKeep").checked } });
    // Edits this browser hadn't sent yet belonged to the old key's data, which is now the first profile.
    const pid = r.profiles[0].id, pending = store.get("tasks.queue");
    if (pending) { store.set(qkey(pid), pending); store.set("tasks.queue", null); }
    store.set(KEY_PROFILE, String(pid));
    finishLogin(r);
    toast(r.keptOldKey ? "Account created. Your old key still works for connectors." : "Account created. Your data is now your first profile.");
  } catch (ex) { err.textContent = ex.message; }
});
$("#profileSel").onchange = (e) => switchProfile(Number(e.target.value));
$("#account").onclick = openAccount;
$("#acClose").onclick = () => $("#acdlg").close();
$("#acdlg").addEventListener("close", () => { $("#keyOut").hidden = true; $("#kOut").value = ""; }); // a key is only ever shown once
$("#logout").onclick = async () => {
  if (state.queue.length) {
    await sync();
    if (state.queue.length && !confirm("Some changes couldn't be saved. Sign out and discard them?")) return;
    state.queue = []; saveQueue();
  }
  await request("/auth/logout", { method: "POST" }).catch(() => {}); // end the session on the server too
  signOut();
};
$("#profForm").addEventListener("submit", async (e) => {
  e.preventDefault(); $("#acErr").textContent = "";
  try {
    const r = await api("/auth/profiles", { method: "POST", body: { label: $("#pLabel").value, handle: $("#pHandle").value.trim().toLowerCase(), timezone: tz() } });
    $("#profForm").reset(); await refreshProfiles();
    toast(`Added ${r.profile.label}. Switch to it from the menu at the top.`);
  } catch (ex) { acFail(ex); }
});
$("#profList").onclick = async (e) => {
  const act = e.target.dataset.act, id = Number(e.target.closest(".item")?.dataset.id);
  if (!act) return;
  $("#acErr").textContent = "";
  if (act === "switch") { $("#acdlg").close(); switchProfile(id); }
  else if (act === "rename") {
    const name = prompt("Profile name", label(id));
    if (name === null || !name.trim()) return;
    try { await api("/auth/profiles/" + id, { method: "PATCH", body: { label: name } }); await refreshProfiles(); } catch (ex) { acFail(ex); }
  } else if (act === "delete") {
    state.deleting = id; $("#pHead").textContent = `Delete "${label(id)}"?`; $("#pPw").value = ""; $("#pErr").textContent = ""; $("#pdlg").showModal();
  }
};
$("#pCancel").onclick = () => $("#pdlg").close();
$("#pForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const id = state.deleting;
  try {
    await api("/auth/profiles/" + id, { method: "DELETE", body: { password: $("#pPw").value } });
    $("#pdlg").close(); store.set(qkey(id), null);
    await refreshProfiles();
    if (id === state.profile) { activateProfile(state.profiles[0].id); renderProfiles(); renderAccount(); load(); }
    toast("Profile deleted");
  } catch (ex) { if (ex.message !== "unauthorized") $("#pErr").textContent = ex.message; }
});
$("#keyForm").addEventListener("submit", async (e) => {
  e.preventDefault(); $("#acErr").textContent = "";
  try {
    const r = await api("/auth/keys", { method: "POST", body: { label: $("#kLabel").value, profile: Number($("#kProf").value), expires_days: Number($("#kDays").value) } });
    $("#kOut").value = r.key; $("#kUrl").textContent = baseUrl() + "/mcp"; $("#keyOut").hidden = false; $("#kOut").select();
    $("#kLabel").value = ""; await renderKeys();
  } catch (ex) { acFail(ex); }
});
$("#kCopy").onclick = async () => {
  try { await navigator.clipboard.writeText($("#kOut").value); toast("Key copied"); } catch { $("#kOut").select(); toast("Press Ctrl/Cmd+C to copy"); }
};
$("#keyList").onclick = async (e) => {
  if (e.target.dataset.act !== "revoke") return;
  if (!confirm("Revoke this key? Anything using it stops working immediately.")) return;
  try { await api("/auth/keys/" + e.target.closest(".item").dataset.id, { method: "DELETE" }); await renderKeys(); toast("Key revoked"); } catch (ex) { acFail(ex); }
};
$("#refresh").onclick = load;
$("#tabs").onclick = (e) => { const v = e.target.dataset.view; if (v) { state.view = v; render(); } };
$("#quick").addEventListener("submit", (e) => {
  e.preventDefault();
  const o = parseQuick($("#quickText").value);
  if (!o.text) return toast("Type what the task is first.");
  $("#quickText").value = "";
  queueOp({ kind: "tasks", op: "create", data: o });
  toast("Task added");
});
$("#moreBtn").onclick = () => openDialog(null);
$("#chips").onclick = (e) => { const f = e.target.dataset.f; if (f) { state.filter = f; render(); } };
$("#tags").onclick = (e) => { const t = e.target.dataset.tag; if (t) { state.tag = state.tag === t ? null : t; render(); } };
$("#search").oninput = (e) => { state.q = e.target.value; render(); };
function taskClick(e) {
  const card = e.target.closest(".task");
  if (!card) return;
  const t = state.tasks.find((x) => x.id === Number(card.dataset.id));
  if (!t) return;
  if (e.target.closest(".check")) {
    const was = t.done, rep = t.repeat;
    queueOp({ kind: "tasks", op: "update", ...tgt(t), data: { done: !was } });
    toast(was ? "Reopened" : rep ? "Done. The next one appears when you refresh" : "Done");
  } else if (e.target.closest(".edit")) openDialog(t);
}
$("#list").onclick = taskClick;
$("#dayTasks").onclick = taskClick;
$("#fCancel").onclick = () => $("#dlg").close();
$("#fDel").onclick = () => {
  if (!confirm("Delete this task permanently?")) return;
  $("#dlg").close();
  queueOp({ kind: "tasks", op: "delete", ...tgt(state.editing) });
  toast("Task deleted");
};
$("#edit").addEventListener("submit", () => {
  const d = $("#fDate").value, tm = $("#fTime").value;
  const body = { text: $("#fText").value, due: d ? (tm ? `${d} ${tm}` : d) : "", priority: $("#fPri").value, repeat: $("#fRep").value,
    tags: splitTags($("#fTags").value), notes: $("#fNotes").value };
  const t = state.editing;
  if (!t) $("#quickText").value = "";
  queueOp(t ? { kind: "tasks", op: "update", ...tgt(t), data: body } : { kind: "tasks", op: "create", data: body });
  toast(t ? "Task saved" : "Task added");
});

// ---------- events: calendar ----------
$("#prev").onclick = () => goMonth(addMonth(state.month, -1));
$("#next").onclick = () => goMonth(addMonth(state.month, 1));
$("#todayBtn").onclick = () => goMonth(monthStart(state.today), state.today);
$("#cal").onclick = (e) => {
  const b = e.target.closest(".day");
  if (!b) return;
  const d = b.dataset.d;
  if (d.slice(0, 7) !== state.month.slice(0, 7)) goMonth(monthStart(d), d);
  else { state.sel = d; render(); }
};
$("#addEvent").onclick = () => openEvent(null, state.sel);
$("#dayEvents").onclick = (e) => {
  const card = e.target.closest(".event");
  if (card && e.target.closest(".edit")) openEvent(state.events.find((x) => x.id === Number(card.dataset.id)));
};
$("#eAll").onchange = syncEvent;
$("#eRep").onchange = syncEvent;
$("#eCancel").onclick = () => $("#edlg").close();
$("#eDel").onclick = () => {
  const e = state.editingEvent;
  if (!confirm(e.recurring ? "Delete this repeating event and all of its occurrences?" : "Delete this event permanently?")) return;
  queueOp({ kind: "events", op: "delete", ...tgt(e) });
  $("#edlg").close(); toast("Event deleted");
};
$("#eForm").addEventListener("submit", (ev) => {
  ev.preventDefault();
  const all = $("#eAll").checked, sd = $("#eSD").value, st = $("#eST").value, ed = $("#eED").value, et = $("#eET").value, e = state.editingEvent;
  $("#eErr").textContent = "";
  if (!all && !st) { $("#eErr").textContent = "Pick a start time, or check All day."; return; }
  const rep = $("#eRep").value, start = all ? sd : `${sd} ${st}`, end = all ? (ed && ed !== sd ? ed : "") : (et ? `${ed || sd} ${et}` : "");
  if (end && end < start) { $("#eErr").textContent = "The end can't be before the start."; return; }
  const body = { title: $("#eTitle").value, start, end, location: $("#eLoc").value, repeat: rep, until: rep === "none" ? "" : $("#eUntil").value,
    tags: splitTags($("#eTags").value), notes: $("#eNotes").value };
  queueOp(e ? { kind: "events", op: "update", ...tgt(e), data: body } : { kind: "events", op: "create", data: body });
  $("#edlg").close(); toast(e ? "Event saved" : "Event added");
  goMonth(monthStart(sd), sd); // jump to where the event landed
});

// ---------- events: notes ----------
$("#newNote").onclick = () => openNote(null);
$("#noteSearch").oninput = (e) => { state.nq = e.target.value; renderNotes(); };
$("#noteTags").onclick = (e) => { const t = e.target.dataset.tag; if (t) { state.ntag = state.ntag === t ? null : t; renderNotes(); } };
$("#notes").onclick = (e) => {
  const card = e.target.closest(".note");
  if (card) openNote(state.notes.find((x) => x.id === Number(card.dataset.id)));
};
const noteDirty = () => noteSnap() !== state.noteSnap;
$("#nCancel").onclick = () => { if (!noteDirty() || confirm("Discard your changes?")) $("#ndlg").close(); };
$("#ndlg").addEventListener("cancel", (e) => { if (noteDirty() && !confirm("Discard your changes?")) e.preventDefault(); });
$("#nDel").onclick = () => {
  if (!confirm("Delete this note permanently?")) return;
  queueOp({ kind: "notes", op: "delete", ...tgt(state.editingNote) });
  $("#ndlg").close(); toast("Note deleted");
};
$("#nForm").addEventListener("submit", (ev) => {
  ev.preventDefault();
  const n = state.editingNote;
  $("#nErr").textContent = "";
  const body = { title: $("#nTitle").value, body: $("#nBody").value, tags: splitTags($("#nTags").value), pinned: $("#nPin").checked };
  if (!body.title.trim() && !body.body.trim()) { $("#nErr").textContent = "Write something first."; return; }
  // The stale-save guard only applies to a note the server already has, and not while a sync is mid-flight.
  if (n && n.id > 0 && !state.syncing) body.if_updated = n.updated;
  queueOp(n ? { kind: "notes", op: "update", ...tgt(n), data: body } : { kind: "notes", op: "create", data: body });
  $("#ndlg").close(); toast(n ? "Note saved" : "Note added");
});

// No polling: data is fetched on open and on Refresh. Pending edits are sent when the tab is hidden or closed.
document.addEventListener("visibilitychange", () => { if (document.hidden) flushOnExit(); });
addEventListener("pagehide", flushOnExit);

// ---------- start ----------
// Saved login? Open it. Saved OLD key (this browser used the app before accounts)? resume() spots it and goes to account setup.
$("#url").value = store.get(KEY_URL) || DEFAULT_URL;
const saved = store.get(KEY_SESSION) || store.get(KEY_KEY);
saved ? resume(saved) : signOut();
