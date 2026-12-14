// Progress Tracker front-end. Data lives in Google Sheets via apps-script/Code.gs.
const APP_VERSION = "8";   // must match <html data-v="..."> in index.html
if (document.documentElement.dataset.v !== APP_VERSION && window.fatal)
  window.fatal("Файли сайту різних версій (index.html: " + document.documentElement.dataset.v + ", app.js: " + APP_VERSION + "). Завантажте на GitHub ВСІ файли з останнього оновлення.");
const API_URL = (window.TRACKER_CONFIG || {}).API_URL;
// Browser storage can be blocked (in-app browsers, private tabs); never let that stop the site.
const ss = {
  get: k => { try { return sessionStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { sessionStorage.setItem(k, v); } catch {} },
  del: k => { try { sessionStorage.removeItem(k); } catch {} }
};
const POLL_MS = 30000;
// Project types and the stages each one has. The LAST stage of a type is the one that raises "Перекладено".
const ALL_STAGES = { clean: "Клін", translate: "Переклад", type: "Тайп", beta: "Бета", edit: "Редагування" };
const KINDS = { "Комікс": ["clean", "translate", "type", "beta"], "Роман": ["translate", "edit"] };
const kindOf = t => (t && KINDS[t.kind]) ? t.kind : "Комікс";
const stagesOf = t => KINDS[kindOf(t)].map(k => [k, ALL_STAGES[k]]);
const lastStage = t => { const k = KINDS[kindOf(t)]; return k[k.length - 1]; };
const ICON = ["–", "🕒", "✓"];
const ICON_TITLE = ["Не розпочато", "В процесі", "Готово"];
const stage = v => [0, 1, 2].includes(Number(v)) ? Number(v) : 0;

const $ = s => document.querySelector(s);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const safeUrl = u => /^https?:\/\//i.test(u) ? u : "";
const pct = (a, t) => t > 0 ? Math.min(100, Math.round(a / t * 100)) : 0;

let pw = ss.get("pt_pw") || "";
let db = { Titles: [], Chapters: [], Tasks: [], Log: [] };
let lastHash = "", pending = 0, editingId = null, detailId = null;

// ---- API ---------------------------------------------------------------
async function api(body) {
  // text/plain avoids a CORS preflight, which Apps Script can't answer.
  let text;
  try {
    const r = await fetch(API_URL, { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify({ pw, ...body }) });
    text = await r.text();
  } catch (e) { throw new Error("NET:" + e.message); }
  let d;
  try { d = JSON.parse(text); } catch { throw new Error("NOTJSON:" + text.replace(/\s+/g, " ").slice(0, 100)); }
  if (d.error) throw new Error(d.error);
  return d;
}
// Human-readable reason for a failed request.
function describeError(e) {
  const m = e.message || String(e);
  if (m.startsWith("NET:")) return "немає зв'язку зі скриптом (" + m.slice(4) + "). Перевірте API_URL у config.js і чи доступ до Web app — «Anyone».";
  if (m.startsWith("NOTJSON:")) return "скрипт відповів не даними, а сторінкою: «" + m.slice(8) + "». Зазвичай це означає, що доступ не «Anyone» або URL неправильний.";
  return "помилка скрипта: " + m;
}
function normalize(d) {
  const n = v => Number(v) || 0;
  return {
    Titles: (d.Titles || []).map(t => ({ ...t, total: n(t.total), translated: n(t.translated), published: n(t.published) })),
    Chapters: (d.Chapters || []).filter((c, i, a) => a.findIndex(x => x.id === c.id) === i).map(c => ({ ...c, number: Number(c.number), clean: stage(c.clean), translate: stage(c.translate), type: stage(c.type), beta: stage(c.beta), edit: stage(c.edit) })),
    Tasks: (d.Tasks || []).map(t => ({ ...t, done: t.done === true || String(t.done).toUpperCase() === "TRUE" })),
    Log: d.Log || []
  };
}
function setSync(state) { const s = $("#sync"); s.className = "small " + state; }
function toast(msg, ok) {   // top layer, so it stays visible above open dialogs
  const t = $("#toast"); t.textContent = msg; t.hidden = false;
  t.style.background = ok ? "var(--pink)" : "var(--err)"; t.style.color = ok ? "#3d2e23" : "#fff";
  try { if (t.matches(":popover-open")) t.hidePopover(); t.showPopover(); } catch {}
  clearTimeout(toast.h);
  toast.h = setTimeout(() => { try { t.hidePopover(); } catch {} t.hidden = true; }, ok ? 3000 : 10000);
}

async function refresh(force) {
  if (pending && !force) return;
  try {
    setSync("busy");
    const d = await api({ action: "read" });
    checkSchema(d);
    const h = JSON.stringify(d);
    if (force || h !== lastHash) { lastHash = h; db = normalize(d); render(); if ($("#dlgDetail").open) renderDetail(); if ($("#dlgTasks").open) renderTasks(); }
    setSync("ok");
  } catch (e) {
    if (e.message === "auth") logout(); else { setSync("err"); $("#sync").title = describeError(e); }
  }
}
let queue = Promise.resolve(), failures = 0;
function write(op) {            // one request at a time, in click order
  pending++; setSync("busy");
  queue = queue.then(() => api(op)).catch(e => { failures++; toast("Не вдалося зберегти: " + e.message); })
    .then(() => { pending--; if (!pending) refresh(true); });
  return queue;
}
// Warns when the deployed Google script is older than this site expects.
function checkSchema(d) {
  $("#bannerUrl").textContent = API_URL.slice(-16);
  const sc = d._schema, has = (sheet, col) => !!(sc && sc[sheet] && sc[sheet].includes(col));
  $("#banner").hidden = has("Chapters", "edit") && has("Titles", "kind") && has("Titles", "updated");
}
function put(sheet, row) {
  const arr = db[sheet], i = arr.findIndex(x => x.id === row.id);
  i < 0 ? arr.push(row) : arr[i] = row;
  render(); if ($("#dlgDetail").open) renderDetail();
  return write({ action: "upsert", sheet, row });
}
function del(sheet, id) {
  db[sheet] = db[sheet].filter(x => x.id !== id);
  render(); if ($("#dlgDetail").open) renderDetail();
  return write({ action: "delete", sheet, id });
}
const addLog = text => put("Log", { id: crypto.randomUUID(), t: new Date().toISOString(), text });

// ---- Derived data --------------------------------------------------------
const chaptersOf = id => db.Chapters.filter(c => c.titleId === id).sort((a, b) => a.number - b.number);
// Chapter progress as chapter NUMBERS: highest chapter with Бета done / with all four stages done.
function bench(t) {
  const ch = chaptersOf(t.id);
  const last = lastStage(t);
  return { ch, tr: ch.filter(c => c[last] === 2).reduce((m, c) => Math.max(m, c.number), 0) };
}
// "Перекладено" = highest chapter with Бета done (the number typed in the profile is a baseline).
// "Викладено" is only the number typed in the profile.
function stats(t) {
  const b = bench(t);
  if (!b.ch.length) return { total: t.total, translated: t.translated, published: t.published, hasCh: false };
  return { total: Math.max(t.total, b.ch[b.ch.length - 1].number), translated: Math.max(t.translated, b.tr), published: t.published, hasCh: true };
}

// ---- Dates ---------------------------------------------------------------------
const DAY = 86400000;
function parseDate(v) {
  if (!v) return null;
  const str = String(v).trim(); let m;
  if ((m = str.match(/^(\d{4})-(\d{2})-(\d{2})$/))) return new Date(+m[1], m[2] - 1, +m[3]);
  if ((m = str.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/))) return new Date(+m[3], m[2] - 1, +m[1]);
  const d = new Date(str); return isNaN(d) ? null : new Date(d.getFullYear(), d.getMonth(), d.getDate());
}
const isoDate = d => d ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}` : "";
const fmtDate = d => d ? d.toLocaleDateString("uk-UA") : "—";
const todayDate = () => { const n = new Date(); return new Date(n.getFullYear(), n.getMonth(), n.getDate()); };
const dateKey = v => { const d = parseDate(v); return d ? d.getTime() : Number.MAX_SAFE_INTEGER; };   // empty dates sort last
const plural = (n, [one, few, many]) => { const a = n % 10, b = n % 100; return n + " " + (a === 1 && b !== 11 ? one : a >= 2 && a <= 4 && (b < 12 || b > 14) ? few : many); };
function ago(d) {                                    // never shows less than a day
  const n = Math.max(1, Math.round((todayDate() - d) / DAY));
  if (n < 30) return plural(n, ["день", "дні", "днів"]) + " тому";
  if (n < 365) return plural(Math.max(1, Math.floor(n / 30.4375)), ["місяць", "місяці", "місяців"]) + " тому";
  const y = Math.floor(n / 365.25), mo = Math.floor((n - y * 365.25) / 30.4375);
  return plural(y, ["рік", "роки", "років"]) + (mo ? ` ${mo} міс.` : "") + " тому";
}
function isStale(d) {                                // last update more than 6 months ago
  if (!d) return false;
  const lim = new Date(d); lim.setMonth(lim.getMonth() + 6); return lim < todayDate();
}

// ---- Main list (codename is intentionally NOT shown here) -----------------
function render() {
  const q = $("#search").value.trim().toLowerCase();
  const mode = $("#sort").value;
  const ready = t => { const s = stats(t); return pct(s.translated, s.total); };
  const list = db.Titles
    .filter(t => !q || t.name.toLowerCase().includes(q) || String(t.codename || "").toLowerCase().includes(q))
    .sort((a, b) =>
      mode === "most" ? ready(b) - ready(a) :
      mode === "least" ? ready(a) - ready(b) :
      mode === "oldest" ? dateKey(a.started) - dateKey(b.started) :        // longest since "Почато" first
      mode === "forgotten" ? dateKey(a.updated) - dateKey(b.updated) :     // longest since last update first
      a.name.localeCompare(b.name, "uk"));

  const all = db.Titles.map(stats);
  $("#stats").innerHTML =
    `<span>Тайтлів: <b>${db.Titles.length}</b></span>` +
    `<span>В процесі: <b>${db.Titles.filter(t => t.ourStatus === "В процесі").length}</b></span>` +
    `<span>Перекладено: <b>${all.reduce((s, x) => s + x.translated, 0)}</b></span>` +
    `<span>Викладено: <b>${all.reduce((s, x) => s + x.published, 0)}</b></span>`;

  $("#list").innerHTML = list.map(t => {
    const s = stats(t), orig = safeUrl(t.origUrl), site = safeUrl(t.siteUrl);
    const st = parseDate(t.started), up = parseDate(t.updated), stale = isStale(up);
    return `<article class="item${stale ? " is-stale" : ""}">
      <h3><span>${esc(t.name)}</span><span class="small">${pct(s.translated, s.total)}% перекладено</span></h3>
      <div class="tags"><span class="tag">У нас: ${esc(t.ourStatus)}</span><span class="tag">Оригінал: ${esc(t.origStatus)}</span>${t.collab ? `<span class="tag">Колаб: ${esc(t.collab)}</span>` : ""}</div>
      ${st || up ? `<div class="dates small">${st ? `<span title="${fmtDate(st)}">Почато: ${ago(st)}</span>` : ""}${up ? `<span class="${stale ? "stale" : ""}" title="${fmtDate(up)}">${stale ? "⚠ " : ""}Останнє оновлення: ${ago(up)}</span>` : ""}</div>` : ""}
      <div class="small">Перекладено ${s.translated} / ${s.total}</div>
      <div class="bar"><i style="width:${pct(s.translated, s.total)}%"></i></div>
      <div class="small">Викладено ${s.published} / ${s.total}</div>
      <div class="bar pub"><i style="width:${pct(s.published, s.total)}%"></i></div>
      <div class="small">${orig ? `<a href="${esc(orig)}" target="_blank" rel="noopener">Оригінал</a>` : ""} ${site ? `· <a href="${esc(site)}" target="_blank" rel="noopener">Наш сайт</a>` : ""}</div>
      <div class="acts">
        <button data-act="detail" data-id="${esc(t.id)}">Деталі</button>
        <button data-act="edit" data-id="${esc(t.id)}">Редагувати</button>
        <button data-act="del" data-id="${esc(t.id)}">Видалити</button>
      </div></article>`;
  }).join("") || `<p class="small">Нічого не знайдено.</p>`;
}
$("#list").addEventListener("click", e => {
  const b = e.target.closest("button[data-act]"); if (!b) return;
  const t = db.Titles.find(x => x.id === b.dataset.id); if (!t) return;
  if (b.dataset.act === "detail") return openDetail(t.id);
  if (b.dataset.act === "edit") return openForm(t);
  if (b.dataset.act === "del" && confirm(`Видалити «${t.name}» разом з розділами?`)) {
    chaptersOf(t.id).forEach(c => { dropTasks(c.id); del("Chapters", c.id); });
    del("Titles", t.id); addLog(`Видалено «${t.name}»`);
  }
});
$("#sort").onchange = render;
$("#search").oninput = render;

// ---- Title form --------------------------------------------------------------
function openForm(t) {
  editingId = t?.id ?? null;
  const f = $("#formTitle"); f.reset();
  $("#dlgTitleHead").textContent = t ? "Редагувати тайтл" : "Новий тайтл";
  $("#saveTitle").textContent = t ? "Зберегти" : "Додати";
  const b = t && bench(t), hasCh = !!(b && b.ch.length);
  if (t) { const s = stats(t); for (const [k, v] of Object.entries({ ...t, translated: s.translated, published: s.published, started: isoDate(parseDate(t.started)), updated: isoDate(parseDate(t.updated)) })) if (f.elements[k]) f.elements[k].value = v; }
  f.elements.kind.value = kindOf(t);
  f.elements.translated.min = hasCh ? b.tr : 0;       // can't go below what the chapters already show
  $("#derivedNote").textContent = hasCh ? `Перекладено не менше за останній розділ із готовою Бетою (${b.tr}). Щоб зменшити — зніміть позначку в розділах.` : "";
  $("#derivedNote").hidden = !hasCh;
  $("#dlgTitle").showModal();
}
$("#btnAdd").onclick = () => openForm(null);
$("#cancelTitle").onclick = () => $("#dlgTitle").close();
$("#formTitle").addEventListener("submit", e => {
  const d = Object.fromEntries(new FormData(e.target));
  d.total = Math.max(0, +d.total || 0);
  if ("translated" in d) { d.translated = Math.min(d.total, Math.max(0, +d.translated || 0)); d.published = Math.min(d.total, Math.max(0, +d.published || 0)); }
  const old = editingId && db.Titles.find(x => x.id === editingId);
  if (old && stats(old).hasCh) {                    // unchanged shown values are not saved as a new baseline
    const so = stats(old);
    if (d.translated === so.translated) d.translated = old.translated;
    if (d.published === so.published) d.published = old.published;
  }
  if (old) { put("Titles", { ...old, ...d }); addLog(`Змінено «${d.name}»`); }
  else { put("Titles", { id: crypto.randomUUID(), translated: 0, published: 0, ...d }); addLog(`Додано «${d.name}»`); }
});

// ---- Chapter stages <-> tasks journal -------------------------------------------
// A stage set to "in progress" becomes a task; "done" ticks it; "not started" removes it.
function syncTask(t, c, k, state) {
  const id = `ch:${c.id}:${k}`, old = db.Tasks.find(x => x.id === id);
  if (state === 0) { if (old) del("Tasks", id); return; }
  put("Tasks", { id, text: `«${t.name}» — розділ ${c.number}: ${ALL_STAGES[k]}`, done: state === 2, t: old ? old.t : new Date().toISOString() });
}
function dropTasks(chapterId) {
  db.Tasks.filter(x => String(x.id).startsWith(`ch:${chapterId}:`)).forEach(x => del("Tasks", x.id));
}

// ---- Details: codename + chapters. Edits are drafted and written by the "Зберегти" button ----
let draft = [], dirty = false;
const draftSorted = () => [...draft].sort((a, b) => a.number - b.number);
function setDirty(v) { dirty = v; $("#dSave").disabled = !v; $("#dSave").textContent = v ? "Зберегти зміни" : "Збережено ✓"; }
function openDetail(id) {
  detailId = id; draft = chaptersOf(id).map(c => ({ ...c })); setDirty(false);
  $("#chapErr").hidden = true; renderDetail(); $("#dlgDetail").showModal();
}
function closeDetail() {
  if (dirty && !confirm("Є незбережені зміни. Закрити без збереження?")) return false;
  dirty = false; $("#dlgDetail").close(); return true;
}
function renderDetail() {
  const t = db.Titles.find(x => x.id === detailId);
  if (!t) { dirty = false; return $("#dlgDetail").close(); }
  const s = stats(t), ch = draftSorted();
  $("#dName").textContent = t.name;
  $("#dMeta").innerHTML = `Кодова назва: <b>${esc(t.codename || "—")}</b><br>Почато: ${fmtDate(parseDate(t.started))} · Останнє оновлення: ${fmtDate(parseDate(t.updated))}`;
  $("#dProgress").innerHTML =
    `<div class="small">Перекладено ${s.translated} / ${s.total}</div><div class="bar"><i style="width:${pct(s.translated, s.total)}%"></i></div>` +
    `<div class="small">Викладено ${s.published} / ${s.total}</div><div class="bar pub"><i style="width:${pct(s.published, s.total)}%"></i></div>`;
  const stg = stagesOf(t);
  const done = ch.reduce((n, c) => n + stg.filter(([k]) => c[k] === 2).length, 0);
  $("#chapHead").textContent = ch.length ? `Розділи: ${ch.length} (завдань зроблено ${done} з ${ch.length * stg.length})` : "Розділи";
  const box = $("#chapList"), scroll = box.scrollTop;
  box.innerHTML = ch.length
    ? `<table class="chtable"><thead><tr><th>Розділ</th>${stg.map(s => `<th>${s[1]}</th>`).join("")}<th></th></tr></thead><tbody>` +
      ch.map(c => `<tr><td class="num">${esc(c.number)}</td>` +
        stg.map(([k]) => `<td><button class="cell s${c[k]}" data-chap="${esc(c.id)}" data-k="${k}" title="${ICON_TITLE[c[k]]}">${ICON[c[k]]}</button></td>`).join("") +
        `<td><button class="x" data-delchap="${esc(c.id)}" title="Видалити розділ">✕</button></td></tr>`).join("") +
      `</tbody></table>`
    : `<p class="small">Розділів ще немає.</p>`;
  box.scrollTop = scroll;
  const inp = $("#chapNum");
  if (ch.length) {
    const max = ch[ch.length - 1].number;
    inp.min = max + 1; inp.value = max + 1;
    $("#chapLabel").firstChild.textContent = `Номер розділу (> ${max}) `;
  } else {
    inp.min = 0; inp.value = 1;
    $("#chapLabel").firstChild.textContent = "Початковий розділ ";
  }
}
$("#btnAddChap").onclick = () => {
  const ch = draftSorted(), err = $("#chapErr");
  const n = Number($("#chapNum").value);
  const max = ch.length ? ch[ch.length - 1].number : null;
  if ($("#chapNum").value === "" || !isFinite(n) || n < 0) { err.textContent = "Вкажіть коректний номер."; err.hidden = false; return; }
  if (max !== null && n <= max) { err.textContent = `Номер має бути більшим за ${max}.`; err.hidden = false; return; }
  err.hidden = true;
  draft.push({ id: crypto.randomUUID(), titleId: detailId, number: n, clean: 0, translate: 0, type: 0, beta: 0, edit: 0 });
  setDirty(true); renderDetail();
};
$("#chapList").addEventListener("click", e => {
  const cell = e.target.closest("button[data-chap]");
  if (cell) {                                   // cycle: not started -> in progress -> done -> not started
    const c = draft.find(x => x.id === cell.dataset.chap), k = cell.dataset.k;
    c[k] = (c[k] + 1) % 3;
    setDirty(true); return renderDetail();
  }
  const b = e.target.closest("[data-delchap]"); if (!b) return;
  const c = draft.find(x => x.id === b.dataset.delchap);
  if (!confirm(`Видалити розділ ${c.number}?`)) return;
  draft = draft.filter(x => x !== c); setDirty(true); renderDetail();
});
$("#dSave").onclick = () => {
  const t = db.Titles.find(x => x.id === detailId); if (!t) return;
  const saved = chaptersOf(t.id), before = failures, stg = stagesOf(t);
  for (const o of saved) if (!draft.some(c => c.id === o.id)) {
    dropTasks(o.id); del("Chapters", o.id); addLog(`«${t.name}»: видалено розділ ${o.number}`);
  }
  for (const c of draft) {
    const o = saved.find(x => x.id === c.id);
    if (o && !stg.some(([k]) => o[k] !== c[k])) continue;      // unchanged
    put("Chapters", { ...c });
    if (!o) addLog(`«${t.name}»: додано розділ ${c.number}`);
    for (const [k, label] of stg) {
      const prev = o ? o[k] : 0;
      if (prev === c[k]) continue;
      syncTask(t, c, k, c[k]);
      addLog(`«${t.name}»: розділ ${c.number}, ${label} → ${ICON_TITLE[c[k]]}`);
    }
  }
  setDirty(false);
  queue.then(() => { if (failures === before) toast("Збережено у таблицю ✓", true); });
};
$("#dClose").onclick = closeDetail;
$("#dlgDetail").addEventListener("cancel", e => { if (dirty && !confirm("Є незбережені зміни. Закрити без збереження?")) e.preventDefault(); else dirty = false; });
$("#dEdit").onclick = () => { if (closeDetail()) openForm(db.Titles.find(x => x.id === detailId)); };

// ---- Log & tasks ---------------------------------------------------------------
document.querySelectorAll("dialog .close").forEach(b => b.onclick = () => b.closest("dialog").close());
$("#btnLog").onclick = () => {
  $("#logList").innerHTML = [...db.Log].sort((a, b) => String(b.t).localeCompare(String(a.t))).slice(0, 100)
    .map(l => `<li><span class="small">${new Date(l.t).toLocaleString("uk-UA")}</span> ${esc(l.text)}</li>`).join("") || "<li>Порожньо</li>";
  $("#dlgLog").showModal();
};
function renderTasks() {
  // open tasks first, then completed ones; inside each group oldest task first
  $("#taskList").innerHTML = [...db.Tasks].sort((a, b) => (a.done - b.done) || String(a.t).localeCompare(String(b.t)))
    .map(t => `<li class="${t.done ? "done" : ""}"><label><input type="checkbox" data-id="${esc(t.id)}" ${t.done ? "checked" : ""}> ${esc(t.text)}</label> <span class="small">${new Date(t.t).toLocaleDateString("uk-UA")}</span></li>`).join("") || "<li>Порожньо</li>";
}
$("#btnTasks").onclick = () => { renderTasks(); $("#dlgTasks").showModal(); };
$("#addTask").onclick = () => {
  const v = $("#taskText").value.trim(); if (!v) return;
  put("Tasks", { id: crypto.randomUUID(), text: v, done: false, t: new Date().toISOString() });
  $("#taskText").value = ""; renderTasks();
};
$("#taskList").addEventListener("change", e => {
  const t = db.Tasks.find(x => x.id === e.target.dataset.id); if (!t) return;
  put("Tasks", { ...t, done: e.target.checked }); renderTasks();
});

// ---- Auth & startup ---------------------------------------------------------------
function showApp(on) { $("#login").hidden = on; $("#app").hidden = !on; $("#nav").hidden = !on; }
function logout() { pw = ""; ss.del("pt_pw"); lastHash = ""; db = { Titles: [], Chapters: [], Tasks: [], Log: [] }; showApp(false); }
async function tryLogin() {
  const err = $("#loginErr"); err.hidden = true;
  if (!API_URL || API_URL.startsWith("PASTE")) { err.textContent = "Вкажіть API_URL у config.js"; err.hidden = false; return; }
  pw = $("#pw").value;
  try {
    const d = await api({ action: "read" });
    checkSchema(d);
    ss.set("pt_pw", pw); $("#pw").value = "";
    lastHash = JSON.stringify(d); db = normalize(d); showApp(true); render(); setSync("ok");
  } catch (e) {
    err.textContent = e.message === "auth" ? "Невірний пароль" : "Не вдалося підключитися до таблиці: " + describeError(e);
    err.hidden = false; pw = "";
  }
}
$("#btnLogin").onclick = tryLogin;
$("#pw").addEventListener("keydown", e => e.key === "Enter" && tryLogin());
$("#btnLogout").onclick = logout;
setInterval(() => { if (pw && !document.hidden) refresh(); }, POLL_MS);
document.addEventListener("visibilitychange", () => { if (pw && !document.hidden) refresh(); });
if (pw) { showApp(true); refresh(true); }

// ---- Light / dark theme (choice is remembered on this device) -------------------
const THEME_KEY = "pt_theme";
function themeIsDark() {
  return (document.documentElement.dataset.theme || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")) === "dark";
}
function updateThemeBtn() { $("#btnTheme").textContent = themeIsDark() ? "☀️ Світла" : "🌙 Темна"; }
$("#btnTheme").onclick = () => {
  const next = themeIsDark() ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem(THEME_KEY, next); } catch {}
  updateThemeBtn();
};
try { matchMedia("(prefers-color-scheme: dark)").addEventListener("change", updateThemeBtn); } catch {}
updateThemeBtn();
