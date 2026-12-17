const DEFAULT_URL = "https://task-mcp.oneshatteredguy.workers.dev";
const KEY_URL = "tasks.url", KEY_KEY = "tasks.key";
const $ = (s) => document.querySelector(s);
const state = {
  tasks: [], events: [], notes: [], today: "", now: "",
  view: "tasks", filter: "open", tag: null, q: "", editing: null,
  month: "", sel: "", editingEvent: null,
  nq: "", ntag: null, editingNote: null, noteSnap: "",
};

const store = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} },
};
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
async function api(path, opts = {}) {
  const base = (store.get(KEY_URL) || DEFAULT_URL).replace(/\/+$/, "");
  let res;
  try {
    res = await fetch(base + path, { ...opts, headers: { Authorization: "Bearer " + store.get(KEY_KEY), "Content-Type": "application/json" } });
  } catch {
    throw new Error("Can't reach the server. Check your connection and the Worker URL.");
  }
  if (res.status === 401) { signOut("That key was rejected. Sign in again."); throw new Error("unauthorized"); }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || res.statusText);
  return body;
}
async function loadEvents(m = state.month) {
  const [from, to] = gridRange(m), r = await api(`/api/events?from=${from}&to=${to}`);
  if (m === state.month) state.events = r.events; // ignore a slow response for a month we already left
}
async function load() {
  try {
    Object.assign(state, await api("/api/tasks"));
    if (!state.month) { state.month = monthStart(state.today); state.sel = state.today; }
    await Promise.all([loadEvents(), api("/api/notes").then((r) => { state.notes = r.notes; })]);
    render();
  } catch (e) { if (e.message !== "unauthorized") toast(e.message); }
}
async function run(promise, okMsg) {
  try { await promise; if (okMsg) toast(okMsg); await load(); }
  catch (e) { if (e.message !== "unauthorized") toast(e.message); }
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
  render();
  try { await loadEvents(m); render(); } catch (e) { if (e.message !== "unauthorized") toast(e.message); }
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
  $("#date").textContent = longDay(state.today);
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

// ---------- auth ----------
function showApp() { $("#login").hidden = true; $("#app").hidden = false; load(); }
function signOut(msg) {
  store.set(KEY_KEY, null);
  state.month = "";
  $("#app").hidden = true; $("#login").hidden = false;
  $("#url").value = store.get(KEY_URL) || DEFAULT_URL;
  $("#key").value = ""; $("#loginErr").textContent = msg || "";
}

// ---------- events: shell + tasks ----------
$("#loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  store.set(KEY_URL, $("#url").value.trim()); store.set(KEY_KEY, $("#key").value.trim());
  $("#loginErr").textContent = "";
  try { await api("/api/tasks"); showApp(); }
  catch (err) { if (err.message !== "unauthorized") $("#loginErr").textContent = err.message; }
});
$("#logout").onclick = () => signOut();
$("#refresh").onclick = load;
$("#tabs").onclick = (e) => { const v = e.target.dataset.view; if (v) { state.view = v; render(); } };
$("#quick").addEventListener("submit", (e) => {
  e.preventDefault();
  const o = parseQuick($("#quickText").value);
  if (!o.text) return toast("Type what the task is first.");
  $("#quickText").value = "";
  run(api("/api/tasks", { method: "POST", body: JSON.stringify(o) }), "Task added");
});
$("#moreBtn").onclick = () => openDialog(null);
$("#chips").onclick = (e) => { const f = e.target.dataset.f; if (f) { state.filter = f; render(); } };
$("#tags").onclick = (e) => { const t = e.target.dataset.tag; if (t) { state.tag = state.tag === t ? null : t; render(); } };
$("#search").oninput = (e) => { state.q = e.target.value; render(); };
function taskClick(e) {
  const card = e.target.closest(".task");
  if (!card) return;
  const t = state.tasks.find((x) => x.id === Number(card.dataset.id));
  if (e.target.closest(".check")) run(api("/api/tasks/" + t.id, { method: "PATCH", body: JSON.stringify({ done: !t.done }) }), t.done ? "Reopened" : t.repeat ? "Done. Next one scheduled" : "Done");
  else if (e.target.closest(".edit")) openDialog(t);
}
$("#list").onclick = taskClick;
$("#dayTasks").onclick = taskClick;
$("#fCancel").onclick = () => $("#dlg").close();
$("#fDel").onclick = () => {
  if (!confirm("Delete this task permanently?")) return;
  $("#dlg").close();
  run(api("/api/tasks/" + state.editing.id, { method: "DELETE" }), "Task deleted");
};
$("#edit").addEventListener("submit", () => {
  const d = $("#fDate").value, tm = $("#fTime").value;
  const body = { text: $("#fText").value, due: d ? (tm ? `${d} ${tm}` : d) : "", priority: $("#fPri").value, repeat: $("#fRep").value,
    tags: splitTags($("#fTags").value), notes: $("#fNotes").value };
  const t = state.editing;
  if (!t) $("#quickText").value = "";
  run(api(t ? "/api/tasks/" + t.id : "/api/tasks", { method: t ? "PATCH" : "POST", body: JSON.stringify(body) }), t ? "Task saved" : "Task added");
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
$("#eDel").onclick = async () => {
  const e = state.editingEvent;
  if (!confirm(e.recurring ? "Delete this repeating event and all of its occurrences?" : "Delete this event permanently?")) return;
  try {
    await api("/api/events/" + e.id, { method: "DELETE" });
    $("#edlg").close(); toast("Event deleted"); await load();
  } catch (err) { if (err.message !== "unauthorized") $("#eErr").textContent = err.message; }
};
$("#eForm").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const all = $("#eAll").checked, sd = $("#eSD").value, st = $("#eST").value, ed = $("#eED").value, et = $("#eET").value, e = state.editingEvent;
  $("#eErr").textContent = "";
  if (!all && !st) { $("#eErr").textContent = "Pick a start time, or check All day."; return; }
  const rep = $("#eRep").value;
  const body = {
    title: $("#eTitle").value,
    start: all ? sd : `${sd} ${st}`,
    end: all ? (ed && ed !== sd ? ed : "") : (et ? `${ed || sd} ${et}` : ""),
    location: $("#eLoc").value, repeat: rep, until: rep === "none" ? "" : $("#eUntil").value,
    tags: splitTags($("#eTags").value), notes: $("#eNotes").value,
  };
  try {
    await api(e ? "/api/events/" + e.id : "/api/events", { method: e ? "PATCH" : "POST", body: JSON.stringify(body) });
    $("#edlg").close(); toast(e ? "Event saved" : "Event added");
    state.month = monthStart(sd); state.sel = sd; // jump to where the event landed
    await load();
  } catch (err) { if (err.message !== "unauthorized") $("#eErr").textContent = err.message; }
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
$("#nDel").onclick = async () => {
  if (!confirm("Delete this note permanently?")) return;
  try {
    await api("/api/notes/" + state.editingNote.id, { method: "DELETE" });
    $("#ndlg").close(); toast("Note deleted"); await load();
  } catch (err) { if (err.message !== "unauthorized") $("#nErr").textContent = err.message; }
};
$("#nForm").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const n = state.editingNote;
  $("#nErr").textContent = "";
  const body = { title: $("#nTitle").value, body: $("#nBody").value, tags: splitTags($("#nTags").value), pinned: $("#nPin").checked };
  if (n) body.if_updated = n.updated;
  try {
    await api(n ? "/api/notes/" + n.id : "/api/notes", { method: n ? "PATCH" : "POST", body: JSON.stringify(body) });
    $("#ndlg").close(); toast(n ? "Note saved" : "Note added"); await load();
  } catch (err) { if (err.message !== "unauthorized") $("#nErr").textContent = err.message; }
});

document.addEventListener("visibilitychange", () => { if (!document.hidden && !$("#app").hidden) load(); });
setInterval(() => { if (!document.hidden && !$("#app").hidden) load(); }, 60000);

// ---------- start ----------
store.get(KEY_KEY) ? showApp() : signOut();
