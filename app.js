const DEFAULT_URL = "https://task-mcp.oneshatteredguy.workers.dev";
const KEY_URL = "tasks.url", KEY_SESSION = "tasks.session", KEY_PROFILE = "tasks.profile";
const KEY_KEY = "tasks.key"; // the pre-account API key. Only ever read to detect an old install and move it to an account.
const $ = (s) => document.querySelector(s);
const state = {
  tasks: [], events: [], notes: [], projects: [], portions: [], lists: [], evAll: [], today: "", now: "", // evAll: every event once (not expanded), so projects can show events outside the loaded window
  scope: { tasks: "", cal: "", notes: "" }, openProject: null, // scope: project/portion filter per tab ("" all, "none", "p:<id>", "s:<id>")
  view: "tasks", filter: "open", tag: null, q: "", editing: null,
  openList: null, showListed: false, collapsed: new Set(), // lists: a list is a set of tasks; showListed brings them back into the main Tasks view; collapsed: folded sections there
  month: "", sel: "", editingEvent: null,
  nq: "", ntag: null, editingNote: null, noteSnap: "",
  queue: [], sent: new Set(), syncing: false, again: false, seq: 0, tmp: 0, map: {}, tmpReal: {}, win: null,
  base: { tasks: [], notes: [], events: [], projects: [], portions: [], lists: [] }, // the server's copy as of the last sync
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
  applyBasics(op);
  if (op.op !== "delete" && op.data && "visibility" in op.data && ["tasks", "events", "notes"].includes(op.kind)) { // who can see the item
    const id = op.op === "create" ? op.tmp : idOf(op);
    for (const l of op.kind === "events" ? [state.events, state.evAll] : [state[op.kind]]) for (const x of l) if (x.id === id) x.visibility = op.data.visibility || "private";
  }
  if (op.op !== "delete" && op.data && "style" in op.data) { // an item's own look (colors, border, picture pointer...)
    const id = op.op === "create" ? op.tmp : idOf(op);
    for (const l of op.kind === "events" ? [state.events, state.evAll] : [state[op.kind]]) for (const x of l) if (x.id === id) x.style = op.data.style || undefined;
  }
}
function applyBasics(op) {
  const id = op.op === "create" ? op.tmp : idOf(op), d = op.data || {}, now = new Date().toISOString();
  if (op.op === "delete") {
    state[op.kind] = state[op.kind].filter((x) => x.id !== id);
    if (op.kind === "events") state.evAll = state.evAll.filter((x) => x.id !== id);
    if (op.kind === "projects") state.portions = state.portions.filter((x) => x.project_id !== id);
    return;
  }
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
  } else if (op.kind === "projects" || op.kind === "portions" || op.kind === "lists") {
    applyContainer(op, id, d, now);
  } else if (op.op === "create") { // events: state.events holds expanded occurrences
    const rep = d.repeat && d.repeat !== "none" ? d.repeat : null;
    state.evAll.push({ id, title: d.title, start: d.start, end: d.end || null, location: d.location || "", notes: d.notes || "", tags: lower(d.tags), repeat: rep, until: d.until || null });
    state.events.push({ id, title: d.title, start: d.start, end: d.end || null, location: d.location || "", notes: d.notes || "", tags: lower(d.tags), repeat: rep, until: d.until || null, allDay: d.start.length === 10, recurring: !!rep, seriesStart: d.start, seriesEnd: d.end || null });
  } else {
    const s = state.evAll.find((x) => x.id === id); // the series record: dates change on screen at once, even for repeating events
    if (s) {
      for (const k of ["title", "location", "notes"]) if (k in d) s[k] = d[k];
      if ("tags" in d) s.tags = lower(d.tags);
      if ("start" in d) { s.start = d.start; s.end = d.end || null; }
      if ("repeat" in d) s.repeat = d.repeat === "none" ? null : d.repeat;
      if ("until" in d) s.until = d.until || null;
    }
    for (const e of state.events.filter((x) => x.id === id)) {
      for (const k of ["title", "location", "notes"]) if (k in d) e[k] = d[k];
      if ("tags" in d) e.tags = lower(d.tags);
      // Repeating events get their new dates/times from the server on the next sync.
      if (!e.recurring && "start" in d) Object.assign(e, { start: d.start, end: d.end || null, allDay: d.start.length === 10, seriesStart: d.start, seriesEnd: d.end || null });
    }
  }
}
// Projects and portions hold their contents as `links` ("task:12", "event:3", "note:5", and "portion:2" on a portion).
// Edits to them are deltas (link_add / link_remove), so two devices adding different things don't overwrite each other.
const withLinks = (cur, d) => { const rem = new Set(d.link_remove || []); return [...new Set([...cur.filter((r) => !rem.has(r)), ...(d.link_add || [])])]; };
function applyContainer(op, id, d, now) {
  const list = state[op.kind], isP = op.kind !== "portions"; // projects and lists have a description; portions have notes and a project
  if (op.op === "create") {
    const o = { id, name: d.name, links: withLinks([], d), created: now, updated: now };
    if (isP) o.description = d.description || ""; else Object.assign(o, { project_id: d.project_id, notes: d.notes || "" });
    list.push(o);
    return;
  }
  const o = list.find((x) => x.id === id);
  if (!o) return;
  if ("name" in d) o.name = d.name;
  if (isP && "description" in d) o.description = d.description;
  if (!isP && "notes" in d) o.notes = d.notes;
  if (d.link_add || d.link_remove) o.links = withLinks(o.links, d);
}
function mergeData(a, b) { // folds a later edit into an earlier unsent one
  const { link_add: add2 = [], link_remove: rem2 = [], ...rest } = b;
  Object.assign(a, rest);
  if (add2.length || rem2.length || a.link_add || a.link_remove) {
    const add1 = a.link_add || [], rem1 = a.link_remove || [];
    a.link_add = [...new Set([...add1.filter((r) => !rem2.includes(r)), ...add2])];
    a.link_remove = [...new Set([...rem1.filter((r) => !add2.includes(r)), ...rem2])];
  }
  return a;
}
// Items made this session have negative ids until the server answers. By send time some are real: swap those in.
const realRef = (r) => { const m = /^([a-z]+):(-\d+)$/.exec(r); return m && state.tmpReal[m[2]] ? m[1] + ":" + state.tmpReal[m[2]] : r; };
function wire(o) {
  const d = o.data;
  if (!d || !(d.project_id < 0 || d.link_add || d.link_remove)) return o;
  const n = { ...d };
  if (n.project_id < 0 && state.tmpReal[n.project_id]) n.project_id = state.tmpReal[n.project_id];
  for (const f of ["link_add", "link_remove"]) if (n[f]) n[f] = n[f].map(realRef);
  return { ...o, data: n };
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const norm = (k, v) => k === "tags" ? lower(v) : k === "visibility" ? (v || "private") : ["due", "end", "repeat", "until"].includes(k) ? (v === "" || v === "none" || v == null ? null : v) : v;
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
      state.queue = state.queue.filter((o) => o.opId !== cr.opId && o.ref !== cr.opId && !(cr.kind === "projects" && o.data?.project_id === cr.tmp));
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
    mergeData(prev.data, op.data);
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
      const r = await api("/api/sync", { method: "POST", body: { ops: batch.map(wire), from: shift(center, -92), to: shift(center, 400) } });
      state.queue = state.queue.filter((o) => !state.sent.has(o.opId));
      for (const o of batch) if (o.op === "create" && r.created[o.opId]) state.tmpReal[o.tmp] = r.created[o.opId];
      Object.assign(state, { tasks: r.tasks, notes: r.notes, events: r.events, projects: r.projects || [], portions: r.portions || [], lists: r.lists || [], evAll: r.eventsAll || [], today: r.today, now: r.now, win: [r.from, r.to], map: { ...state.map, ...r.created } });
      state.base = JSON.parse(JSON.stringify({ tasks: r.tasks, notes: r.notes, events: r.events, projects: state.projects, portions: state.portions, lists: state.lists }));
      Theme.assets.preload(Theme.refsIn([state.tasks, state.notes, state.evAll, state.projects, state.portions])).then((any) => { if (any) render(); });
      // What was on screen under a temporary id now has its real one.
      const real = (n) => state.tmpReal[n] || n;
      if (state.openProject < 0 && state.tmpReal[state.openProject]) { state.openProject = state.tmpReal[state.openProject]; history.replaceState(null, "", "#project=" + state.openProject); }
      if (state.openList < 0 && state.tmpReal[state.openList]) { state.openList = state.tmpReal[state.openList]; history.replaceState(null, "", "#list=" + state.openList); }
      for (const v in state.scope) { const m = /^([ps]):(-\d+)$/.exec(state.scope[v]); if (m) state.scope[v] = m[1] + ":" + real(m[2]); }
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
const load = () => { refreshFriends(); return sync(); };
// Best-effort send when the tab is hidden or closed. The queue is kept until a normal sync confirms it,
// so if this request is cut off the edits are simply sent again (the server skips what it already applied).
function flushOnExit() {
  if (!state.queue.length || state.syncing || $("#app").hidden || !state.month || !state.profile) return;
  const body = JSON.stringify({ ops: state.queue.slice(0, 200).map(wire), from: shift(state.month, -92), to: shift(state.month, 400) });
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
const ico = (kind, s) => { const i = Theme.icon(kind, s); return i ? `<span class="ico">${esc(i)}</span>` : ""; };
function taskHTML(t, extra = "") {
  const b = bucket(t);
  const due = t.due ? `<span class="${b === "overdue" ? "late" : b === "today" ? "soon" : ""}">${esc(dueLabel(t))}</span>` : "";
  const bits = [due, t.repeat ? `<span>Repeats ${t.repeat}</span>` : "", t.priority === "low" ? "<span class=\"lowpri\">Low priority</span>" : "", visBadge(t), extra,
    ...t.tags.map((x) => `<span>#${esc(x)}</span>`)].filter(Boolean).join("");
  return `<article class="task ${b} p-${t.priority}${t.done ? " done" : ""}" data-id="${t.id}"${Theme.sx("task", t.style)}>
    <button class="check" aria-label="${t.done ? "Mark not done" : "Mark done"}">${t.done ? "✓" : ""}</button>
    <div><div class="title">${ico("task", t.style)}${esc(t.text)}</div>${bits ? `<div class="meta">${bits}</div>` : ""}${t.notes ? `<div class="notes">${esc(t.notes)}</div>` : ""}</div>
    <button class="edit">Edit</button></article>`;
}
function counts(list = state.tasks) {
  const c = { open: 0, today: 0, overdue: 0, done: 0 };
  for (const t of list) {
    const b = bucket(t);
    if (b === "done") c.done++; else c.open++;
    if (b === "overdue") c.overdue++; if (b === "today") c.today++;
  }
  return c;
}
// The main Tasks view: tasks that are in a project sit under that project's header, everything else comes first. Inside each block the
// tasks are grouped High / Normal / Low. Done tasks go in one block at the bottom. Tasks that live in a list are left out (they show in
// the Lists tab) unless "Show … in lists" is on.
const PRI_LABEL = { high: "High priority", normal: "Normal priority", low: "Low priority" };
const listedRefs = () => new Set(state.lists.flatMap((l) => l.links));
function projectHomes() { // "task:12" -> the projects that hold it, in name order (the first one is where it is shown)
  const home = new Map();
  for (const p of [...state.projects].sort(byName)) for (const r of projectRefs(p.id)) if (r.startsWith("task:")) { const h = home.get(r); h ? h.push(p) : home.set(r, [p]); }
  return home;
}
function secHTML(key, title, n, body, { pid, cls = "" } = {}) {
  const off = state.collapsed.has(key);
  return `<section class="psec ${cls}${off ? " off" : ""}"><header class="sechead"><button type="button" class="sectoggle" data-sec="${esc(key)}" aria-expanded="${!off}"><span class="caret" aria-hidden="true">▾</span><span class="sectitle">${title}</span><span class="count">${n}</span></button>${pid ? `<button type="button" class="secopen" data-open="${pid}">Open project ›</button>` : ""}</header>${off ? "" : body}</section>`;
}
function priGroups(list, card) {
  return ["high", "normal", "low"].map((pr) => {
    const l = list.filter((t) => t.priority === pr);
    return l.length ? `<section class="pgroup ${pr}"><h3><span class="pdot" aria-hidden="true"></span>${PRI_LABEL[pr]}<span class="count">${l.length}</span></h3>${l.map(card).join("")}</section>` : "";
  }).join("");
}
function renderTasks() {
  const inScope = memberOf(state.scope.tasks), inLists = listedRefs(), hide = state.showListed ? new Set() : inLists;
  const scoped = state.tasks.filter((t) => inScope("task:" + t.id)), all = scoped.filter((t) => !hide.has("task:" + t.id)), q = state.q.toLowerCase(), c = counts(all);
  const listedN = scoped.filter((t) => inLists.has("task:" + t.id)).length, sl = $("#showListed");
  sl.hidden = !listedN; sl.textContent = state.showListed ? "Hide list items" : `Show ${listedN} in lists`; sl.setAttribute("aria-pressed", String(state.showListed));
  const chips = [["open", "Open", c.open], ["today", "Today", c.today + c.overdue], ["overdue", "Overdue", c.overdue], ["done", "Done", c.done], ["all", "All", all.length]];
  $("#chips").innerHTML = chips.map(([k, l, n]) => `<button class="chip" data-f="${k}" aria-pressed="${state.filter === k}">${l} ${n}</button>`).join("");
  const tags = [...new Set(all.flatMap((t) => t.tags))].sort();
  $("#tags").innerHTML = tags.map((x) => `<button class="tagbtn" data-tag="${esc(x)}" aria-pressed="${state.tag === x}">#${esc(x)}</button>`).join("");

  const shown = all.filter((t) => {
    const b = bucket(t);
    const ok = { open: b !== "done", today: b === "today" || b === "overdue", overdue: b === "overdue", done: b === "done", all: true }[state.filter];
    return ok && (!state.tag || t.tags.includes(state.tag)) && (!q || (t.text + " " + t.notes).toLowerCase().includes(q));
  }).sort(byDue);

  const home = projectHomes(), names = (l) => l.map((x) => esc(x.name)).join(", ");
  const card = (t) => {
    const hs = home.get("task:" + t.id) || [], ls = state.lists.filter((l) => l.links.includes("task:" + t.id));
    const chips2 = [t.done && hs.length ? `<span>${esc(hs[0].name)}</span>` : !t.done && hs.length > 1 ? `<span>Also in ${names(hs.slice(1))}</span>` : "", ls.length ? `<span>List: ${names(ls)}</span>` : ""];
    return taskHTML(t, chips2.filter(Boolean).join(""));
  };
  const open = shown.filter((t) => !t.done), done = shown.filter((t) => t.done).sort((a, b) => (b.completed || "").localeCompare(a.completed || ""));
  const free = [], byProj = new Map();
  for (const t of open) {
    const hs = home.get("task:" + t.id);
    if (!hs) free.push(t); else { const l = byProj.get(hs[0].id); l ? l.push(t) : byProj.set(hs[0].id, [t]); }
  }
  let html = "";
  if (free.length) html += byProj.size ? secHTML("none", "No project", free.length, priGroups(free, card), { cls: "free" }) : priGroups(free, card);
  for (const p of [...state.projects].sort(byName)) { const l = byProj.get(p.id); if (l) html += secHTML("p" + p.id, esc(p.name), l.length, priGroups(l, card), { pid: p.id, cls: "proj" }); }
  if (done.length) html += secHTML("done", "Done", done.length, done.map(card).join(""), { cls: "donesec" });
  $("#list").innerHTML = html || `<p class="empty">${all.length ? "Nothing matches this filter." : state.tasks.length ? (listedN ? "Everything is in a list. Open the Lists tab, or use Show … in lists." : "No tasks here yet.") : "No tasks yet. Add one above."}</p>`;
}

// ---------- calendar ----------
const byStart = (a, b) => a.start.localeCompare(b.start) || a.title.localeCompare(b.title);
const allEventsOn = (d) => state.events.filter((e) => e.start.slice(0, 10) <= d && (e.end || e.start).slice(0, 10) >= d).sort(byStart);
const allTasksOn = (d) => state.tasks.filter((t) => !t.done && dpart(t) === d);
const eventsOn = allEventsOn; // the header summary counts everything; the month grid shadows these with scoped versions
function evTime(e) {
  const sd = e.start.slice(0, 10), ed = (e.end || e.start).slice(0, 10);
  if (e.allDay) return sd === ed ? "All day" : `All day, ${sd} to ${ed}`;
  if (!e.end) return e.start.slice(11);
  return sd === ed ? `${e.start.slice(11)}–${e.end.slice(11)}` : `${e.start} to ${e.end}`;
}
function eventHTML(e) {
  const bits = [`<span>${esc(evTime(e))}</span>`, e.location ? `<span>${esc(e.location)}</span>` : "", e.recurring ? `<span>Repeats ${e.repeat}</span>` : "", visBadge(e),
    ...e.tags.map((x) => `<span>#${esc(x)}</span>`)].filter(Boolean).join("");
  return `<article class="task event" data-id="${e.id}"${Theme.sx("event", e.style)}><span class="dot"></span>
    <div><div class="title">${ico("event", e.style)}${esc(e.title)}</div><div class="meta">${bits}</div>${e.notes ? `<div class="notes">${esc(e.notes)}</div>` : ""}</div>
    <button class="edit">Edit</button></article>`;
}
function renderCal() {
  const first = state.month, [from] = gridRange(first), mo = first.slice(0, 7), inScope = memberOf(state.scope.cal);
  const eventsOn = (d) => allEventsOn(d).filter((e) => inScope("event:" + e.id)), tasksOn = (d) => allTasksOn(d).filter((t) => inScope("task:" + t.id));
  $("#monthLabel").textContent = new Date(first + "T00:00:00Z").toLocaleDateString(undefined, { month: "long", year: "numeric", timeZone: "UTC" });
  let html = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((d) => `<div class="dow">${d}</div>`).join("");
  for (let i = 0; i < 42; i++) {
    const d = shift(from, i), ev = eventsOn(d), tk = tasksOn(d);
    const items = [
      ...ev.map((e) => `<div class="chip-ev${e.allDay ? " allday" : ""}"${Theme.chipSx(e.style)}>${!e.allDay && e.start.slice(0, 10) === d ? esc(e.start.slice(11)) + " " : ""}${esc(e.title)}</div>`),
      ...tk.map((t) => `<div class="chip-tk"${Theme.chipSx(t.style)}>${esc(t.text)}</div>`),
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
  const bits = [n.pinned ? "<span>Pinned</span>" : "", visBadge(n), `<span>${esc(new Date(n.updated).toLocaleDateString())}</span>`, ...n.tags.map((x) => `<span>#${esc(x)}</span>`)].filter(Boolean).join("");
  return `<article class="note${n.pinned ? " pinned" : ""}" data-id="${n.id}"${Theme.sx("note", n.style)}>
    <div><div class="title">${ico("note", n.style)}${esc(n.title)}</div><div class="meta">${bits}</div>${snip ? `<div class="snippet">${esc(snip.slice(0, 160))}${snip.length > 160 ? "…" : ""}</div>` : ""}</div>
    <button class="edit">Open</button></article>`;
}
function renderNotes() {
  const q = state.nq.toLowerCase();
  const tags = [...new Set(state.notes.flatMap((n) => n.tags))].sort();
  $("#noteTags").innerHTML = tags.map((x) => `<button class="tagbtn" data-tag="${esc(x)}" aria-pressed="${state.ntag === x}">#${esc(x)}</button>`).join("");
  const inScope = memberOf(state.scope.notes);
  const shown = state.notes
    .filter((n) => inScope("note:" + n.id) && (!state.ntag || n.tags.includes(state.ntag)) && (!q || `${n.title} ${n.body} ${n.tags.join(" ")}`.toLowerCase().includes(q)))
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
  for (const v of ["tasks", "cal", "notes", "lists", "projects", "hooks"]) $("#view-" + v).hidden = state.view !== v;
  renderScopes();
  if (state.view === "tasks") renderTasks();
  else if (state.view === "cal") renderCal();
  else if (state.view === "notes") renderNotes();
  else if (state.view === "lists") renderLists();
  else if (state.view === "hooks") renderHooks();
  else renderProjects();
}

// ---------- projects ----------
// A project holds tasks, events and notes (project.links) and is split into portions. A portion links to tasks, events, notes
// and other portions. Items don't know their project: membership lives only in these links.
const byName = (a, b) => a.name.localeCompare(b.name);
const portionsOf = (pid) => state.portions.filter((s) => s.project_id === pid).sort((a, b) => a.id - b.id);
const taskById = (id) => state.tasks.find((t) => t.id === id);
const noteById = (id) => state.notes.find((n) => n.id === id);
// One record per event (the series), in the shape the event dialog and cards expect.
function evById(id) {
  const s = state.evAll.find((e) => e.id === id);
  return s ? { ...s, allDay: s.start.length === 10, recurring: !!s.repeat, seriesStart: s.start, seriesEnd: s.end || null } : state.events.find((e) => e.id === id);
}
// Containers are named by a prefix: p:<id> project, s:<id> portion, l:<id> list.
const container = (c) => (c[0] === "p" ? state.projects : c[0] === "l" ? state.lists : state.portions).find((x) => x.id === Number(c.slice(2)));
const containerKind = (c) => (c[0] === "p" ? "projects" : c[0] === "l" ? "lists" : "portions");
const projectRefs = (pid) => new Set([...(state.projects.find((p) => p.id === pid)?.links || []), ...portionsOf(pid).flatMap((s) => s.links)].filter((r) => !r.startsWith("portion:")));
// Which project / portion holds this item.
const containersOf = (ref) => [...state.projects.filter((p) => p.links.includes(ref)).map((p) => "p:" + p.id), ...state.portions.filter((s) => s.links.includes(ref)).map((s) => "s:" + s.id)];
// A filter: returns a function that says whether an item ("task:12") is in the chosen project or portion.
function memberOf(scope) {
  if (!scope) return () => true;
  if (scope === "none") { const any = new Set([...state.projects, ...state.portions].flatMap((x) => x.links)); return (r) => !any.has(r); }
  const id = Number(scope.slice(2));
  const set = scope[0] === "p" ? projectRefs(id) : new Set(state.portions.find((s) => s.id === id)?.links || []);
  return (r) => set.has(r);
}
function scopeOptions() {
  let h = `<option value="">All items</option><option value="none">Not in a project</option>`;
  for (const p of [...state.projects].sort(byName))
    h += `<optgroup label="${esc(p.name)}"><option value="p:${p.id}">Whole project</option>${portionsOf(p.id).map((s) => `<option value="s:${s.id}">${esc(s.name)}</option>`).join("")}</optgroup>`;
  return h;
}
function renderScopes() {
  const h = scopeOptions(), valid = new Set(["", "none", ...state.projects.map((p) => "p:" + p.id), ...state.portions.map((s) => "s:" + s.id)]);
  for (const sel of document.querySelectorAll("select.scope")) {
    const v = sel.dataset.view;
    if (!valid.has(state.scope[v])) state.scope[v] = "";
    sel.hidden = !state.projects.length;
    if (sel._h !== h) { sel.innerHTML = h; sel._h = h; }
    sel.value = state.scope[v];
  }
}
document.addEventListener("change", (e) => { if (e.target.matches("select.scope")) { state.scope[e.target.dataset.view] = e.target.value; render(); } });

// "Projects" checklist inside the task, event and note dialogs. Saving turns each change into an edit on that project or portion.
function pickRender(box, ref, preset) {
  const orig = new Set(ref ? containersOf(ref) : []), on = new Set(orig);
  if (preset) on.add(preset);
  box._orig = orig;
  box.hidden = !state.projects.length;
  box.querySelector(".picks").innerHTML = [...state.projects].sort(byName).map((p) =>
    `<div class="pk"><label class="inline"><input type="checkbox" value="p:${p.id}"${on.has("p:" + p.id) ? " checked" : ""}> ${esc(p.name)}</label>` +
    portionsOf(p.id).map((s) => `<label class="inline sub"><input type="checkbox" value="s:${s.id}"${on.has("s:" + s.id) ? " checked" : ""}> ${esc(s.name)}</label>`).join("") + "</div>").join("");
}
// "Lists" checklist in the task dialog (tasks only: a list holds nothing else).
function pickRenderLists(box, ref, preset) {
  const orig = new Set(ref ? state.lists.filter((l) => l.links.includes(ref)).map((l) => "l:" + l.id) : []), on = new Set(orig);
  if (preset) on.add(preset);
  box._orig = orig; box.hidden = !state.lists.length;
  box.querySelector(".picks").innerHTML = [...state.lists].sort(byName).map((l) => `<label class="inline"><input type="checkbox" value="l:${l.id}"${on.has("l:" + l.id) ? " checked" : ""}> ${esc(l.name)}</label>`).join("");
}
function pickSave(box, ref) {
  const now = new Set([...box.querySelectorAll("input:checked")].map((i) => i.value)), was = box._orig || new Set();
  for (const c of new Set([...now, ...was])) {
    if (now.has(c) === was.has(c)) continue;
    const t = container(c);
    if (t) queueOp({ kind: containerKind(c), op: "update", ...tgt(t), data: now.has(c) ? { link_add: [ref] } : { link_remove: [ref] } });
  }
}

function navProject(id) {
  history.pushState(null, "", id > 0 ? "#project=" + id : location.pathname + location.search);
  state.openProject = id || null;
  if (id) state.view = "projects";
  render();
}
function navList(id) {
  history.pushState(null, "", id > 0 ? "#list=" + id : location.pathname + location.search);
  state.openList = id || null;
  if (id) state.view = "lists";
  render();
}
function routeHash() {
  const m = /^#project=(\d+)$/.exec(location.hash), l = /^#list=(\d+)$/.exec(location.hash);
  if (m) { state.view = "projects"; state.openProject = Number(m[1]); } else state.openProject = null;
  if (l) { state.view = "lists"; state.openList = Number(l[1]); } else state.openList = null;
  if (state.today) render();
}
function projStats(p) {
  let open = 0, ev = 0, nt = 0;
  for (const r of projectRefs(p.id)) {
    const [k, id] = [r.split(":")[0], Number(r.split(":")[1])];
    if (k === "task") { const t = taskById(id); if (t && !t.done) open++; } else if (k === "event") { if (evById(id)) ev++; } else if (k === "note" && noteById(id)) nt++;
  }
  const n = portionsOf(p.id).length, pl = (x, w) => `${x} ${w}${x === 1 ? "" : "s"}`;
  return [pl(n, "portion"), pl(open, "open task"), pl(ev, "event"), pl(nt, "note")];
}
function projectCardHTML(p) {
  const d = p.description.replace(/\s+/g, " ").trim();
  return `<article class="note proj" data-id="${p.id}"${Theme.sx("project", p.style)}><div><div class="title">${ico("project", p.style)}${esc(p.name)}</div>
    <div class="meta">${projStats(p).map((x) => `<span>${x}</span>`).join("")}</div>${d ? `<div class="snippet">${esc(d.slice(0, 160))}${d.length > 160 ? "…" : ""}</div>` : ""}</div>
    <button class="edit">Open</button></article>`;
}
function itemRow(ref, from) {
  const [k, sid] = ref.split(":"), id = Number(sid);
  const card = k === "task" ? (taskById(id) ? taskHTML(taskById(id)) : "") : k === "event" ? (evById(id) ? eventHTML(evById(id)) : "") : noteById(id) ? noteHTML(noteById(id)) : "";
  return card && `<div class="pitem" data-ref="${ref}" data-from="${from}">${card}<button type="button" class="unlink" title="Take out of here" aria-label="Take out of here">×</button></div>`;
}
function portionHTML(s) {
  const items = s.links.filter((r) => !r.startsWith("portion:")).map((r) => itemRow(r, "s:" + s.id)).join("");
  const nm = (x) => esc(x.name) + (x.project_id !== s.project_id ? ` (${esc(state.projects.find((p) => p.id === x.project_id)?.name || "")})` : "");
  const outs = s.links.filter((r) => r.startsWith("portion:")).map((r) => state.portions.find((x) => x.id === Number(r.slice(8)))).filter(Boolean);
  const backs = state.portions.filter((x) => x.links.includes("portion:" + s.id));
  const chips = outs.map((x) => `<span class="lchip"><button type="button" data-goto="${x.id}">→ ${nm(x)}</button><button type="button" class="lx" data-cut="portion:${x.id}" data-from="s:${s.id}" aria-label="Remove link">×</button></span>`)
    .concat(backs.map((x) => `<span class="lchip back"><button type="button" data-goto="${x.id}">← ${nm(x)}</button></span>`)).join("");
  return `<section class="portion" id="portion-${s.id}" data-id="${s.id}"${Theme.sx("portion", s.style)}>
    <div class="row"><h3>${ico("portion", s.style)}${esc(s.name)}</h3><span class="grow"></span><button type="button" data-act="plink">Link…</button><button type="button" data-act="pedit">Edit</button></div>
    ${s.notes ? `<p class="pnotes">${esc(s.notes)}</p>` : ""}${chips ? `<div class="lchips">${chips}</div>` : ""}
    ${items || (chips ? "" : `<p class="empty small">Nothing linked yet. Use Link… to add tasks, events, notes or other portions.</p>`)}</section>`;
}
function renderProjects() {
  const p = state.openProject && state.projects.find((x) => x.id === state.openProject);
  if (state.openProject && !p) { state.openProject = null; if (location.hash) history.replaceState(null, "", location.pathname + location.search); } // it was deleted
  $("#projListWrap").hidden = !!p; $("#projDetail").hidden = !p;
  if (!p) {
    const q = $("#projSearch").value.toLowerCase();
    const l = [...state.projects].filter((x) => !q || `${x.name} ${x.description}`.toLowerCase().includes(q)).sort(byName);
    $("#projects").innerHTML = l.length ? l.map(projectCardHTML).join("") : `<p class="empty">${state.projects.length ? "No projects match." : "No projects yet. A project collects tasks, events and notes in one place."}</p>`;
    return;
  }
  $("#projName").innerHTML = ico("project", p.style) + esc(p.name);
  $("#projHead").setAttribute("style", Theme.cssText("project", p.style));
  $("#projDesc").textContent = p.description; $("#projDesc").hidden = !p.description;
  const direct = p.links.map((r) => itemRow(r, "p:" + p.id)).join(""), ss = portionsOf(p.id);
  $("#projBody").innerHTML = `<section class="group"><h2>In this project</h2>${direct || `<p class="empty small">No tasks, events or notes directly in the project.</p>`}</section>
    <section class="group"><h2>Portions</h2>${ss.map(portionHTML).join("") || `<p class="empty small">No portions yet. Portions split a project into parts and can link to each other.</p>`}</section>`;
}

// ---------- lists ----------
// A list is a named set of tasks (list.links = ["task:12", ...]), like a shopping list. A task in any list is left out of the main Tasks view.
const listItems = (l) => l.links.map((r) => taskById(Number(r.slice(5)))).filter(Boolean);
function listCounts(l) { const ts = listItems(l), done = ts.filter((t) => t.done).length; return { total: ts.length, done, open: ts.length - done }; }
function listCardHTML(l) {
  const n = listCounts(l), d = l.description.replace(/\s+/g, " ").trim(), pct = n.total ? Math.round((n.done / n.total) * 100) : 0;
  return `<article class="note proj lcard" data-id="${l.id}"><div><div class="title">${esc(l.name)}</div>
    <div class="meta"><span>${n.open} to do</span><span>${n.done} done</span></div>${n.total ? `<div class="lbar" aria-hidden="true"><i style="width:${pct}%"></i></div>` : ""}${d ? `<div class="snippet">${esc(d.slice(0, 160))}${d.length > 160 ? "…" : ""}</div>` : ""}</div>
    <button class="edit">Open</button></article>`;
}
function listItemHTML(t) {
  const late = bucket(t) === "overdue", bits = [t.due ? `<span class="${late ? "late" : ""}">${esc(dueLabel(t))}</span>` : "", t.notes ? `<span>${esc(t.notes.split("\n")[0].slice(0, 60))}</span>` : "", ...t.tags.map((x) => `<span>#${esc(x)}</span>`)].filter(Boolean).join("");
  return `<div class="litem${t.done ? " done" : ""}${t.priority === "high" ? " hi" : ""}" data-id="${t.id}"><button type="button" class="check" aria-label="${t.done ? "Mark not done" : "Mark done"}">${t.done ? "✓" : ""}</button>
    <div class="ltext"><div class="title">${esc(t.text)}</div>${bits ? `<div class="meta">${bits}</div>` : ""}</div>
    <button type="button" class="edit">Edit</button><button type="button" class="lrm" title="Take off this list" aria-label="Take off this list">×</button></div>`;
}
function renderLists() {
  const l = state.openList && state.lists.find((x) => x.id === state.openList);
  if (state.openList && !l) { state.openList = null; if (location.hash) history.replaceState(null, "", location.pathname + location.search); } // it was deleted
  $("#listsWrap").hidden = !!l; $("#listDetail").hidden = !l;
  if (!l) {
    const q = $("#listSearch").value.toLowerCase();
    const ls = [...state.lists].filter((x) => !q || `${x.name} ${x.description}`.toLowerCase().includes(q)).sort(byName);
    $("#lists").innerHTML = ls.length ? ls.map(listCardHTML).join("") : `<p class="empty">${state.lists.length ? "No lists match." : "No lists yet. A list is a set of tasks, like groceries. Its tasks stay out of your main task list."}</p>`;
    return;
  }
  $("#listName").textContent = l.name;
  $("#listDesc").textContent = l.description; $("#listDesc").hidden = !l.description;
  const ts = listItems(l).sort((a, b) => (a.created || "").localeCompare(b.created || "") || a.id - b.id), open = ts.filter((t) => !t.done), done = ts.filter((t) => t.done);
  $("#lClear").hidden = !done.length;
  $("#listBody").innerHTML = ts.length ? open.map(listItemHTML).join("") + (done.length ? `<h3 class="lsub">Checked off<span class="count">${done.length}</span></h3>${done.map(listItemHTML).join("")}` : "")
    : `<p class="empty small">Nothing on this list yet. Add an item above.</p>`;
}
function openListDlg(l) {
  state.editingList = l;
  $("#liHead").textContent = l ? "Edit list" : "New list";
  $("#liName").value = l?.name || ""; $("#liDesc").value = l?.description || "";
  $("#liDel").hidden = !l;
  $("#lidlg").showModal();
}

// ---------- project, portion and link dialogs ----------
function openProjectDlg(p) {
  state.editingProject = p; loadDraft(p);
  $("#prHead").textContent = p ? "Edit project" : "New project";
  $("#prName").value = p?.name || ""; $("#prDesc").value = p?.description || "";
  $("#prDel").hidden = !p;
  $("#prdlg").showModal();
}
function openPortionDlg(s) {
  state.editingPortion = s; loadDraft(s);
  $("#poHead").textContent = s ? "Edit portion" : "New portion";
  $("#poName").value = s?.name || ""; $("#poNotes").value = s?.notes || "";
  $("#poDel").hidden = !s;
  $("#podlg").showModal();
}
function openLink(target) {
  const c = container(target);
  if (!c) return;
  state.link = { target, orig: new Set(c.links), now: new Set(c.links) };
  $("#lkHead").textContent = target[0] === "l" ? `Add tasks to “${c.name}”` : `Link to “${c.name}”`; $("#lkQ").value = "";
  renderLink(); $("#lkdlg").showModal();
}
function renderLink() {
  const { target, now } = state.link, q = $("#lkQ").value.toLowerCase(), isPortion = target[0] === "s", tasksOnly = target[0] === "l", self = isPortion ? Number(target.slice(2)) : 0;
  const row = (ref, text, sub) => `<label class="inline lkrow"><input type="checkbox" data-ref="${ref}"${now.has(ref) ? " checked" : ""}><span>${esc(text)}${sub ? `<small>${esc(sub)}</small>` : ""}</span></label>`;
  const sec = (title, rows) => rows.length ? `<h3>${title}</h3>${rows.slice(0, 150).join("")}${rows.length > 150 ? `<p class="hint">Showing 150 of ${rows.length}. Search to narrow it down.</p>` : ""}` : "";
  const hit = (s) => !q || s.toLowerCase().includes(q);
  const pname = (id) => state.projects.find((p) => p.id === id)?.name || "";
  const rows = {
    portion: isPortion ? [...state.portions].filter((s) => s.id !== self && hit(s.name + " " + pname(s.project_id))).sort((a, b) => pname(a.project_id).localeCompare(pname(b.project_id)) || a.id - b.id).map((s) => row("portion:" + s.id, s.name, pname(s.project_id))) : [],
    task: [...state.tasks].filter((t) => hit(t.text + " " + t.notes)).sort((a, b) => Number(a.done) - Number(b.done) || byDue(a, b)).map((t) => row("task:" + t.id, t.text, t.done ? "Done" : t.due ? dueLabel(t) : "")),
    event: tasksOnly ? [] : [...state.evAll].filter((e) => hit(e.title + " " + e.location)).sort(byStart).map((e) => row("event:" + e.id, e.title, e.start.slice(0, 10) + (e.repeat ? ", repeats " + e.repeat : ""))),
    note: tasksOnly ? [] : [...state.notes].filter((n) => hit(n.title + " " + n.body)).sort((a, b) => b.updated.localeCompare(a.updated)).map((n) => row("note:" + n.id, n.title, "")),
  };
  $("#lkList").innerHTML = (sec("Portions", rows.portion) + sec("Tasks", rows.task) + sec("Events", rows.event) + sec("Notes", rows.note)) || `<p class="empty small">Nothing matches.</p>`;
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
function openDialog(t, preset) {
  state.editing = t; loadDraft(t);
  $("#dlgTitle").textContent = t ? "Edit task" : "New task";
  $("#fText").value = t ? t.text : $("#quickText").value;
  $("#fDate").value = t?.due ? t.due.slice(0, 10) : "";
  $("#fTime").value = t?.due?.length > 10 ? t.due.slice(11) : "";
  $("#fPri").value = t?.priority || "normal";
  $("#fRep").value = t?.repeat || "none";
  $("#fTags").value = t ? t.tags.join(", ") : "";
  $("#fNotes").value = t?.notes || "";
  $("#fVis").value = t?.visibility || "private";
  $("#fDel").hidden = !t;
  pickRender($("#fPick"), t ? "task:" + t.id : null, preset);
  pickRenderLists($("#fListPick"), t ? "task:" + t.id : null);
  $("#dlg").showModal();
}

// The look of whatever the open dialog is editing. Opening a dialog loads it, "Style…" edits it, saving writes it along with the rest.
function loadDraft(item) { state.draft = item && item.style ? JSON.parse(JSON.stringify(item.style)) : null; state.draftDirty = false; }
const withDraft = (body) => { if (state.draftDirty) body.style = state.draft; return body; };

// ---------- event dialog ----------
function syncEvent() {
  $("#eSTL").hidden = $("#eETL").hidden = $("#eAll").checked;
  $("#eUL").hidden = $("#eRep").value === "none";
}
function openEvent(e, day, preset) {
  state.editingEvent = e; loadDraft(e);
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
  $("#eVis").value = e?.visibility || "private";
  $("#eHint").hidden = !e?.recurring;
  $("#eDel").hidden = !e;
  $("#eErr").textContent = "";
  pickRender($("#ePick"), e ? "event:" + e.id : null, preset);
  syncEvent();
  $("#edlg").showModal();
}

// ---------- note dialog ----------
const pickSnap = () => [...document.querySelectorAll("#nPick input:checked")].map((i) => i.value).join();
const noteSnap = () => JSON.stringify([$("#nTitle").value, $("#nBody").value, $("#nTags").value, $("#nPin").checked, $("#nVis").value, pickSnap(), state.draftDirty]);
function openNote(n, preset) {
  state.editingNote = n; loadDraft(n);
  $("#nHead").textContent = n ? "Edit note" : "New note";
  $("#nTitle").value = n ? n.title : "";
  $("#nBody").value = n?.body || "";
  $("#nTags").value = n ? n.tags.join(", ") : "";
  $("#nPin").checked = !!n?.pinned;
  $("#nVis").value = n?.visibility || "private";
  $("#nDel").hidden = !n;
  $("#nErr").textContent = "";
  pickRender($("#nPick"), n ? "note:" + n.id : null, preset);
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
  Object.assign(state, { tasks: [], events: [], notes: [], projects: [], portions: [], lists: [], openList: null, showListed: false, collapsed: new Set(), hooks: [], hooksLoaded: false, evAll: [], today: "", now: "", month: "", sel: "", win: null, map: {}, tmpReal: {}, sent: new Set(),
    tag: null, q: "", nq: "", ntag: null, scope: { tasks: "", cal: "", notes: "" }, base: { tasks: [], notes: [], events: [], projects: [], portions: [], lists: [] } });
  H = null; // a hook being edited belongs to the old profile
  state.friends = null; state.viewing = null; updateFriendBadge();
  state.queue = readQueue(qkey());
  state.tmp = Math.min(0, ...state.queue.map((o) => o.tmp || 0));
  for (const x of ["#list", "#cal", "#dayEvents", "#dayTasks", "#notes", "#projects", "#projBody", "#lists", "#listBody", "#hooks", "#date"]) $(x).textContent = "";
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
  activateProfile(id); renderProfiles();
  if (state.openProject || state.openList) { state.openProject = null; state.openList = null; history.replaceState(null, "", location.pathname + location.search); } // project and list ids belong to one profile
  await load();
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

// ---------- friends ----------
// Friends belong to a profile (its handle), so everything here acts as the profile on screen. The server decides who may see what;
// this panel only sends requests and shows what comes back. Sharing itself is the "Who can see this" picker on each item.
function visBadge(x) { return x && x.visibility === "friends" ? "<span>Friends</span>" : x && x.visibility === "public" ? "<span>Public</span>" : ""; }
const frFail = (e) => { if (e.message !== "unauthorized") $("#frErr").textContent = e.message; };
function updateFriendBadge() {
  const n = state.friends?.incoming.length || 0, b = $("#frBadge");
  b.hidden = !n; b.textContent = n;
}
async function loadFriends() {
  const f = await api("/api/friends");
  state.friends = f; updateFriendBadge();
  if ($("#frdlg").open) renderFriends();
  return f;
}
const refreshFriends = () => loadFriends().catch(() => {}); // quiet: only feeds the badge
function renderFriends() {
  const f = state.friends;
  if (!f) { $("#frWho").textContent = "Loading…"; for (const x of ["#frIn", "#frFriends", "#frOut"]) $(x).innerHTML = ""; return; }
  $("#frAdd").hidden = !f.username;
  $("#frWho").textContent = f.username
    ? `You are @${f.username}. Friends only ever see items you set to “My friends” or “Anyone”.` + (state.queue.length ? ` You have ${state.queue.length} unsent edit${state.queue.length === 1 ? "" : "s"}; sharing changes reach friends after Refresh.` : "")
    : "This profile has no handle yet, so nobody can find or friend it. Add one in Account first.";
  const row = (u, acts, sub) => `<div class="item" data-user="${esc(u)}"><div class="info"><strong>@${esc(u)}</strong>${sub ? `<div class="sub">${sub}</div>` : ""}</div>${acts}</div>`;
  $("#frIn").innerHTML = f.incoming.length ? `<h3>Requests to you</h3>` + f.incoming.map((u) => row(u, '<button data-act="accept" class="primary">Accept</button><button data-act="decline">Decline</button>')).join("") : "";
  $("#frFriends").innerHTML = f.friends.length ? f.friends.map((u) => row(u, '<button data-act="view">See shared</button><button data-act="unfriend" class="danger">Unfriend</button>')).join("")
    : '<p class="hint">No friends yet. Send a request with their handle above.</p>';
  $("#frOut").innerHTML = f.outgoing.length ? `<h3>Waiting for them</h3>` + f.outgoing.map((u) => row(u, '<button data-act="view">See public</button><button data-act="cancel">Cancel</button>', "Request sent")).join("") : "";
}
function sharedHTML(v) {
  const dot = (arr) => arr.filter(Boolean).join("");
  const tasks = v.tasks.map((t) => `<div class="shared"><div class="title${t.done ? " done" : ""}">${esc(t.text)}</div>
    <div class="meta">${dot([t.due ? `<span>${esc(t.due)}</span>` : "", t.priority !== "normal" ? `<span>${esc(t.priority)} priority</span>` : "", t.repeat ? `<span>Repeats ${esc(t.repeat)}</span>` : "", visBadge(t), ...t.tags.map((x) => `<span>#${esc(x)}</span>`)])}</div>
    ${t.notes ? `<div class="notes">${esc(t.notes)}</div>` : ""}</div>`).join("");
  const events = v.events.map((e) => `<div class="shared"><div class="title">${esc(e.title)}</div>
    <div class="meta">${dot([`<span>${esc(e.start.slice(0, 10))} · ${esc(evTime(e))}</span>`, e.location ? `<span>${esc(e.location)}</span>` : "", e.recurring ? `<span>Repeats ${esc(e.repeat)}</span>` : "", visBadge(e), ...e.tags.map((x) => `<span>#${esc(x)}</span>`)])}</div>
    ${e.notes ? `<div class="notes">${esc(e.notes)}</div>` : ""}</div>`).join("");
  const notes = v.notes.map((n) => `<details class="shared"><summary>${esc(n.title)} <span class="meta inline">${dot([visBadge(n), ...n.tags.map((x) => `<span>#${esc(x)}</span>`)])}</span></summary><div class="nbody">${esc(n.body) || '<span class="hint">Empty note</span>'}</div></details>`).join("");
  const sect = (name, html, empty) => `<h3>${name}</h3>${html || `<p class="hint">${empty}</p>`}`;
  const rel = v.relation === "friend" ? "You're friends: showing public and friends-only items." : "Not friends yet: showing public items only.";
  return `<hr><div class="row"><h2>@${esc(v.user)}</h2><span class="grow"></span><button type="button" data-act="hideview">Hide</button></div><p class="hint">${rel} Open tasks, events for the next 30 days, and notes.</p>`
    + sect("Tasks", tasks, "No shared tasks.") + sect(`Events ${esc(v.from)} to ${esc(v.to)}`, events, "No shared events in this range.") + sect("Notes", notes, "No shared notes.");
}
async function viewShared(user) {
  const box = $("#frView");
  box.hidden = false; box.innerHTML = '<hr><p class="hint">Loading…</p>';
  try {
    const v = await api("/u/" + encodeURIComponent(user) + "?kind=all&status=open");
    state.viewing = user; box.innerHTML = sharedHTML(v); box.scrollIntoView({ block: "nearest", behavior: "smooth" });
  } catch (e) { box.hidden = true; state.viewing = null; frFail(e); }
}
async function frAct(path, opts, done) {
  $("#frErr").textContent = "";
  try { const r = await api(path, opts); if (r.message) toast(r.message); await loadFriends(); if (done) done(r); }
  catch (e) { frFail(e); }
}
$("#friends").onclick = async () => {
  $("#frErr").textContent = ""; $("#frView").hidden = true; state.viewing = null;
  renderFriends(); $("#frdlg").showModal();
  try { await loadFriends(); } catch (e) { frFail(e); }
};
$("#frClose").onclick = () => $("#frdlg").close();
$("#frAdd").addEventListener("submit", (e) => {
  e.preventDefault();
  const username = $("#frName").value.trim().toLowerCase().replace(/^@/, "");
  frAct("/api/friends/request", { method: "POST", body: { username } }, () => { $("#frName").value = ""; });
});
$("#frdlg").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-act]");
  if (!b) return;
  const user = b.closest("[data-user]")?.dataset.user, enc = encodeURIComponent(user || ""), act = b.dataset.act;
  const gone = () => { if (state.viewing === user) { $("#frView").hidden = true; state.viewing = null; } };
  if (act === "hideview") { $("#frView").hidden = true; state.viewing = null; }
  else if (act === "view") viewShared(user);
  else if (act === "accept") frAct("/api/friends/respond", { method: "POST", body: { username: user, accept: true } });
  else if (act === "decline") frAct("/api/friends/respond", { method: "POST", body: { username: user, accept: false } });
  else if (act === "cancel") frAct("/api/friends/" + enc, { method: "DELETE" }, gone);
  else if (act === "unfriend") { if (confirm(`Unfriend @${user}? Anything you shared with friends becomes invisible to them again.`)) frAct("/api/friends/" + enc, { method: "DELETE" }, gone); }
});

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
$("#tabs").onclick = (e) => {
  const v = e.target.dataset.view;
  if (!v) return;
  if (state.openProject || state.openList) { state.openProject = null; state.openList = null; history.replaceState(null, "", location.pathname + location.search); } // a tab click always lands on that tab's list
  state.view = v; render();
};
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
$("#list").onclick = (e) => {
  const tog = e.target.closest(".sectoggle"), open = e.target.closest(".secopen");
  if (tog) { const k = tog.dataset.sec; state.collapsed.has(k) ? state.collapsed.delete(k) : state.collapsed.add(k); render(); return; }
  if (open) { navProject(Number(open.dataset.open)); return; }
  taskClick(e);
};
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
  const body = withDraft({ text: $("#fText").value, due: d ? (tm ? `${d} ${tm}` : d) : "", priority: $("#fPri").value, repeat: $("#fRep").value,
    tags: splitTags($("#fTags").value), notes: $("#fNotes").value, visibility: $("#fVis").value });
  const t = state.editing, op = t ? { kind: "tasks", op: "update", ...tgt(t), data: body } : { kind: "tasks", op: "create", data: body };
  if (!t) $("#quickText").value = "";
  queueOp(op);
  pickSave($("#fPick"), "task:" + (t ? t.id : op.tmp));
  pickSave($("#fListPick"), "task:" + (t ? t.id : op.tmp));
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
  const body = withDraft({ title: $("#eTitle").value, start, end, location: $("#eLoc").value, repeat: rep, until: rep === "none" ? "" : $("#eUntil").value,
    tags: splitTags($("#eTags").value), notes: $("#eNotes").value, visibility: $("#eVis").value });
  const op = e ? { kind: "events", op: "update", ...tgt(e), data: body } : { kind: "events", op: "create", data: body };
  queueOp(op);
  pickSave($("#ePick"), "event:" + (e ? e.id : op.tmp));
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
  const body = withDraft({ title: $("#nTitle").value, body: $("#nBody").value, tags: splitTags($("#nTags").value), pinned: $("#nPin").checked, visibility: $("#nVis").value });
  if (!body.title.trim() && !body.body.trim()) { $("#nErr").textContent = "Write something first."; return; }
  // The stale-save guard only applies to a note the server already has, and not while a sync is mid-flight.
  if (n && n.id > 0 && !state.syncing) body.if_updated = n.updated;
  const op = n ? { kind: "notes", op: "update", ...tgt(n), data: body } : { kind: "notes", op: "create", data: body };
  queueOp(op);
  pickSave($("#nPick"), "note:" + (n ? n.id : op.tmp));
  $("#ndlg").close(); toast(n ? "Note saved" : "Note added");
});

// ---------- projects: events ----------
$("#projSearch").oninput = () => renderProjects();
$("#newProject").onclick = () => openProjectDlg(null);
$("#projects").onclick = (e) => { const c = e.target.closest(".proj"); if (c) navProject(Number(c.dataset.id)); };
$("#projBack").onclick = () => navProject(null);
$("#projEdit").onclick = () => openProjectDlg(state.projects.find((p) => p.id === state.openProject));
$("#pNewPortion").onclick = () => openPortionDlg(null);
$("#pLink").onclick = () => openLink("p:" + state.openProject);
$("#pNewNote").onclick = () => openNote(null, "p:" + state.openProject);
$("#pNewEvent").onclick = () => openEvent(null, state.sel || state.today, "p:" + state.openProject);
$("#pQuick").addEventListener("submit", (e) => {
  e.preventDefault();
  const o = parseQuick($("#pQuickText").value);
  if (!o.text) return toast("Type what the task is first.");
  $("#pQuickText").value = "";
  const op = { kind: "tasks", op: "create", data: o };
  queueOp(op);
  queueOp({ kind: "projects", op: "update", ...tgt(state.projects.find((p) => p.id === state.openProject)), data: { link_add: ["task:" + op.tmp] } });
  toast("Task added to the project");
});
$("#projBody").onclick = (e) => {
  const cut = e.target.closest(".unlink, .lx");
  if (cut) {
    const row = cut.closest(".pitem") || cut, ref = cut.dataset.cut || row.dataset.ref, from = row.dataset.from, c = container(from);
    if (c) { queueOp({ kind: containerKind(from), op: "update", ...tgt(c), data: { link_remove: [ref] } }); toast("Taken out. The item itself is kept."); }
    return;
  }
  const go = e.target.closest("[data-goto]");
  if (go) {
    const s = state.portions.find((x) => x.id === Number(go.dataset.goto));
    if (!s) return;
    if (s.project_id !== state.openProject) navProject(s.project_id);
    const el = document.getElementById("portion-" + s.id);
    if (el) { el.scrollIntoView({ behavior: "smooth", block: "start" }); el.classList.add("flash"); setTimeout(() => el.classList.remove("flash"), 1200); }
    return;
  }
  const act = e.target.closest("[data-act]");
  if (act) {
    const s = state.portions.find((x) => x.id === Number(act.closest(".portion").dataset.id));
    if (act.dataset.act === "plink") openLink("s:" + s.id); else openPortionDlg(s);
    return;
  }
  const card = e.target.closest(".task, .note");
  if (!card) return;
  if (card.classList.contains("event")) { if (e.target.closest(".edit")) openEvent(evById(Number(card.dataset.id))); }
  else if (card.classList.contains("note")) openNote(noteById(Number(card.dataset.id)));
  else taskClick(e);
};
$("#prCancel").onclick = () => $("#prdlg").close();
$("#prForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const p = state.editingProject, data = withDraft({ name: $("#prName").value.trim(), description: $("#prDesc").value });
  if (!data.name) return;
  if (p) { queueOp({ kind: "projects", op: "update", ...tgt(p), data }); toast("Project saved"); $("#prdlg").close(); return; }
  const op = { kind: "projects", op: "create", data };
  queueOp(op); $("#prdlg").close(); navProject(op.tmp); toast("Project created");
});
$("#prDel").onclick = () => {
  const p = state.editingProject;
  if (!confirm("Delete this project and its portions? The tasks, events and notes in it are kept.")) return;
  queueOp({ kind: "projects", op: "delete", ...tgt(p) });
  $("#prdlg").close(); navProject(null); toast("Project deleted");
};
$("#poCancel").onclick = () => $("#podlg").close();
$("#poForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const s = state.editingPortion, data = withDraft({ name: $("#poName").value.trim(), notes: $("#poNotes").value });
  if (!data.name) return;
  queueOp(s ? { kind: "portions", op: "update", ...tgt(s), data } : { kind: "portions", op: "create", data: { ...data, project_id: state.openProject } });
  $("#podlg").close(); toast(s ? "Portion saved" : "Portion added");
});
$("#poDel").onclick = () => {
  if (!confirm("Delete this portion? What it links to is kept.")) return;
  queueOp({ kind: "portions", op: "delete", ...tgt(state.editingPortion) });
  $("#podlg").close(); toast("Portion deleted");
};
$("#lkQ").oninput = renderLink;
$("#lkList").onchange = (e) => { const r = e.target.dataset.ref; if (r) e.target.checked ? state.link.now.add(r) : state.link.now.delete(r); };
$("#lkCancel").onclick = () => $("#lkdlg").close();
$("#lkForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const { target, orig, now } = state.link, c = container(target);
  const link_add = [...now].filter((r) => !orig.has(r)), link_remove = [...orig].filter((r) => !now.has(r));
  if (c && (link_add.length || link_remove.length)) queueOp({ kind: containerKind(target), op: "update", ...tgt(c), data: { link_add, link_remove } });
  $("#lkdlg").close();
});
// ---------- hooks ----------
// A hook = trigger + conditions on the data + actions. The server owns all of it; this tab edits it (online only, no offline queue).
// H is the hook being edited. Rows are re-drawn when added or removed; collectH() always reads what is typed into the page first.
let H = null;
const HOOK_PRESETS = {
  gmail: { label: "Gmail: new mail in the inbox", url: "https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=25&labelIds=INBOX", items: "messages", id: "id",
    detail_url: "https://gmail.googleapis.com/gmail/v1/users/me/messages/{{id}}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date",
    token_url: "https://oauth2.googleapis.com/token", scope: "", vars: { from: "payload.headers[name=From].value", subject: "payload.headers[name=Subject].value" },
    help: "Gmail needs an OAuth client (Google Cloud console, Gmail API, scope gmail.readonly) and a refresh token for your account. Google's OAuth Playground can mint one." },
  outlook: { label: "Outlook / Microsoft 365: new mail in the inbox", url: "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$top=25&$orderby=receivedDateTime%20desc&$select=id,subject,from,receivedDateTime,bodyPreview",
    items: "value", id: "id", detail_url: "", token_url: "https://login.microsoftonline.com/common/oauth2/v2.0/token", scope: "https://graph.microsoft.com/Mail.Read offline_access",
    vars: { from: "from.emailAddress.address", subject: "subject" }, help: "Outlook needs an Azure app registration (Mail.Read, offline_access) and a refresh token for your account." },
};
const blankHook = () => ({ id: null, name: "", enabled: true, type: "webhook", trig: { every_minutes: 5, method: "GET" }, authMode: "none", auth: {}, savedAuth: null, vars: [], match: "all", rules: [], acts: [], sample: null, fields: [], sampleDirty: false, newUrl: null, hint: null });
const fval = (id) => ($("#" + id) ? $("#" + id).value.trim() : "");
const opLabels = { equals: "is", not_equals: "is not", contains: "contains", not_contains: "doesn't contain", starts_with: "starts with", ends_with: "ends with", matches: "matches pattern", gt: ">", gte: "≥", lt: "<", lte: "≤", exists: "is present", not_exists: "is missing", in: "is one of (a, b, c)" };
const tsum = (h) => h.trigger.type === "webhook" ? "Webhook" : h.trigger.type === "schedule" ? (h.trigger.at ? `Daily at ${h.trigger.at}` : `Every ${h.trigger.every_minutes} min`) : `Polls ${(() => { try { return new URL(h.trigger.url).hostname; } catch { return "an API"; } })()} every ${h.trigger.every_minutes} min`;
async function loadHooks() {
  try { const r = await api("/api/hooks"); state.hooks = r.hooks; state.encryption = r.encryption; state.tools = state.tools || (await api("/api/tools")).tools; }
  catch (e) { if (e.message !== "unauthorized") toast("Couldn't load hooks: " + e.message); }
  state.hooksLoaded = true; render();
}
function renderHooks() {
  if (!state.hooksLoaded) { $("#hooks").innerHTML = '<p class="empty">Loading…</p>'; loadHooks(); return; }
  $("#hooksWrap").hidden = !!H; $("#hookEdit").hidden = !H;
  if (H) return;
  $("#hooks").innerHTML = state.hooks.length ? state.hooks.map((h) => `<article class="note proj hcard${h.enabled ? "" : " off"}" data-id="${h.id}"><div><div class="title">${esc(h.name)}</div>
    <div class="meta"><span>${esc(tsum(h))}</span><span>${h.actions.length} action${h.actions.length === 1 ? "" : "s"}</span><span>${h.enabled ? "on" : "off"}</span></div>
    ${h.last_status ? `<div class="snippet ${/^error/.test(h.last_status) ? "late" : ""}">${esc(h.last_status)}</div>` : ""}</div><button class="edit">Edit</button></article>`).join("")
    : '<p class="empty">No hooks yet. Try: when mail arrives from your boss, add a high-priority task.</p>';
}
async function openHook(id) {
  H = blankHook();
  if (id) {
    const r = await api("/api/hooks/" + id), h = r.hook, t = h.trigger;
    Object.assign(H, { id, name: h.name, enabled: h.enabled, type: t.type, trig: t, savedAuth: t.auth || null, authMode: t.auth && (t.auth.headers.length || t.auth.oauth) ? "keep" : "none",
      vars: Object.entries(h.vars), match: h.conditions.match, rules: h.conditions.rules, acts: h.actions.map((a) => ({ tool: a.tool, args: a.args })), hint: h.webhook_hint });
    try { const sc = await api(`/api/hooks/${id}/schema`); H.sample = sc.sample; H.fields = sc.fields; } catch { /* no sample yet */ }
  } else H.acts = [{ tool: "add_task", args: {} }];
  paintHook(); renderHooks();
}
function closeHook() { H = null; $("#hTrace").innerHTML = ""; renderHooks(); }
function paintHook() {
  $("#hName").value = H.name; $("#hEnabled").checked = H.enabled; $("#hType").value = H.type; $("#hMatch").value = H.match;
  $("#hDelete").hidden = !H.id; $("#hRunNow").hidden = !H.id || H.type === "webhook"; $("#hReal").checked = false; $("#hReal").parentElement.hidden = !H.id;
  paintTrig(); paintFields(); paintVars(); paintRules(); paintActs(); $("#hTrace").innerHTML = ""; paintRuns();
}
const inp = (id, label, v = "", ph = "", extra = "") => `<label>${label}<input id="${id}" value="${esc(v)}" placeholder="${esc(ph)}" ${extra}></label>`;
function paintTrig() {
  const t = H.trig, el = $("#hTrig");
  if (H.type === "webhook") {
    el.innerHTML = `<p class="hint">You get a secret address. Anything that can POST JSON to it (Gmail or Outlook push through a relay, Zapier, GitHub, IFTTT, your own scripts) triggers this hook. Query parameters appear as <code>_query.name</code>.</p>
      ${H.newUrl ? `<div class="hurl"><code>${esc(H.newUrl)}</code><button type="button" id="hCopy">Copy</button></div><p class="hint">Copy it now: it is shown only once.</p>` : H.id ? `<p class="hint">Address ends in <code>${esc(H.hint || "")}</code>. <button type="button" id="hRotate">Make a new address</button> (the old one stops working)</p>` : '<p class="hint">The address is shown after you save.</p>'}`;
  } else if (H.type === "schedule") {
    const at = !!t.at;
    el.innerHTML = `<label>Run <select id="tMode"><option value="every"${at ? "" : " selected"}>every N minutes</option><option value="at"${at ? " selected" : ""}>daily at a time</option></select></label>
      <div id="tEveryBox"${at ? " hidden" : ""}>${inp("tEvery", "Minutes", t.every_minutes ?? 60, "", 'type="number" min="1" max="1440"')}</div>
      <div id="tAtBox"${at ? "" : " hidden"}>${inp("tAt", "Time (your timezone)", t.at ?? "07:30", "", 'type="time"')}<div class="days">${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((d, i) => `<label class="inline"><input type="checkbox" class="tDay" value="${i}"${(t.days || []).includes(i) ? " checked" : ""}> ${d}</label>`).join("")}</div><p class="hint">No days ticked means every day.</p></div>`;
  } else {
    const su = H.savedAuth;
    el.innerHTML = `<label>Start from <select id="tPreset"><option value="">Any JSON API</option>${Object.entries(HOOK_PRESETS).map(([k, p]) => `<option value="${k}">${esc(p.label)}</option>`).join("")}</select></label>
      <p class="hint" id="tHelp"></p>
      ${inp("tUrl", "Address to check (https)", t.url ?? "", "https://api.example.com/messages")}
      <div class="grid2"><label>Method<select id="tMethod"><option${t.method === "POST" ? "" : " selected"}>GET</option><option${t.method === "POST" ? " selected" : ""}>POST</option></select></label>${inp("tEvery", "Check every (minutes)", t.every_minutes ?? 5, "", 'type="number" min="1" max="1440"')}</div>
      <div class="grid2">${inp("tItems", "Where the list of items is", t.items ?? "", "messages  (blank = the whole answer)")}${inp("tId", "Field that identifies an item", t.id ?? "", "id")}</div>
      ${inp("tDetail", "Address for each item's details (optional)", t.detail_url ?? "", "https://…/messages/{{id}}")}
      <label>Extra headers (one per line, Name: value; no passwords here)<textarea id="tHeaders" rows="2">${esc(Object.entries(t.headers || {}).map(([k, v]) => `${k}: ${v}`).join("\n"))}</textarea></label>
      <label>Body (POST only)<textarea id="tBody" rows="2">${esc(t.body || "")}</textarea></label>
      <label>Credentials <select id="tAuth">${su && (su.headers.length || su.oauth) ? `<option value="keep">Keep saved (${esc([...su.headers, su.oauth ? "OAuth " + su.oauth.client_id : ""].filter(Boolean).join(", "))})</option>` : ""}<option value="none">None</option><option value="header">A header (API key / token)</option><option value="oauth">OAuth 2 (refresh token)</option></select></label>
      <div id="tAuthBox"></div>${state.encryption ? "" : '<p class="hint late">Saving credentials needs a HOOK_KEY secret on the Worker (wrangler secret put HOOK_KEY). You can still try them with "Fetch sample".</p>'}
      <p class="hint">The first check only notes what is already there. After that, each new item runs the hook once.</p>`;
    $("#tAuth").value = H.authMode; paintAuth();
  }
}
function paintAuth() {
  const m = $("#tAuth").value, a = H.auth, hm = ["Name", "Value"], o = a.oauth || {};
  H.authMode = m;
  $("#tAuthBox").innerHTML = m === "header" ? `<div class="grid2">${inp("aHName", "Header name", a.hname ?? "Authorization")}<label>Header value<input id="aHValue" type="password" autocomplete="off" value="${esc(a.hvalue ?? "")}" placeholder="Bearer …"></label></div>`
    : m === "oauth" ? `${inp("oToken", "Token address", o.token_url ?? "", "https://…/token")}<div class="grid2">${inp("oClient", "Client id", o.client_id ?? "")}<label>Client secret<input id="oSecret" type="password" autocomplete="off" value="${esc(o.client_secret ?? "")}"></label></div>
      <label>Refresh token<input id="oRefresh" type="password" autocomplete="off" value="${esc(o.refresh_token ?? "")}"></label>${inp("oScope", "Scope (if the provider needs it)", o.scope ?? "")}` : "";
}
function collectTrig() {
  if (H.type === "webhook") return { type: "webhook" };
  if (H.type === "schedule") return $("#tMode").value === "at" ? { type: "schedule", at: fval("tAt"), days: [...document.querySelectorAll(".tDay:checked")].map((x) => Number(x.value)) } : { type: "schedule", every_minutes: Number(fval("tEvery")) || 60 };
  const headers = {};
  for (const line of $("#tHeaders").value.split("\n")) { const i = line.indexOf(":"); if (i > 0) headers[line.slice(0, i).trim()] = line.slice(i + 1).trim(); }
  return { type: "poll", url: fval("tUrl"), method: $("#tMethod").value, every_minutes: Number(fval("tEvery")) || 5, items: fval("tItems"), id: fval("tId"), detail_url: fval("tDetail"), headers, body: $("#tBody").value.trim() };
}
// What to send for the credentials: undefined = leave as saved.
function collectAuth() {
  if (H.type !== "poll") return undefined;
  const m = $("#tAuth").value, old = H.savedAuth?.headers || [], clear = Object.fromEntries(old.map((n) => [n, null]));
  if (m === "keep") return undefined;
  if (m === "none") return { headers: clear, oauth: null };
  if (m === "header") { const n = fval("aHName"), v = $("#aHValue").value; return { headers: { ...clear, ...(n && v ? { [n]: v } : {}) }, oauth: null }; }
  return { headers: clear, oauth: { token_url: fval("oToken"), client_id: fval("oClient"), client_secret: $("#oSecret").value, refresh_token: $("#oRefresh").value, scope: fval("oScope") } };
}
function collectH() {
  H.name = fval("hName"); H.enabled = $("#hEnabled").checked; H.match = $("#hMatch").value;
  H.trig = collectTrig();
  if (H.type === "poll") {
    const m = $("#tAuth").value; H.authMode = m;
    H.auth = m === "header" ? { hname: fval("aHName"), hvalue: $("#aHValue").value } : m === "oauth" ? { oauth: { token_url: fval("oToken"), client_id: fval("oClient"), client_secret: $("#oSecret").value, refresh_token: $("#oRefresh").value, scope: fval("oScope") } } : {};
  }
  H.vars = [...document.querySelectorAll(".vrow")].map((r) => [r.querySelector(".vn").value.trim(), r.querySelector(".vp").value.trim()]).filter(([n, p]) => n || p);
  H.rules = [...document.querySelectorAll(".rrow")].map((r) => { const op = r.querySelector(".ro").value; return { path: r.querySelector(".rp").value.trim(), op, value: r.querySelector(".rv").value, ...(r.querySelector(".rc").checked ? { case_sensitive: true } : {}) }; });
  H.acts = [...document.querySelectorAll(".arow")].map((r) => ({ tool: r.querySelector(".at").value, args: collectArgs(r) }));
}
function collectArgs(row) {
  const args = {}, tool = state.tools.find((t) => t.name === row.querySelector(".at").value);
  for (const el of row.querySelectorAll("[data-arg]")) {
    const k = el.dataset.arg, v = el.value.trim(), def = tool?.inputSchema.properties[k] || {};
    if (v === "") continue;
    if (def.type === "boolean" && /^(true|false)$/.test(v)) args[k] = v === "true";
    else if ((def.type === "integer" || def.type === "number") && /^-?\d+(\.\d+)?$/.test(v)) args[k] = Number(v);
    else if (def.type === "array" || def.type === "object") { if (v.startsWith("{{")) args[k] = v; else try { args[k] = JSON.parse(v); } catch { throw new Error(`"${k}" must be valid JSON, like ["task:5"]`); } }
    else args[k] = v;
  }
  return args;
}
const hookBody = () => { collectH(); return { name: H.name, enabled: H.enabled, trigger: H.trig, vars: Object.fromEntries(H.vars.filter(([n]) => n)), conditions: { match: H.match, rules: H.rules.filter((r) => r.path) }, actions: H.acts }; };

// ---- structure of the data
const varNames = () => H.vars.map(([n]) => n).filter(Boolean);
function paintFields() {
  const f = H.fields;
  $("#hFieldTools").innerHTML = (H.type === "poll" ? '<button type="button" id="hFetch">Fetch a sample now</button>' : H.type === "webhook" ? (H.id ? '<button type="button" id="hReload">Use the last request received</button>' : "") : "") + (H.type === "schedule" ? "" : "");
  $("#hFields").innerHTML = f.length ? f.map((x) => `<button type="button" class="fchip" data-path="${esc(x.path)}" title="${esc(x.type)}${x.example !== undefined ? ": " + esc(String(x.example)) : ""}"><b>${esc(x.path)}</b><i>${esc(x.type)}</i>${x.example !== undefined && x.example !== "" ? `<span>${esc(String(x.example).slice(0, 40))}</span>` : ""}</button>`).join("")
    : `<p class="empty small">${H.type === "webhook" ? "No data yet. Save the hook, send it a test request, then come back here. Or paste a sample below." : H.type === "poll" ? "Fill in the address and press “Fetch a sample now”." : "Nothing to show."}</p>`;
  if (H.type === "schedule" && !f.length) { H.sample = { now: "2026-01-01T08:00:00Z", date: "2026-01-01", time: "08:00", hour: 8, minute: 0, weekday: 4 }; H.fields = flattenClient(H.sample); return paintFields(); }
  $("#hPathList").innerHTML = [...f.map((x) => x.path), ...varNames()].map((p) => `<option value="${esc(p)}">`).join("");
}
const flattenClient = (o) => Object.entries(o).map(([k, v]) => ({ path: k, type: typeof v, example: v }));
function useSample(r) { H.sample = r.sample; H.fields = r.fields || []; H.sampleDirty = true; paintFields(); }
let lastBox = null;
document.addEventListener("focusin", (e) => { if (H && e.target.matches && e.target.matches(".rp, .vp, .rv, [data-arg], #tItems, #tId")) lastBox = e.target; });
function pickField(path) {
  const el = lastBox;
  if (!el || !document.body.contains(el)) { toast("Click the box you want first, then pick a field"); return; }
  if (el.matches(".rp, .vp, #tItems, #tId")) el.value = path;
  else { const ins = `{{${path}}}`, s = el.selectionStart ?? el.value.length, e2 = el.selectionEnd ?? s; el.value = el.value.slice(0, s) + ins + el.value.slice(e2); el.focus(); el.setSelectionRange(s + ins.length, s + ins.length); }
}
// ---- variables, conditions, actions
function paintVars() { $("#hVars").innerHTML = H.vars.map(([n, p]) => `<div class="vrow row"><input class="vn" value="${esc(n)}" placeholder="name, e.g. sender" aria-label="Variable name"><span>=</span><input class="vp grow" list="hPathList" value="${esc(p)}" placeholder="field, e.g. from.email" aria-label="Field"><button type="button" class="lrm rmrow" title="Remove">×</button></div>`).join("") || '<p class="hint">Variables are short names for long field paths, so conditions and actions stay readable.</p>'; }
function paintRules() {
  $("#hRules").innerHTML = H.rules.map((r) => `<div class="rrow row"><input class="rp grow" list="hPathList" value="${esc(r.path)}" placeholder="field or variable" aria-label="Field">
    <select class="ro" aria-label="Test">${Object.entries(opLabels).map(([k, l]) => `<option value="${k}"${r.op === k ? " selected" : ""}>${l}</option>`).join("")}</select>
    <input class="rv grow" value="${esc(Array.isArray(r.value) ? r.value.join(", ") : r.value ?? "")}" placeholder="value"${["exists", "not_exists"].includes(r.op) ? " hidden" : ""} aria-label="Value">
    <label class="inline" title="Match capital letters exactly"><input type="checkbox" class="rc"${r.case_sensitive ? " checked" : ""}> Aa</label><button type="button" class="lrm rmrow" title="Remove">×</button></div>`).join("") || '<p class="hint">No conditions: the actions run for everything this hook receives.</p>';
}
function argInput(k, def, req, v) {
  const label = `${esc(k)}${req ? " *" : ""}`, tip = esc(def.description || ""), val = v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
  if (def.enum) return `<label title="${tip}">${label}<select data-arg="${esc(k)}"><option value=""></option>${def.enum.map((e) => `<option${val === e ? " selected" : ""}>${esc(e)}</option>`).join("")}</select></label>`;
  if (def.type === "boolean") return `<label title="${tip}">${label}<select data-arg="${esc(k)}"><option value=""></option><option${val === "true" ? " selected" : ""}>true</option><option${val === "false" ? " selected" : ""}>false</option></select></label>`;
  if (def.type === "array" || def.type === "object") return `<label title="${tip}">${label} <small>(JSON)</small><textarea data-arg="${esc(k)}" rows="1" placeholder='${esc(def.type === "array" ? '["task:5"]' : "{}")}'>${esc(val)}</textarea></label>`;
  return `<label title="${tip}">${label}<input data-arg="${esc(k)}" value="${esc(val)}" placeholder="${tip.slice(0, 60)}"></label>`;
}
function paintActs() {
  $("#hActs").innerHTML = H.acts.map((a, i) => {
    const tool = state.tools.find((t) => t.name === a.tool) || state.tools[0], req = new Set(tool.inputSchema.required || []);
    return `<div class="arow" data-i="${i}"><div class="row"><select class="at grow" aria-label="Action">${state.tools.map((t) => `<option value="${t.name}"${t.name === tool.name ? " selected" : ""}>${esc(t.name)}</option>`).join("")}</select><button type="button" class="lrm rmrow" title="Remove">×</button></div>
      <p class="hint">${esc(tool.description)}</p><div class="args">${Object.entries(tool.inputSchema.properties || {}).map(([k, def]) => argInput(k, def, req.has(k), a.args[k])).join("")}</div></div>`;
  }).join("") || '<p class="hint">No actions yet: the hook will only log what it sees.</p>';
}
function renderTrace(t, title) {
  const rows = (t.rules || []).map((r) => `<li class="${r.pass ? "ok" : "bad"}">${r.pass ? "✓" : "✗"} <b>${esc(r.path)}</b> ${esc(opLabels[r.op] || r.op)} ${["exists", "not_exists"].includes(r.op) ? "" : `“${esc(Array.isArray(r.value) ? r.value.join(", ") : r.value)}”`} <small>(was “${esc(r.actual)}”)</small></li>`).join("");
  const acts = (t.actions || []).map((a) => `<li class="${a.error ? "bad" : "ok"}"><b>${esc(a.tool)}</b> <code>${esc(JSON.stringify(a.args))}</code>${a.error ? ` <span class="late">${esc(a.error)}</span>` : a.result ? `<div class="snippet">${esc(a.result)}</div>` : ""}</li>`).join("");
  return `<h3 class="lsub">${esc(title)}</h3><p><b>${t.matched ? "Conditions met" : "Conditions not met, nothing would run"}</b>${t.dry ? " (dry run)" : ""}</p>${rows ? `<ul class="trace">${rows}</ul>` : ""}${Object.keys(t.vars || {}).length ? `<p class="hint">Variables: ${Object.entries(t.vars).map(([k, v]) => `<code>${esc(k)}</code> = “${esc(v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : v)}”`).join(", ")}</p>` : ""}${acts ? `<p>${t.dry ? "Would do:" : "Did:"}</p><ul class="trace">${acts}</ul>` : ""}`;
}
async function paintRuns() {
  $("#hRunsHead").hidden = !H.id; if (!H.id) { $("#hRuns").innerHTML = ""; return; }
  try {
    const { runs } = await api(`/api/hooks/${H.id}/runs`);
    $("#hRuns").innerHTML = runs.length ? runs.map((r) => `<details class="hrun ${r.status}"><summary><span class="badge">${esc(r.status.replace("_", " "))}</span> ${esc(new Date(r.at).toLocaleString())}${r.detail.error ? ` <span class="late">${esc(r.detail.error.slice(0, 80))}</span>` : ""}</summary>${renderTrace({ ...r.detail, matched: r.matched }, "What happened")}</details>`).join("") : '<p class="empty small">Nothing yet.</p>';
  } catch { /* ignore */ }
}
async function saveHook() {
  let body;
  try { body = hookBody(); } catch (e) { toast(e.message); return; }
  if (!body.name) { toast("Give the hook a name"); return; }
  const auth = collectAuth();
  if (auth !== undefined) body.auth = auth;
  if (H.sampleDirty && H.sample) body.sample = H.sample;
  try {
    const r = await api(H.id ? "/api/hooks/" + H.id : "/api/hooks", { method: H.id ? "PATCH" : "POST", body });
    H.id = r.hook.id; H.newUrl = r.webhook_url || H.newUrl; H.hint = r.hook.webhook_hint; H.savedAuth = r.hook.trigger.auth || null; H.sampleDirty = false;
    if (auth !== undefined) H.authMode = H.savedAuth && (H.savedAuth.headers.length || H.savedAuth.oauth) ? "keep" : "none";
    state.hooks = (await api("/api/hooks")).hooks; toast("Hook saved");
    if (!H.fields.length) { try { const sc = await api(`/api/hooks/${H.id}/schema`); H.sample = sc.sample; H.fields = sc.fields; } catch { /* none yet */ } }
    paintHook();
  } catch (e) { toast(e.message); }
}
async function testHook() {
  let b;
  try { b = hookBody(); } catch (e) { toast(e.message); return; }
  if (!H.sample) { toast("There is no sample data yet. Fetch or paste one first."); return; }
  const real = H.id && $("#hReal").checked;
  if (real && !confirm("Really perform these actions now, using the sample data?")) return;
  try {
    const t = real ? await api(`/api/hooks/${H.id}/test`, { method: "POST", body: { payload: H.sample, dry: false, draft: { vars: b.vars, conditions: b.conditions, actions: b.actions } } })
      : await api("/api/hooks/test", { method: "POST", body: { payload: H.sample, vars: b.vars, conditions: b.conditions, actions: b.actions } });
    $("#hTrace").innerHTML = renderTrace(t, "Test result");
    if (real) { toast("Done. Press Refresh to see new items."); paintRuns(); }
  } catch (e) { toast(e.message); }
}
async function fetchSample() {
  try {
    const t = collectTrig(), auth = collectAuth(), r = await api("/api/hooks/inspect", { method: "POST", body: { trigger: t, ...(auth ? { auth } : {}), ...(H.id ? { hook_id: H.id } : {}) } });
    if (!r.sample) { toast(r.note || "Nothing came back"); return; }
    useSample(r); toast(`Got a sample (${r.count} item${r.count === 1 ? "" : "s"} found)`);
  } catch (e) { toast(e.message); }
}
// ---- events
$("#newHook").onclick = () => openHook(null);
$("#hooks").onclick = (e) => { const c = e.target.closest(".hcard"); if (c) openHook(Number(c.dataset.id)); };
$("#hBack").onclick = closeHook;
$("#hType").onchange = () => { collectH(); H.type = $("#hType").value; H.trig = { every_minutes: 5, method: "GET", ...(H.type === H.trig.type ? H.trig : {}) }; H.fields = H.type === "schedule" ? [] : H.fields; paintTrig(); paintFields(); $("#hRunNow").hidden = !H.id || H.type === "webhook"; };
$("#hAddVar").onclick = () => { collectH(); H.vars.push(["", ""]); paintVars(); };
$("#hAddRule").onclick = () => { collectH(); H.rules.push({ path: "", op: "contains", value: "" }); paintRules(); };
$("#hAddAct").onclick = () => { try { collectH(); } catch (e) { toast(e.message); return; } H.acts.push({ tool: "add_task", args: {} }); paintActs(); };
$("#hSave").onclick = saveHook; $("#hTest").onclick = testHook;
$("#hPasteUse").onclick = () => { try { const p = JSON.parse($("#hPasteText").value); api("/api/hooks/inspect", { method: "POST", body: { payload: p } }).then((r) => { useSample(r); toast("Sample set"); }).catch((e) => toast(e.message)); } catch { toast("That isn't valid JSON"); } };
$("#hDelete").onclick = async () => { if (!confirm("Delete this hook and its history?")) return; await api("/api/hooks/" + H.id, { method: "DELETE" }); state.hooks = state.hooks.filter((h) => h.id !== H.id); closeHook(); toast("Hook deleted"); };
$("#hRunNow").onclick = async () => { try { collectH(); const r = await api(`/api/hooks/${H.id}/run`, { method: "POST" }); toast(r.status || "Checked"); state.hooks = (await api("/api/hooks")).hooks; paintRuns(); } catch (e) { toast(e.message); } };
$("#hookEdit").addEventListener("mousedown", (e) => { if (e.target.closest(".fchip")) e.preventDefault(); }); // keep focus in the box you were typing in
$("#hookEdit").addEventListener("click", async (e) => {
  const t = e.target;
  if (t.closest(".fchip")) return pickField(t.closest(".fchip").dataset.path);
  if (t.id === "hFetch") return fetchSample();
  if (t.id === "hReload") { const sc = await api(`/api/hooks/${H.id}/schema`); if (!sc.sample) return toast("Nothing received yet"); H.sample = sc.sample; H.fields = sc.fields; return paintFields(); }
  if (t.id === "hCopy") { navigator.clipboard?.writeText(H.newUrl); return toast("Copied"); }
  if (t.id === "hRotate") { if (!confirm("The old address will stop working. Continue?")) return; const r = await api(`/api/hooks/${H.id}/rotate`, { method: "POST" }); H.newUrl = r.webhook_url; return paintTrig(); }
  const rm = t.closest(".rmrow");
  if (rm) { try { collectH(); } catch (er) { return toast(er.message); } const row = rm.closest(".vrow, .rrow, .arow"); if (row.matches(".vrow")) H.vars.splice([...document.querySelectorAll(".vrow")].indexOf(row), 1), paintVars(); else if (row.matches(".rrow")) H.rules.splice([...document.querySelectorAll(".rrow")].indexOf(row), 1), paintRules(); else H.acts.splice([...document.querySelectorAll(".arow")].indexOf(row), 1), paintActs(); }
});
$("#hookEdit").addEventListener("change", (e) => {
  const t = e.target;
  if (t.id === "tMode") { $("#tEveryBox").hidden = t.value === "at"; $("#tAtBox").hidden = t.value !== "at"; }
  else if (t.id === "tAuth") { H.auth = {}; paintAuth(); }
  else if (t.id === "tPreset" && t.value) {
    const p = HOOK_PRESETS[t.value];
    $("#tUrl").value = p.url; $("#tItems").value = p.items; $("#tId").value = p.id; $("#tDetail").value = p.detail_url; $("#tHelp").textContent = p.help;
    $("#tAuth").value = "oauth"; H.auth = { oauth: { token_url: p.token_url, scope: p.scope } }; paintAuth();
    if (!H.vars.length) { H.vars = Object.entries(p.vars); paintVars(); }
  } else if (t.classList.contains("ro")) { const v = t.closest(".rrow").querySelector(".rv"); v.hidden = ["exists", "not_exists"].includes(t.value); }
  else if (t.classList.contains("at")) { try { collectH(); } catch { /* ignore half-typed JSON */ } const i = Number(t.closest(".arow").dataset.i); H.acts[i] = { tool: t.value, args: {} }; paintActs(); }
});


// ---------- lists: events ----------
$("#showListed").onclick = () => { state.showListed = !state.showListed; render(); };
$("#listSearch").oninput = () => renderLists();
$("#newList").onclick = () => openListDlg(null);
$("#lists").onclick = (e) => { const c = e.target.closest(".lcard"); if (c) navList(Number(c.dataset.id)); };
$("#listBack").onclick = () => navList(null);
const curList = () => state.lists.find((l) => l.id === state.openList);
$("#listEdit").onclick = () => openListDlg(curList());
$("#lLink").onclick = () => openLink("l:" + state.openList);
$("#lQuick").addEventListener("submit", (e) => {
  e.preventDefault();
  const l = curList(), o = parseQuick($("#lQuickText").value);
  if (!l || !o.text) return;
  $("#lQuickText").value = "";
  const op = { kind: "tasks", op: "create", data: o };
  queueOp(op);
  queueOp({ kind: "lists", op: "update", ...tgt(l), data: { link_add: ["task:" + op.tmp] } });
  $("#lQuickText").focus(); // ready for the next item
});
$("#listBody").onclick = (e) => {
  const row = e.target.closest(".litem"), l = curList();
  if (!row || !l) return;
  const t = taskById(Number(row.dataset.id));
  if (!t) return;
  if (e.target.closest(".check")) queueOp({ kind: "tasks", op: "update", ...tgt(t), data: { done: !t.done } });
  else if (e.target.closest(".edit")) openDialog(t);
  else if (e.target.closest(".lrm")) { queueOp({ kind: "lists", op: "update", ...tgt(l), data: { link_remove: ["task:" + t.id] } }); toast("Taken off the list. The task is kept and shows in Tasks again."); }
};
$("#lClear").onclick = () => {
  const l = curList(), done = l ? listItems(l).filter((t) => t.done) : [];
  if (!done.length || !confirm(`Delete the ${done.length} checked item${done.length === 1 ? "" : "s"} permanently?`)) return;
  for (const t of done) queueOp({ kind: "tasks", op: "delete", ...tgt(t) });
  toast("Cleared");
};
$("#liCancel").onclick = () => $("#lidlg").close();
$("#liForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const l = state.editingList, data = { name: $("#liName").value.trim(), description: $("#liDesc").value };
  if (!data.name) return;
  if (l) { queueOp({ kind: "lists", op: "update", ...tgt(l), data }); toast("List saved"); $("#lidlg").close(); return; }
  const op = { kind: "lists", op: "create", data };
  queueOp(op); $("#lidlg").close(); navList(op.tmp); toast("List created");
});
$("#liDel").onclick = () => {
  const l = state.editingList;
  if (!confirm("Delete this list? Its tasks are kept and show up in your main task list again.")) return;
  queueOp({ kind: "lists", op: "delete", ...tgt(l) });
  $("#lidlg").close(); navList(null); toast("List deleted");
};
addEventListener("popstate", routeHash);

Theme.onChange(() => { if (state.today) render(); }); // a theme changed, or a picture finished loading
// No polling: data is fetched on open and on Refresh. Pending edits are sent when the tab is hidden or closed.
document.addEventListener("visibilitychange", () => { if (document.hidden) flushOnExit(); });
addEventListener("pagehide", flushOnExit);

// ---------- start ----------
// Saved login? Open it. Saved OLD key (this browser used the app before accounts)? resume() spots it and goes to account setup.
$("#url").value = store.get(KEY_URL) || DEFAULT_URL;
{ const m = /^#project=(\d+)$/.exec(location.hash), l = /^#list=(\d+)$/.exec(location.hash); if (m) { state.view = "projects"; state.openProject = Number(m[1]); } else if (l) { state.view = "lists"; state.openList = Number(l[1]); } } // a link straight into a project
const saved = store.get(KEY_SESSION) || store.get(KEY_KEY);
saved ? resume(saved) : signOut();
