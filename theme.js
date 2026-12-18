// Themes. Everything here lives in the browser: the chosen theme and your own themes in localStorage, uploaded pictures in IndexedDB.
// The server only ever sees the small per-item `style` objects (colors, a border, a pointer to a picture), never a picture itself.
//
// How a look is applied, lowest to highest priority:
//   1. the theme's colors / font / page background          (CSS variables on :root, plus the page background)
//   2. the theme's style for all items, then for one kind    (tasks, events, notes, projects, portions)
//   3. a theme chosen for one item                           (style.theme)
//   4. that item's own colors / card / text settings         (style.colors, style.card, style.title ...)
// 2 to 4 are CSS variables set on the card, so a card's own settings always win and nothing leaks into the next card.
(function () {
  "use strict";
  const LS_KEY = "tasks.theme";
  const KINDS = ["task", "event", "note", "project", "portion"];
  const UIKEYS = ["header", "tabs", "buttons", "dialog"];
  const COLORKEYS = ["bg", "card", "ink", "mute", "line", "accent", "accentInk", "late", "soon", "ok"];
  const COLORVAR = { bg: "--bg", card: "--card", ink: "--ink", mute: "--mute", line: "--line", accent: "--accent", accentInk: "--accent-ink", late: "--late", soon: "--soon", ok: "--ok" };

  const FONTS = {
    system: { label: "System", stack: 'system-ui,-apple-system,"Segoe UI",Roboto,sans-serif' },
    serif: { label: "Serif", stack: 'Georgia,"Times New Roman",serif' },
    mono: { label: "Monospace", stack: 'ui-monospace,"JetBrains Mono","SF Mono",Menlo,Consolas,monospace' },
    rounded: { label: "Rounded", stack: 'ui-rounded,"SF Pro Rounded","Nunito","Varela Round","Trebuchet MS",sans-serif' },
    hand: { label: "Handwriting", stack: '"Segoe Print","Bradley Hand","Chalkboard SE","Marker Felt","Comic Sans MS",cursive' },
    bold: { label: "Poster", stack: 'Impact,"Arial Black","Haettenschweiler",sans-serif' },
  };
  const SHADOWS = {
    none: "none", soft: "0 2px 10px rgba(0,0,0,.14)", lifted: "0 10px 26px rgba(0,0,0,.22)", hard: "4px 4px 0 var(--line)",
    glow: "0 0 0 1px color-mix(in srgb,var(--accent) 40%,transparent),0 0 16px color-mix(in srgb,var(--accent) 28%,transparent)",
  };
  const SIZES = { cover: "cover", contain: "contain", tile: "auto", stretch: "100% 100%", auto: "auto" };
  const POS = ["center", "top", "bottom", "left", "right", "top left", "top right", "bottom left", "bottom right"];
  const PATTERNS = ["none", "dots", "grid", "ruled", "notebook", "checker", "diagonal", "scanlines", "hearts", "stars"];
  const BSTYLES = ["solid", "dashed", "dotted", "double", "groove", "ridge", "none"];
  const BREPS = ["stretch", "round", "repeat", "space"];

  // ---------- validation (the server runs the same rules on item styles) ----------
  const COLOR_RE = /^(#[0-9a-f]{3,8}|(?:rgb|hsl)a?\([0-9.,%\s\/-]{3,40}\)|transparent)$/i;
  const PTR_RE = /^(local:[a-z0-9]{6,32}|url:https:\/\/[^\s"'()<>\\]{3,500})$/;
  const num = (v, lo, hi, step = 1) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n / step) * step)) : undefined; };
  const pick = (v, list) => (list.includes(v) ? v : undefined);
  const color = (v) => (typeof v === "string" && COLOR_RE.test(v.trim()) ? v.trim() : undefined);
  const ptr = (v) => (typeof v === "string" && PTR_RE.test(v) ? v : undefined);
  const font = (v) => (typeof v === "string" && /^[A-Za-z0-9 ,'-]{1,60}$/.test(v) ? v : undefined);
  const drop = (o) => { for (const k of Object.keys(o)) if (o[k] === undefined || (typeof o[k] === "object" && !Object.keys(o[k]).length)) delete o[k]; return o; };
  function cleanBox(b) {
    if (!b || typeof b !== "object") return {};
    return drop({
      bg: color(b.bg), bg2: color(b.bg2), angle: num(b.angle, 0, 360, 5), img: ptr(b.img), size: pick(b.size, Object.keys(SIZES)), pos: pick(b.pos, POS),
      shade: num(b.shade, 0, 0.95, 0.05), pattern: pick(b.pattern, PATTERNS), bw: num(b.bw, 0, 16), bc: color(b.bc), bs: pick(b.bs, BSTYLES),
      radius: num(b.radius, 0, 48), shadow: pick(b.shadow, Object.keys(SHADOWS)), stripe: num(b.stripe, 0, 16), stripeColor: color(b.stripeColor),
      bimg: ptr(b.bimg), bslice: num(b.bslice, 1, 200), bimgw: num(b.bimgw, 1, 40), brep: pick(b.brep, BREPS), fixed: b.fixed === true ? true : undefined,
    });
  }
  function cleanText(t) {
    if (!t || typeof t !== "object") return {};
    return drop({ color: color(t.color), font: font(t.font), size: num(t.size, 0.6, 3, 0.05), weight: num(t.weight, 100, 900, 100),
      italic: t.italic === true ? true : undefined, caps: t.caps === true ? true : undefined, underline: t.underline === true ? true : undefined });
  }
  // A style for one item, one kind of item, or all items. Returns null when nothing is left.
  function cleanStyle(s, { cap = 2000, theme = true } = {}) {
    if (s === null || s === undefined) return null;
    if (typeof s !== "object" || Array.isArray(s)) throw new Error("style must be an object or null");
    const colors = {};
    for (const k of COLORKEYS) { const c = color(s.colors && s.colors[k]); if (c) colors[k] = c; }
    const o = drop({
      theme: theme && typeof s.theme === "string" && /^[A-Za-z0-9:_-]{1,40}$/.test(s.theme) ? s.theme : undefined,
      icon: typeof s.icon === "string" && s.icon.trim() && !/[<>&"']/.test(s.icon) ? [...s.icon.trim()].slice(0, 4).join("") : undefined,
      colors, card: cleanBox(s.card), title: cleanText(s.title), meta: cleanText(s.meta), body: cleanText(s.body),
    });
    if (!Object.keys(o).length) return null;
    if (cap && JSON.stringify(o).length > cap) throw new Error("That style is too large (limit about 2 KB). Use fewer settings.");
    return o;
  }
  const cleanCSS = (s) => String(s || "").slice(0, 8000).replace(/@import[^;]*;?/gi, "").replace(/url\(\s*['"]?\s*(?:https?:)?\/\/[^)]*\)/gi, "none").replace(/<\/style/gi, "");
  const newId = () => "u_" + Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-5);

  // ---------- presets ----------
  const LIGHT = { bg: "#eef1f6", card: "#ffffff", ink: "#1b2433", mute: "#5d6a80", line: "#d7dde8", accent: "#2f4bdb", accentInk: "#ffffff", late: "#c2374a", soon: "#b26a00", ok: "#2b8a5a" };
  const DARK = { bg: "#12161f", card: "#1b2130", ink: "#e8ecf5", mute: "#98a3b8", line: "#2c3547", accent: "#7c93ff", accentInk: "#10142a", late: "#ff7a8c", soon: "#f0b24a", ok: "#5cc48f" };
  const BASE_COLORS = { light: LIGHT, dark: DARK };
  const PRESET_RAW = [
    { id: "light", name: "Light", base: "light", colors: LIGHT },
    { id: "dark", name: "Dark", base: "dark", colors: DARK },
    {
      id: "programmer", name: "Programmer", base: "dark",
      colors: { bg: "#0a0e0b", card: "#0f1612", ink: "#c9f7d2", mute: "#6fae82", line: "#1e3a28", accent: "#3ddc84", accentInk: "#04120a", late: "#ff5f56", soon: "#ffbd2e", ok: "#27c93f" },
      font: { family: "mono", size: 15 }, shape: { radius: 3 }, page: { pattern: "scanlines" },
      all: { card: { radius: 2, shadow: "glow", bw: 1 } },
      ui: { buttons: { radius: 2 }, tabs: { radius: 2 }, dialog: { radius: 4, shadow: "glow" } },
      css: 'header h1::before{content:"$ ";color:var(--accent)}\n.task:not(.event):not(.p-high) .title::before{content:"> ";color:var(--accent)}\n#tabs button{text-transform:lowercase}',
    },
    {
      id: "scholastic", name: "Scholastic", base: "light",
      colors: { bg: "#f4eddb", card: "#fffdf4", ink: "#1f2a52", mute: "#6a6d8a", line: "#d3c9a8", accent: "#2c4fa3", accentInk: "#ffffff", late: "#b3261e", soon: "#a35a00", ok: "#2e7d4f" },
      font: { family: "serif", size: 16 }, shape: { radius: 4 }, page: { pattern: "notebook" },
      all: { card: { radius: 3, stripe: 5, shadow: "soft" }, title: { font: "hand", weight: 600, size: 1.08 } },
      ui: { buttons: { radius: 3 }, tabs: { radius: 3 }, dialog: { radius: 4, bs: "solid", bw: 1 } },
      css: 'header h1{font-family:"Segoe Print","Bradley Hand","Comic Sans MS",cursive}\n#tabs button[aria-pressed="true"]{background:var(--accent);border-color:var(--accent);color:var(--accent-ink)}',
    },
    {
      id: "girlypop", name: "Girlypop", base: "light",
      colors: { bg: "#ffe3f1", card: "#fff7fb", ink: "#5b1a45", mute: "#b05d8f", line: "#ffb3d9", accent: "#ff4fa3", accentInk: "#ffffff", late: "#d6246e", soon: "#d9810a", ok: "#1fa97a" },
      font: { family: "rounded", size: 16 }, shape: { radius: 18 }, page: { bg2: "#e6dcff", angle: 160, pattern: "hearts" },
      all: { card: { radius: 20, bw: 2, shadow: "hard", stripe: 6 }, title: { font: "rounded", weight: 700 } },
      ui: { buttons: { radius: 99 }, tabs: { radius: 99 }, dialog: { radius: 26, bw: 2, shadow: "hard" } },
      css: '#tabs button[aria-pressed="true"]::before{content:"✨ "}\nheader h1::after{content:" ♡";color:var(--accent)}\n#tabs button[aria-pressed="true"]{background:var(--accent);border-color:var(--accent);color:var(--accent-ink)}',
    },
  ];

  // ---------- settings (this browser only) ----------
  const emptyTheme = (base) => cleanTheme({ base, colors: BASE_COLORS[base] });
  function cleanTheme(raw) {
    if (!raw || typeof raw !== "object") return null;
    const base = raw.base === "dark" ? "dark" : "light", colors = {};
    for (const k of COLORKEYS) colors[k] = color(raw.colors && raw.colors[k]) || BASE_COLORS[base][k];
    const t = {
      id: typeof raw.id === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(raw.id) ? raw.id : newId(), name: String(raw.name || "My theme").slice(0, 40), base, colors,
      font: drop({ family: font(raw.font && raw.font.family), size: num(raw.font && raw.font.size, 12, 24) }), shape: drop({ radius: num(raw.shape && raw.shape.radius, 0, 40) }),
      page: cleanBox(raw.page), all: cleanStyle(raw.all, { cap: 0, theme: false }) || {}, kinds: {}, ui: {}, css: cleanCSS(raw.css),
    };
    for (const k of KINDS) { const s = cleanStyle(raw.kinds && raw.kinds[k], { cap: 0, theme: false }); if (s) t.kinds[k] = s; }
    for (const k of UIKEYS) { const b = cleanBox(raw.ui && raw.ui[k]); if (Object.keys(b).length) t.ui[k] = b; }
    return t;
  }
  const PRESETS = PRESET_RAW.map((p) => ({ ...cleanTheme(p), builtin: true }));
  const listeners = [];
  const fire = () => listeners.forEach((f) => { try { f(); } catch (e) { console.error(e); } });
  let S = loadSettings();
  function loadSettings() {
    try {
      const o = JSON.parse(localStorage.getItem(LS_KEY) || "{}");
      return { mode: typeof o.mode === "string" ? o.mode : "auto", themes: (Array.isArray(o.themes) ? o.themes : []).map(cleanTheme).filter(Boolean).filter((t) => !PRESETS.some((p) => p.id === t.id)) };
    } catch { return { mode: "auto", themes: [] }; }
  }
  const persist = () => { try { localStorage.setItem(LS_KEY, JSON.stringify(S)); } catch (e) { console.warn("Couldn't save the theme", e); } };
  const darkNow = () => !!(window.matchMedia && matchMedia("(prefers-color-scheme: dark)").matches);
  const all = () => [...PRESETS, ...S.themes];
  const get = (id) => all().find((t) => t.id === id) || null;
  const resolveId = () => (S.mode === "auto" || !get(S.mode) ? (darkNow() ? "dark" : "light") : S.mode);
  let previewing = null;
  const active = () => previewing || get(resolveId());

  // ---------- pictures: stored in IndexedDB, referenced by pointer ----------
  const urls = new Map(), missing = new Set();
  let dbp = null;
  const getDB = () => (dbp ||= new Promise((res, rej) => {
    if (typeof indexedDB === "undefined") return rej(new Error("This browser can't keep pictures. You can still link to an image by its web address."));
    const r = indexedDB.open("planner-assets", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("blobs");
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }));
  const idb = async (mode, f) => {
    const db = await getDB();
    return new Promise((res, rej) => { const r = f(db.transaction("blobs", mode).objectStore("blobs")); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  };
  const ptrUrl = (p) => {
    if (typeof p !== "string") return null;
    if (p.startsWith("url:")) return PTR_RE.test(p) ? p.slice(4) : null;
    const m = /^local:([a-z0-9]{6,32})$/.exec(p);
    return m ? urls.get(m[1]) || null : null;
  };
  const refsIn = (obj) => [...new Set([...JSON.stringify(obj || {}).matchAll(/"local:([a-z0-9]{6,32})"/g)].map((m) => m[1]))];
  async function prepareImage(file) {
    if (!/^image\//.test(file.type)) throw new Error("That isn't an image.");
    if (/gif|svg/.test(file.type)) { if (file.size > 4e6) throw new Error("That file is over 4 MB."); return file; }
    try {
      const bmp = await createImageBitmap(file), k = Math.min(1, 1920 / Math.max(bmp.width, bmp.height));
      if (k === 1 && file.size < 1.5e6) return file;
      const c = document.createElement("canvas");
      c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
      c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
      const out = await new Promise((r) => c.toBlob(r, "image/webp", 0.86));
      return out && out.size < file.size ? out : file;
    } catch { if (file.size > 6e6) throw new Error("That image is too big to shrink here. Try a smaller one."); return file; }
  }
  const assets = {
    async put(file) {
      const blob = await prepareImage(file), id = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
      await idb("readwrite", (s) => s.put({ blob, name: String(file.name || "image").slice(0, 60), type: blob.type, size: blob.size, added: Date.now() }, id));
      urls.set(id, URL.createObjectURL(blob)); missing.delete(id);
      return id;
    },
    async list() {
      const [keys, recs] = await Promise.all([idb("readonly", (s) => s.getAllKeys()), idb("readonly", (s) => s.getAll())]);
      return keys.map((id, i) => ({ id, name: recs[i].name, size: recs[i].size, type: recs[i].type, added: recs[i].added, url: urls.get(id) || null }));
    },
    async remove(id) { await idb("readwrite", (s) => s.delete(id)); const u = urls.get(id); if (u) URL.revokeObjectURL(u); urls.delete(id); missing.add(id); },
    // Loads pictures this page needs into memory. Resolves true if any new one became available.
    async preload(ids) {
      let any = false;
      for (const id of ids) {
        if (urls.has(id) || missing.has(id)) continue;
        try { const rec = await idb("readonly", (s) => s.get(id)); if (rec) { urls.set(id, URL.createObjectURL(rec.blob)); any = true; } else missing.add(id); }
        catch { missing.add(id); }
      }
      return any;
    },
    has: (ptrStr) => !!ptrUrl(ptrStr),
  };

  // ---------- CSS ----------
  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  const decl = (o) => Object.entries(o).filter(([, v]) => v !== undefined && v !== "").map(([k, v]) => `${k}:${v}`).join(";");
  const svgUrl = (inner, w, h) => `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' width='${w}' height='${h}'>${inner}</svg>`)}")`;
  const ink = (n) => `color-mix(in srgb,var(--ink) ${n}%,transparent)`;
  const HEART = "M12 21s-7-4.6-9.3-9C1.2 8.8 3 5.5 6.2 5.5c2 0 3.5 1.1 5.8 3.4 2.3-2.3 3.8-3.4 5.8-3.4 3.2 0 5 3.3 3.5 6.5C19 16.4 12 21 12 21z";
  const STAR = "M12 2l2.9 6.6 7.1.6-5.4 4.7 1.7 7-6.3-3.8-6.3 3.8 1.7-7L2 9.2l7.1-.6z";
  const L = (img, size = "auto", rep = "repeat") => ({ img, size, pos: "0 0", rep });
  function patternLayers(name) {
    switch (name) {
      case "dots": return [L(`radial-gradient(${ink(16)} 1.2px,transparent 1.7px)`, "18px 18px")];
      case "grid": return [L(`linear-gradient(${ink(9)} 1px,transparent 1px)`, "26px 26px"), L(`linear-gradient(90deg,${ink(9)} 1px,transparent 1px)`, "26px 26px")];
      case "ruled": return [L(`repeating-linear-gradient(transparent 0 27px,color-mix(in srgb,var(--accent) 26%,transparent) 27px 28px)`)];
      case "notebook": return [L(`linear-gradient(90deg,transparent 70px,color-mix(in srgb,#d9534f 45%,transparent) 70px 72px,transparent 72px)`, "auto", "no-repeat"),
        L(`repeating-linear-gradient(transparent 0 27px,color-mix(in srgb,var(--accent) 24%,transparent) 27px 28px)`)];
      case "checker": return [L(`conic-gradient(${ink(7)} 25%,transparent 0 50%,${ink(7)} 0 75%,transparent 0)`, "34px 34px")];
      case "diagonal": return [L(`repeating-linear-gradient(45deg,${ink(7)} 0 2px,transparent 2px 13px)`)];
      case "scanlines": return [L(`repeating-linear-gradient(0deg,${ink(6)} 0 1px,transparent 1px 3px)`)];
      case "hearts": return [L(svgUrl(`<path transform='translate(6 8) scale(1.15)' fill='#ff6fb1' fill-opacity='.2' d='${HEART}'/><path transform='translate(48 44) scale(.7)' fill='#ff9ed0' fill-opacity='.22' d='${HEART}'/>`, 80, 80), "80px 80px")];
      case "stars": return [L(svgUrl(`<path transform='translate(8 8) scale(1)' fill='#f2b632' fill-opacity='.2' d='${STAR}'/><path transform='translate(46 40) scale(.55)' fill='#f2b632' fill-opacity='.22' d='${STAR}'/>`, 72, 72), "72px 72px")];
      default: return [];
    }
  }
  // One box (a card, the page, the header...) in a neutral form; toVars / toDecls turn it into CSS.
  function boxProps(b, o = {}) {
    b = b || {};
    const p = {}, layers = [], imgUrl = b.img && ptrUrl(b.img), base = o.baseVar || "--card";
    if (b.pattern && b.pattern !== "none") layers.push(...patternLayers(b.pattern));
    if (b.shade && imgUrl) { const sh = `color-mix(in srgb,var(${base}) ${Math.round(b.shade * 100)}%,transparent)`; layers.push(L(`linear-gradient(${sh},${sh})`, "auto", "no-repeat")); }
    if (imgUrl) layers.push({ img: `url("${imgUrl}")`, size: SIZES[b.size || "cover"], pos: b.pos || "center", rep: b.size === "tile" ? "repeat" : "no-repeat" });
    if (b.bg2) layers.push(L(`linear-gradient(${b.angle ?? 135}deg,${b.bg || `var(${base})`},${b.bg2})`, "auto", "no-repeat"));
    if (layers.length) Object.assign(p, { img: layers.map((l) => l.img).join(","), size: layers.map((l) => l.size).join(","), pos: layers.map((l) => l.pos).join(","), rep: layers.map((l) => l.rep).join(",") });
    if (b.bg) p.bgColor = b.bg;
    const bimg = b.bimg && ptrUrl(b.bimg);
    if (bimg) { const w = b.bimgw ?? 12; Object.assign(p, { bimg: `url("${bimg}") ${b.bslice ?? 30} / ${w}px ${b.brep ?? "round"}`, bw: w + "px", bs: "solid", stripeW: w + "px" }); }
    else {
      if (b.bw !== undefined) p.bw = b.bw + "px";
      if (b.bs) p.bs = b.bs;
      if (b.bc) p.bc = b.bc;
      if (b.stripe !== undefined) p.stripeW = b.stripe + "px";
      if (b.stripeColor) p.stripeC = b.stripeColor;
    }
    if (b.radius !== undefined) p.radius = b.radius + "px";
    if (b.shadow) p.shadow = SHADOWS[b.shadow];
    if (b.fixed) p.fixed = true;
    return p;
  }
  const defined = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== "")); // layering must never let "unset" overwrite a value
  const toVars = (p) => defined({ "--c-bg": p.bgColor, "--c-img": p.img, "--c-size": p.size, "--c-pos": p.pos, "--c-rep": p.rep, "--c-bw": p.bw, "--c-bs": p.bs, "--c-bc": p.bc,
    "--c-bimg": p.bimg, "--c-radius": p.radius, "--c-shadow": p.shadow, "--stripe-w": p.stripeW, "--stripe-c": p.stripeC });
  const toDecls = (p) => defined({ "background-color": p.bgColor, "background-image": p.img, "background-size": p.size, "background-position": p.pos, "background-repeat": p.rep,
    "border-width": p.bw, "border-style": p.bs, "border-color": p.bc, "border-image": p.bimg, "border-radius": p.radius, "box-shadow": p.shadow });
  const fontStack = (f) => (!f ? undefined : FONTS[f] ? FONTS[f].stack : `"${f.replace(/['"]/g, "")}",system-ui,sans-serif`);
  function textVars(t, pre) {
    if (!t) return {};
    return defined({ [`--${pre}-color`]: t.color, [`--${pre}-font`]: fontStack(t.font), [`--${pre}-size`]: t.size, [`--${pre}-weight`]: t.weight,
      [`--${pre}-style`]: t.italic ? "italic" : undefined, [`--${pre}-case`]: t.caps ? "uppercase" : undefined, [`--${pre}-deco`]: t.underline ? "underline" : undefined });
  }
  function styleVars(s) {
    const v = {};
    if (!s) return v;
    for (const [k, c] of Object.entries(s.colors || {})) v[COLORVAR[k]] = c;
    Object.assign(v, toVars(boxProps(s.card)), textVars(s.title, "t"), textVars(s.meta, "m"), textVars(s.body, "b"));
    return v;
  }
  const KSEL = { task: ".task:not(.event)", event: ".task.event", note: ".note:not(.proj)", project: ".note.proj, #projHead", portion: ".portion" };
  const UISEL = { header: "#app > header", tabs: "#tabs button", buttons: "button:not(.primary):not(.check):not(.day):not(.chip):not(.tagbtn):not(.plain)", dialog: "dialog" };
  function buildCSS(th) {
    const root = {}, page = boxProps(th.page, { baseVar: "--bg" });
    for (const k of COLORKEYS) root[COLORVAR[k]] = th.colors[k];
    if (page.bgColor) root["--bg"] = page.bgColor;
    Object.assign(root, { "--font": fontStack(th.font.family) || FONTS.system.stack, "--fs": (th.font.size ?? 16) + "px", "--radius": (th.shape.radius ?? 10) + "px",
      "--p-img": page.img, "--p-size": page.size, "--p-pos": page.pos, "--p-rep": page.rep, "--p-att": page.fixed ? "fixed" : undefined, "color-scheme": th.base });
    let css = `:root{${decl(root)}}\n`;
    const a = decl(styleVars(th.all));
    if (a) css += `.task,.note,.portion{${a}}\n`;
    for (const k of KINDS) { const d = decl(styleVars(th.kinds[k])); if (d) css += `${KSEL[k]}{${d}}\n`; }
    for (const k of UIKEYS) {
      const p = boxProps(th.ui[k]), d = decl(toDecls(p));
      if (d) css += `${UISEL[k]}{${d}${k === "header" ? ";padding:12px 14px" : ""}}\n`;
    }
    return css + th.css;
  }
  function apply() {
    const th = active();
    if (!th) return;
    let el = document.getElementById("theme-css");
    if (!el) { el = document.createElement("style"); el.id = "theme-css"; document.head.appendChild(el); }
    el.textContent = buildCSS(th);
    document.documentElement.dataset.theme = th.id;
  }

  // ---------- per item ----------
  const COLORS_NO_PAGE = COLORKEYS.filter((k) => k !== "bg");
  function itemVars(kind, s) {
    const v = {}, th = s && s.theme ? get(s.theme) : null;
    if (th) {
      for (const k of COLORS_NO_PAGE) v[COLORVAR[k]] = th.colors[k];
      Object.assign(v, defined({ "--font": fontStack(th.font.family), "--radius": th.shape.radius !== undefined ? th.shape.radius + "px" : undefined }), styleVars(th.all), styleVars(th.kinds[kind]));
    }
    return Object.assign(v, styleVars(s));
  }
  const sx = (kind, s) => { if (!s) return ""; const d = decl(itemVars(kind, s)); return d ? ` style="${esc(d)}"` : ""; };
  const chipSx = (s) => { const c = s && ((s.colors && s.colors.accent) || (s.theme && get(s.theme) && get(s.theme).colors.accent)); return c ? ` style="--accent:${esc(c)}"` : ""; };
  function icon(kind, s) {
    const at = (th) => th && ((th.kinds[kind] && th.kinds[kind].icon) || (th.all && th.all.icon));
    return (s && s.icon) || at(s && s.theme && get(s.theme)) || at(active()) || "";
  }

  // ---------- editing themes ----------
  function saveTheme(t) {
    const c = cleanTheme(t);
    if (!c || PRESETS.some((p) => p.id === c.id)) throw new Error("Built-in themes can't be changed. Make a copy first.");
    const i = S.themes.findIndex((x) => x.id === c.id);
    if (i >= 0) S.themes[i] = c; else S.themes.push(c);
    persist(); previewing = null; apply(); fire();
    return c;
  }
  function deleteTheme(id) {
    S.themes = S.themes.filter((t) => t.id !== id);
    if (S.mode === id) S.mode = "auto";
    persist(); apply(); fire();
  }
  const copyOf = (id, name) => { const t = JSON.parse(JSON.stringify(get(id) || emptyTheme("light"))); delete t.builtin; return { ...t, id: newId(), name: name || t.name + " copy" }; };
  function setMode(id) { S.mode = id === "auto" || get(id) ? id : "auto"; previewing = null; persist(); apply(); fire(); }
  function preview(t) { previewing = t ? cleanTheme(t) : null; apply(); }
  const swatch = (th) => `<span class="sw" style="background:${esc(th.colors.bg)};border-color:${esc(th.colors.line)}"><i style="background:${esc(th.colors.card)};border-color:${esc(th.colors.line)}"></i><b style="background:${esc(th.colors.accent)}"></b><u style="background:${esc(th.colors.ink)}"></u></span>`;

  // Export carries any local pictures along (as data URLs) so the theme works on another device.
  const toDataUrl = (blob) => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => rej(r.error); r.readAsDataURL(blob); });
  async function exportTheme(id) {
    const t = get(id);
    if (!t) throw new Error("No such theme");
    const out = { format: "planner-theme", version: 1, theme: { ...t, builtin: undefined }, images: {} };
    for (const aid of refsIn(t)) { try { const rec = await idb("readonly", (s) => s.get(aid)); if (rec) out.images[aid] = await toDataUrl(rec.blob); } catch { /* skipped */ } }
    return JSON.stringify(out, null, 1);
  }
  async function importTheme(text) {
    let o;
    try { o = JSON.parse(text); } catch { throw new Error("That file isn't a theme."); }
    if (!o || o.format !== "planner-theme" || !o.theme) throw new Error("That file isn't a theme made by this app.");
    const map = {};
    for (const [oldId, data] of Object.entries(o.images || {})) {
      if (!/^data:image\/[a-z0-9.+-]+;base64,/i.test(data) || data.length > 8e6) continue;
      const m = /^data:(image\/[a-z0-9.+-]+);base64,(.*)$/is.exec(data), bin = atob(m[2]), bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      map[oldId] = await assets.put(new File([bytes], "imported", { type: m[1] }));
    }
    const raw = JSON.parse(JSON.stringify(o.theme).replace(/"local:([a-z0-9]{6,32})"/g, (m, id) => (map[id] ? `"local:${map[id]}"` : '"none"')));
    raw.id = newId(); raw.name = String(raw.name || "Imported") + " (imported)";
    const t = cleanTheme(raw);
    S.themes.push(t); persist(); fire();
    return { theme: t, hasCss: !!t.css };
  }

  // ---------- go ----------
  apply();
  if (window.matchMedia) { try { matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => { if (S.mode === "auto" || !get(S.mode)) { apply(); fire(); } }); } catch { /* old browser */ } }
  assets.preload(refsIn(S.themes).concat(refsIn(PRESETS))).then((any) => { if (any) { apply(); fire(); } });
  window.Theme = {
    KINDS, UIKEYS, COLORKEYS, FONTS, SHADOWS, SIZES, POS, PATTERNS, BSTYLES, BREPS,
    all, get, active, mode: () => S.mode, setMode, saveTheme, deleteTheme, copyOf, emptyTheme, preview, swatch, apply,
    cleanTheme, cleanStyle, ptrUrl, refsIn, assets, sx, chipSx, icon, cssText: (kind, s) => decl(itemVars(kind, s)), exportTheme, importTheme, onChange: (f) => listeners.push(f),
    _css: () => buildCSS(active()),
  };
})();
