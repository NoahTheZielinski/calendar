// The screens for themes: the Appearance dialog, the Style dialog for one item, and the theme picker on the sign-up screens.
// The same editor (styleEditor) is used for "all cards", for one kind of item, and for a single item.
(function () {
  "use strict";
  const q = (s, r = document) => r.querySelector(s);
  const cap = (s) => s[0].toUpperCase() + s.slice(1);

  // A tiny DOM builder. `value` is applied after the children so <select> works.
  function h(tag, props = {}, ...kids) {
    const e = document.createElement(tag);
    let value;
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === false) continue;
      if (k === "class") e.className = v;
      else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
      else if (k === "value") value = v;
      else if (k in e && typeof v !== "boolean") e[k] = v;
      else e.setAttribute(k, v === true ? "" : v);
    }
    for (const kid of kids.flat(Infinity)) if (kid !== null && kid !== undefined && kid !== false) e.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    if (value !== undefined) e.value = value;
    return e;
  }
  const getP = (o, p) => p.reduce((x, k) => (x === undefined || x === null ? undefined : x[k]), o);
  function setP(root, path, v) {
    let cur = root;
    for (let i = 0; i < path.length - 1; i++) { if (v === undefined) { cur = cur[path[i]]; if (!cur) return; } else cur = cur[path[i]] ||= {}; }
    const last = path[path.length - 1];
    if (v === undefined) delete cur[last]; else cur[last] = v;
  }
  const hex = (c) => (/^#[0-9a-f]{6}$/i.test(c || "") ? c : /^#[0-9a-f]{3}$/i.test(c || "") ? "#" + [...c.slice(1)].map((x) => x + x).join("") : null);

  // ---------- fields (each edits root at path, then calls ch()) ----------
  function row(label, ctl, reset, isSet) {
    return h("div", { class: "fld" + (isSet ? " set" : "") }, h("span", { class: "fl" }, label), ctl, reset || h("span"));
  }
  const xbtn = (label, fn) => h("button", { type: "button", class: "plain xbtn", title: "Back to default", "aria-label": "Reset " + label, onclick: fn }, "×");
  function colorField(label, root, path, fb, ch) {
    const cur = getP(root, path), inp = h("input", { type: "color", value: hex(cur) || fb });
    const r = row(label, inp, xbtn(label, () => { setP(root, path, undefined); inp.value = fb; r.classList.remove("set"); ch(); }), cur !== undefined);
    inp.addEventListener("input", () => { setP(root, path, inp.value); r.classList.add("set"); ch(); });
    return r;
  }
  function rangeField(label, root, path, min, max, step, ch, { fmt = (v) => v, def } = {}) {
    const cur = getP(root, path), inp = h("input", { type: "range", min, max, step, value: cur ?? def ?? min }), out = h("output", {}, cur === undefined ? "default" : fmt(cur));
    const r = row(label, h("span", { class: "rng" }, inp, out), xbtn(label, () => { setP(root, path, undefined); inp.value = def ?? min; out.textContent = "default"; r.classList.remove("set"); ch(); }), cur !== undefined);
    inp.addEventListener("input", () => { const v = Number(inp.value); setP(root, path, v); out.textContent = fmt(v); r.classList.add("set"); ch(); });
    return r;
  }
  function selectField(label, root, path, options, ch, defLabel = "Default") {
    const sel = h("select", { value: getP(root, path) ?? "" }, h("option", { value: "" }, defLabel), options.map(([v, l]) => h("option", { value: v }, l)));
    if (sel.value !== (getP(root, path) ?? "")) sel.value = "";
    const r = row(label, sel, null, getP(root, path) !== undefined);
    sel.addEventListener("change", () => { setP(root, path, sel.value || undefined); r.classList.toggle("set", !!sel.value); ch(); });
    return r;
  }
  function checkField(label, root, path, ch) {
    const inp = h("input", { type: "checkbox", checked: !!getP(root, path) });
    inp.addEventListener("change", () => { setP(root, path, inp.checked || undefined); ch(); });
    return h("label", { class: "inline fldchk" }, inp, " " + label);
  }
  function textField(label, root, path, ph, ch, max = 60) {
    const inp = h("input", { value: getP(root, path) ?? "", placeholder: ph, maxLength: max });
    inp.addEventListener("input", () => { setP(root, path, inp.value.trim() || undefined); ch(); });
    return row(label, inp, null, getP(root, path) !== undefined);
  }
  function imageField(label, root, path, ch) {
    const thumb = h("span", { class: "thumb" }), note = h("span", { class: "hint" });
    const paint = () => {
      const p = getP(root, path), u = Theme.ptrUrl(p);
      thumb.style.backgroundImage = u ? `url("${u}")` : "";
      thumb.hidden = !p;
      note.textContent = !p ? "" : u ? (p.startsWith("local:") ? "On this device" : "From a web address") : "Not on this device. Re-upload, or use a web address.";
    };
    const file = h("input", { type: "file", accept: "image/*", hidden: true });
    file.addEventListener("change", async () => {
      const f = file.files[0];
      if (!f) return;
      try { setP(root, path, "local:" + (await Theme.assets.put(f))); paint(); ch(); } catch (e) { toast(e.message); }
      file.value = "";
    });
    const up = h("button", { type: "button", onclick: () => file.click() }, "Upload…");
    const link = h("button", { type: "button", onclick: () => {
      const u = (prompt("Address of the picture (must start with https://). Pictures from a web address show on every device.") || "").trim();
      if (!u) return;
      if (!/^https:\/\/[^\s"'()<>\\]{3,500}$/.test(u)) return toast("Use an https:// address with no spaces or brackets.");
      setP(root, path, "url:" + u); paint(); ch();
    } }, "Web address…");
    const r = row(label, h("span", { class: "imgctl" }, thumb, up, link, file, note), xbtn(label, () => { setP(root, path, undefined); paint(); r.classList.remove("set"); ch(); }), getP(root, path) !== undefined);
    paint();
    return r;
  }
  const group = (title, fields, open) => h("details", { class: "grp", open: !!open }, h("summary", {}, title), fields);

  // ---------- editors ----------
  const SHADOW_OPTS = [["none", "None"], ["soft", "Soft"], ["lifted", "Lifted"], ["hard", "Hard offset"], ["glow", "Glow"]];
  function bgFields(root, path, ch, extra = {}) {
    const P = (k) => [...path, k];
    return [
      colorField("Color", root, P("bg"), "#ffffff", ch),
      colorField("Fade to", root, P("bg2"), "#ffd6ec", ch),
      rangeField("Fade angle", root, P("angle"), 0, 360, 5, ch, { fmt: (v) => v + "°", def: 135 }),
      imageField("Picture", root, P("img"), ch),
      selectField("Picture fit", root, P("size"), [["cover", "Fill (crops)"], ["contain", "Fit inside"], ["tile", "Tile"], ["stretch", "Stretch"], ["auto", "Original size"]], ch, "Fill (crops)"),
      selectField("Picture position", root, P("pos"), Theme.POS.map((p) => [p, cap(p)]), ch, "Center"),
      rangeField("Wash over picture", root, P("shade"), 0, 0.9, 0.05, ch, { fmt: (v) => Math.round(v * 100) + "%" }),
      selectField("Pattern", root, P("pattern"), Theme.PATTERNS.filter((p) => p !== "none").map((p) => [p, cap(p)]), ch, "None"),
      extra.fixed ? checkField("Keep the picture still when scrolling", root, P("fixed"), ch) : null,
    ];
  }
  function boxEditor(root, path, ch, parts = ["bg", "border", "bimg"], extra = {}) {
    const P = (k) => [...path, k], out = [];
    if (parts.includes("bg")) out.push(group("Background", bgFields(root, path, ch, extra)));
    if (parts.includes("border")) out.push(group("Border and shape", [
      colorField("Border color", root, P("bc"), "#cccccc", ch), rangeField("Border width", root, P("bw"), 0, 16, 1, ch, { fmt: (v) => v + "px", def: 1 }),
      selectField("Border style", root, P("bs"), Theme.BSTYLES.map((s) => [s, cap(s)]), ch, "Solid"),
      rangeField("Rounded corners", root, P("radius"), 0, 48, 1, ch, { fmt: (v) => v + "px", def: 10 }),
      selectField("Shadow", root, P("shadow"), SHADOW_OPTS, ch, "None"),
      extra.stripe === false ? null : rangeField("Left edge bar", root, P("stripe"), 0, 16, 1, ch, { fmt: (v) => v + "px", def: 4 }),
      extra.stripe === false ? null : colorField("Left edge color", root, P("stripeColor"), "#2f4bdb", ch),
    ]));
    if (parts.includes("bimg")) out.push(group("Picture border", [
      imageField("Border picture", root, P("bimg"), ch), rangeField("Border thickness", root, P("bimgw"), 1, 40, 1, ch, { fmt: (v) => v + "px", def: 12 }),
      rangeField("Corner size", root, P("bslice"), 1, 200, 1, ch, { def: 30 }), selectField("Repeat", root, P("brep"), Theme.BREPS.map((s) => [s, cap(s)]), ch, "Round"),
      h("p", { class: "hint" }, "A picture border replaces the plain border (and rounded corners)."),
    ]));
    return out;
  }
  function textEditor(root, path, ch, title) {
    const P = (k) => [...path, k];
    return group(title, [
      colorField("Color", root, P("color"), "#000000", ch),
      selectField("Font", root, P("font"), Object.entries(Theme.FONTS).map(([k, f]) => [k, f.label]), ch, "Same as the page"),
      textField("…or a font name", root, P("font"), "e.g. Papyrus (must be installed)", ch),
      rangeField("Size", root, P("size"), 0.6, 3, 0.05, ch, { fmt: (v) => "×" + v, def: 1 }),
      selectField("Weight", root, P("weight"), [[300, "Light"], [400, "Normal"], [600, "Semi-bold"], [700, "Bold"], [900, "Black"]], ch, "Default"),
      checkField("Italic", root, P("italic"), ch), checkField("UPPERCASE", root, P("caps"), ch), checkField("Underline", root, P("underline"), ch),
    ]);
  }
  function styleEditor(S, ch, { theme = false } = {}) {
    return h("div", { class: "sted" },
      textField("Icon or emoji", S, ["icon"], "🍓", ch, 8),
      theme ? selectField("Use a theme", S, ["theme"], Theme.all().map((t) => [t.id, t.name]), ch, "Same as the app") : null,
      group("Colors", [colorField("Text", S, ["colors", "ink"], "#1b2433", ch), colorField("Secondary text", S, ["colors", "mute"], "#5d6a80", ch),
        colorField("Borders", S, ["colors", "line"], "#d7dde8", ch), colorField("Accent", S, ["colors", "accent"], "#2f4bdb", ch)]),
      boxEditor(S, ["card"], ch),
      textEditor(S, ["title"], ch, "Title text"), textEditor(S, ["meta"], ch, "Details text"), textEditor(S, ["body"], ch, "Notes text"));
  }

  // ---------- Appearance dialog ----------
  const COLOR_LABEL = { bg: "Page", card: "Cards", ink: "Text", mute: "Secondary text", line: "Borders", accent: "Accent", accentInk: "Text on accent", late: "Overdue", soon: "Due soon", ok: "Done" };
  const KIND_LABEL = { task: "Tasks", event: "Events", note: "Notes", project: "Projects", portion: "Portions" };
  const UI_LABEL = { header: "Header", tabs: "Tabs", buttons: "Buttons", dialog: "Dialogs" };
  function themeEditor(draft) {
    const ch = () => Theme.preview(draft), root = h("div", { class: "theditor" });
    const base = () => Theme.get(draft.base === "dark" ? "dark" : "light").colors;
    const sec = (title, kids, open) => group(title, kids, open);
    root.append(
      textField("Name", draft, ["name"], "My theme", () => {}, 40),
      selectField("Built on", draft, ["base"], [["dark", "Dark (light text)"]], ch, "Light (dark text)"),
      sec("Colors", Theme.COLORKEYS.map((k) => colorField(COLOR_LABEL[k], draft, ["colors", k], base()[k], ch)), true),
      sec("Page background", bgFields(draft, ["page"], ch, { fixed: true })),
      sec("Text and shape", [
        selectField("Font", draft, ["font", "family"], Object.entries(Theme.FONTS).map(([k, f]) => [k, f.label]), ch, "System"),
        textField("…or a font name", draft, ["font", "family"], "e.g. Papyrus (must be installed)", ch),
        rangeField("Text size", draft, ["font", "size"], 12, 24, 1, ch, { fmt: (v) => v + "px", def: 16 }),
        rangeField("Default rounding", draft, ["shape", "radius"], 0, 40, 1, ch, { fmt: (v) => v + "px", def: 10 })]),
      sec("Every card", [styleEditor(draft.all ||= {}, ch)]),
      ...Theme.KINDS.map((k) => sec(KIND_LABEL[k], [styleEditor((draft.kinds ||= {})[k] ||= {}, ch)])),
      ...Theme.UIKEYS.map((k) => sec(UI_LABEL[k], boxEditor((draft.ui ||= {})[k] ||= {}, [], ch, ["bg", "border"], { stripe: false }))),
      sec("Custom CSS", [h("textarea", { rows: 6, value: draft.css || "", placeholder: "Anything else, e.g. #tabs button { letter-spacing: .1em }", maxLength: 8000,
        oninput(e) { draft.css = e.target.value; ch(); } }), h("p", { class: "hint" }, "Advanced. Stays in this browser.")]));
    return root;
  }
  const dlg = () => q("#thdlg");
  function openEditor(draft) {
    const box = q("#thEditor");
    box.hidden = false; q("#thGallery").hidden = true; q("#thNew").parentElement.hidden = true;
    box.replaceChildren(themeEditor(draft), h("div", { class: "row end" }, h("span", { class: "grow" }),
      h("button", { type: "button", onclick: () => { Theme.preview(null); closeEditor(); } }, "Cancel"),
      h("button", { type: "button", class: "primary", onclick: () => { try { const t = Theme.saveTheme(draft); Theme.setMode(t.id); toast("Theme saved"); closeEditor(); } catch (e) { toast(e.message); } } }, "Save and use")));
    Theme.preview(draft);
    box.scrollIntoView?.({ block: "start" });
  }
  function closeEditor() { q("#thEditor").hidden = true; q("#thGallery").hidden = false; q("#thNew").parentElement.hidden = false; renderGallery(); }
  function renderGallery() {
    const auto = h("div", { class: "tcard" + (Theme.mode() === "auto" ? " on" : "") },
      h("span", { class: "sw2", innerHTML: Theme.swatch(Theme.get("light")) + Theme.swatch(Theme.get("dark")) }), h("strong", {}, "Automatic"), h("span", { class: "hint" }, "Light or dark, following your device"),
      h("div", { class: "row" }, h("button", { type: "button", disabled: Theme.mode() === "auto", onclick: () => { Theme.setMode("auto"); renderGallery(); } }, Theme.mode() === "auto" ? "In use" : "Use")));
    const cards = Theme.all().map((t) => {
      const on = Theme.mode() === t.id, mine = !t.builtin;
      return h("div", { class: "tcard" + (on ? " on" : "") }, h("span", { innerHTML: Theme.swatch(t) }), h("strong", {}, t.name), h("span", { class: "hint" }, mine ? "Yours" : "Built in"),
        h("div", { class: "row" },
          h("button", { type: "button", disabled: on, onclick: () => { Theme.setMode(t.id); renderGallery(); } }, on ? "In use" : "Use"),
          mine ? h("button", { type: "button", onclick: () => openEditor(JSON.parse(JSON.stringify(t))) }, "Edit") : h("button", { type: "button", onclick: () => openEditor(Theme.copyOf(t.id, t.name + " (mine)")) }, "Customize"),
          mine ? h("button", { type: "button", onclick: () => openEditor(Theme.copyOf(t.id)) }, "Copy") : null,
          h("button", { type: "button", onclick: () => download(t) }, "Export"),
          mine ? h("button", { type: "button", class: "danger", onclick: () => { if (confirm(`Delete the theme “${t.name}”?`)) { Theme.deleteTheme(t.id); renderGallery(); } } }, "Delete") : null));
    });
    q("#thGallery").replaceChildren(auto, ...cards);
    renderAssets();
  }
  async function download(t) {
    try {
      const url = URL.createObjectURL(new Blob([await Theme.exportTheme(t.id)], { type: "application/json" }));
      const a = h("a", { href: url, download: t.name.replace(/[^\w-]+/g, "-").toLowerCase() + ".theme.json" });
      document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 2000);
    } catch (e) { toast(e.message); }
  }
  async function renderAssets() {
    const box = q("#thAssets");
    try {
      let list = await Theme.assets.list();
      if (list.some((a) => !a.url)) { await Theme.assets.preload(list.map((a) => a.id)); list = await Theme.assets.list(); }
      box.replaceChildren(...(list.length ? list.map((a) => h("div", { class: "asset" },
        h("span", { class: "thumb big", style: a.url ? `background-image:url("${a.url}")` : "" }), h("span", { class: "hint" }, `${a.name} · ${(a.size / 1024).toFixed(0)} KB`),
        h("button", { type: "button", class: "plain danger", onclick: async () => { if (confirm("Delete this picture from this device? Anything using it will show without it.")) { await Theme.assets.remove(a.id); renderAssets(); Theme.apply(); } } }, "Delete"))) : [h("p", { class: "hint" }, "No pictures yet. Upload one from any Picture setting.")]));
    } catch (e) { box.replaceChildren(h("p", { class: "hint" }, e.message)); }
  }
  function openAppearance() {
    q("#thEditor").hidden = true; q("#thGallery").hidden = false; q("#thNew").parentElement.hidden = false;
    renderGallery();
    dlg().showModal();
  }
  q("#appearance").onclick = openAppearance;
  q("#thClose").onclick = () => dlg().close();
  dlg().addEventListener("close", () => { Theme.preview(null); });
  q("#thNew").onclick = () => openEditor(Theme.copyOf("light", "My theme"));
  q("#thImport").onclick = () => q("#thFile").click();
  q("#thFile").onchange = async (e) => {
    const f = e.target.files[0];
    e.target.value = "";
    if (!f) return;
    try {
      const r = await Theme.importTheme(await f.text());
      toast(r.hasCss ? "Theme imported. It has custom CSS, so look it over before you use it." : "Theme imported");
      renderGallery();
    } catch (err) { toast(err.message); }
  };

  // ---------- Style… for one item ----------
  function sample(kind, S) {
    const v = (id) => (q(id) ? q(id).value : "");
    const today = (typeof state !== "undefined" && state.today) || new Date().toISOString().slice(0, 10);
    if (kind === "task") return taskHTML({ id: 0, text: v("#fText") || "A task", done: false, due: null, priority: "normal", tags: [], notes: v("#fNotes"), repeat: null, style: S });
    if (kind === "event") return eventHTML({ id: 0, title: v("#eTitle") || "An event", start: today, end: null, location: v("#eLoc"), tags: [], notes: v("#eNotes"), repeat: null, allDay: true, recurring: false, style: S });
    if (kind === "note") return noteHTML({ id: 0, title: v("#nTitle") || "A note", body: v("#nBody") || "Some words in the note.", tags: [], pinned: false, updated: new Date().toISOString(), style: S });
    if (kind === "project") return projectCardHTML({ id: 0, name: v("#prName") || "A project", description: v("#prDesc"), links: [], style: S });
    return portionHTML({ id: 0, project_id: 0, name: v("#poName") || "A portion", notes: v("#poNotes"), links: [], style: S });
  }
  let sxKind = null, sxDraft = null;
  function sxRefresh() {
    let S = null, size = 0;
    try { S = Theme.cleanStyle(sxDraft, { cap: 0 }); size = S ? JSON.stringify(S).length : 0; } catch { /* shown on save */ }
    q("#sxPreview").innerHTML = sample(sxKind, S);
    q("#sxSize").textContent = `Saved with the item: ${size} of 2000 bytes. Pictures are never stored on the server, only a pointer to them.`;
    q("#sxSize").classList.toggle("bad", size > 2000);
  }
  function openStyle(kind) {
    sxKind = kind; sxDraft = state.draft ? JSON.parse(JSON.stringify(state.draft)) : {};
    q("#sxHead").textContent = "Style this " + kind;
    q("#sxEditor").replaceChildren(styleEditor(sxDraft, sxRefresh, { theme: true }));
    q("#sxErr").textContent = "";
    sxRefresh();
    q("#sxdlg").showModal();
  }
  for (const b of document.querySelectorAll(".stylebtn")) b.onclick = () => openStyle(b.dataset.kind);
  q("#sxCancel").onclick = () => q("#sxdlg").close();
  q("#sxClear").onclick = () => { state.draft = null; state.draftDirty = true; q("#sxdlg").close(); };
  q("#sxForm").addEventListener("submit", (e) => {
    e.preventDefault();
    try { state.draft = Theme.cleanStyle(sxDraft); state.draftDirty = true; q("#sxdlg").close(); }
    catch (err) { q("#sxErr").textContent = err.message; }
  });

  // ---------- theme picker on the account-creation screens ----------
  const START = ["auto", "programmer", "dark", "light", "scholastic", "girlypop"];
  function renderPickers() {
    for (const fs of document.querySelectorAll("[data-tpick]")) {
      const name = "start-" + (fs.closest("form")?.id || "x");
      fs.replaceChildren(h("legend", {}, "Pick a look"), h("div", { class: "tcards" }, START.map((id) => {
        const t = id === "auto" ? null : Theme.get(id), on = Theme.mode() === id;
        const inp = h("input", { type: "radio", name, value: id, checked: on });
        inp.addEventListener("change", () => Theme.setMode(id));
        return h("label", { class: "tcard small" + (on ? " on" : "") }, inp,
          id === "auto" ? h("span", { class: "sw2", innerHTML: Theme.swatch(Theme.get("light")) + Theme.swatch(Theme.get("dark")) }) : h("span", { innerHTML: Theme.swatch(t) }),
          h("strong", {}, id === "auto" ? "Automatic" : t.name));
      })), h("p", { class: "hint" }, "Change it any time under Appearance. You can make your own themes there too."));
    }
  }
  renderPickers();
  Theme.onChange(() => { renderPickers(); if (dlg().open && q("#thEditor").hidden) renderGallery(); });
})();
