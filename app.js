const DEFAULT_URL = "https://task-mcp.oneshatteredguy.workers.dev";
const KEY_URL = "tasks.url", KEY_KEY = "tasks.key";
const $ = (s) => document.querySelector(s);
const state = { tasks: [], today: "", now: "", filter: "open", tag: null, q: "", editing: null };

const store = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} },
};
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const shift = (d, n) => { const x = new Date(d + "T00:00:00Z"); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const dpart = (t) => (t.due ? t.due.slice(0, 10) : null);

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
async function load() {
  try {
    Object.assign(state, await api("/api/tasks"));
    render();
  } catch (e) { if (e.message !== "unauthorized") toast(e.message); }
}
async function run(promise, okMsg) {
  try { await promise; if (okMsg) toast(okMsg); await load(); }
  catch (e) { if (e.message !== "unauthorized") toast(e.message); }
}

// ---------- classify + render ----------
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
function render() {
  const all = state.tasks, q = state.q.toLowerCase();
  const counts = { open: 0, today: 0, overdue: 0, done: 0 };
  for (const t of all) {
    const b = bucket(t);
    if (b === "done") counts.done++; else counts.open++;
    if (b === "overdue") counts.overdue++; if (b === "today") counts.today++;
  }
  $("#date").textContent = new Date(state.today + "T00:00:00Z").toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" });
  $("#summary").innerHTML = counts.overdue || counts.today
    ? `${counts.overdue ? `<span class="late">${counts.overdue} overdue</span>` : ""}${counts.overdue && counts.today ? ", " : ""}${counts.today ? `${counts.today} due today` : ""}`
    : `${counts.open} open, nothing due today`;

  const chips = [["open", "Open", counts.open], ["today", "Today", counts.today + counts.overdue], ["overdue", "Overdue", counts.overdue], ["done", "Done", counts.done], ["all", "All", all.length]];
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

// ---------- edit dialog ----------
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

// ---------- auth ----------
function showApp() { $("#login").hidden = true; $("#app").hidden = false; load(); }
function signOut(msg) {
  store.set(KEY_KEY, null);
  $("#app").hidden = true; $("#login").hidden = false;
  $("#url").value = store.get(KEY_URL) || DEFAULT_URL;
  $("#key").value = ""; $("#loginErr").textContent = msg || "";
}

// ---------- events ----------
$("#loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  store.set(KEY_URL, $("#url").value.trim()); store.set(KEY_KEY, $("#key").value.trim());
  $("#loginErr").textContent = "";
  try { await api("/api/tasks"); showApp(); }
  catch (err) { if (err.message !== "unauthorized") $("#loginErr").textContent = err.message; }
});
$("#logout").onclick = () => signOut();
$("#refresh").onclick = load;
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
$("#list").onclick = (e) => {
  const card = e.target.closest(".task");
  if (!card) return;
  const t = state.tasks.find((x) => x.id === Number(card.dataset.id));
  if (e.target.closest(".check")) run(api("/api/tasks/" + t.id, { method: "PATCH", body: JSON.stringify({ done: !t.done }) }), t.done ? "Reopened" : t.repeat ? "Done. Next one scheduled" : "Done");
  else if (e.target.closest(".edit")) openDialog(t);
};
$("#fCancel").onclick = () => $("#dlg").close();
$("#fDel").onclick = () => {
  if (!confirm("Delete this task permanently?")) return;
  $("#dlg").close();
  run(api("/api/tasks/" + state.editing.id, { method: "DELETE" }), "Task deleted");
};
$("#edit").addEventListener("submit", () => {
  const d = $("#fDate").value, tm = $("#fTime").value;
  const body = { text: $("#fText").value, due: d ? (tm ? `${d} ${tm}` : d) : "", priority: $("#fPri").value, repeat: $("#fRep").value,
    tags: $("#fTags").value.split(/[,\s]+/).filter(Boolean), notes: $("#fNotes").value };
  const t = state.editing;
  if (!t) $("#quickText").value = "";
  run(api(t ? "/api/tasks/" + t.id : "/api/tasks", { method: t ? "PATCH" : "POST", body: JSON.stringify(body) }), t ? "Task saved" : "Task added");
});
document.addEventListener("visibilitychange", () => { if (!document.hidden && !$("#app").hidden) load(); });
setInterval(() => { if (!document.hidden && !$("#app").hidden) load(); }, 60000);

// ---------- start ----------
store.get(KEY_KEY) ? showApp() : signOut();
