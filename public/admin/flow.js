// «Схема»: the sales script as a map of cards and arrows. Uses $, esc, api, toast, time, navigate,
// STAGE_LABELS from app.js. The bot walks the saved map only when «Схема» is switched on for students.
const FLOW_TYPES = { question: "Вопрос", message: "Сообщение", reminder: "Напоминание", handoff: "Передача менеджеру", end: "Финал" };
const FLOW_KINDS = { answer: "По ответу ученика", auto: "После сообщения, не дожидаясь ответа", silence: "Если ученик молчит (7 часов)" };
const delayOf = (e) => (e.kind === "auto" && e.delaySec) || 0; // seconds
const delayText = (s) => [s >= 60 && `${Math.floor(s / 60)} мин`, s % 60 && `${s % 60} сек`].filter(Boolean).join(" ");
const F = { flow: null, mode: "text", files: [], sel: null, arrow: null, dirty: false, view: { x: 40, y: 40, k: 1 }, test: null, fitted: false };
const flowNode = (id) => F.flow.nodes.find((n) => n.id === id);
const newId = (p) => p + Math.random().toString(36).slice(2, 9);

// ---------- which script is shown, and which one works with students ----------
function setScriptMode(mode) {
  F.mode = mode === "flow" ? "flow" : "text";
  $("#mode-now").innerHTML = `С учениками сейчас работает: <b>${F.mode === "flow" ? "Схема" : "Текст"}</b>`;
  $("#mode-switch").textContent = F.mode === "flow" ? "Вернуть текст" : "Включить схему для учеников";
}
$("#mode-switch").addEventListener("click", async () => {
  const to = F.mode === "flow" ? "text" : "flow";
  if (to === "flow" && F.dirty) return toast("Сначала сохраните схему");
  if (!confirm(to === "flow" ? "Бот начнёт вести всех учеников по схеме. Включить?" : "Бот вернётся к текстовому скрипту. Переключить?")) return;
  try {
    const { settings } = await api("settings", { method: "PUT", body: { scriptMode: to } });
    setScriptMode(settings.scriptMode);
    toast(to === "flow" ? "Бот работает по схеме" : "Бот работает по тексту");
  } catch (err) {
    toast(err.message);
  }
});
$("#script-view").addEventListener("click", (e) => {
  const v = e.target.dataset?.view;
  if (v) navigate(v === "flow" ? "tuning/flow" : "tuning");
});
function showScriptView(view) {
  document.querySelectorAll("#script-view button").forEach((b) => {
    b.classList.toggle("active", b.dataset.view === view);
    b.setAttribute("aria-selected", b.dataset.view === view);
  });
  $("#flow-view").classList.toggle("hidden", view !== "flow");
  $("#text-view").classList.toggle("hidden", view === "flow");
  if (view !== "flow") return;
  if (F.flow) drawFlow();
  else loadFlow().catch((err) => toast(err.message));
}
async function loadFlow() {
  const r = await api("flow");
  F.flow = r.flow;
  F.files = r.files;
  setScriptMode(r.mode);
  flowVersions(r.versions);
  setDirty(false);
  drawFlow();
  renderSide();
  if (!F.fitted) fitFlow(0.62);
  F.fitted = true;
}
function flowVersions(versions) {
  $("#flow-versions").innerHTML =
    `<option value="">Прошлые версии (${versions.length})…</option>` +
    versions.map((v) => `<option value="${esc(v.name)}">до сохранения ${time(v.savedAt)}</option>`).join("");
}
function setDirty(on) {
  F.dirty = on;
  $("#flow-status").textContent = on ? "Есть несохранённые изменения" : "";
}
window.addEventListener("beforeunload", (e) => {
  if (F.dirty) e.preventDefault();
});

// ---------- drawing ----------
const world = $("#flow-world");
const canvas = $("#flow-canvas");
const lines = $("#flow-lines");

function drawFlow() {
  world.querySelectorAll(".flow-node").forEach((n) => n.remove());
  for (const n of F.flow.nodes) {
    const el = document.createElement("div");
    el.className = `flow-node ${n.type}${F.sel === n.id ? " sel" : ""}${F.test?.node === n.id ? " here" : ""}`;
    el.dataset.id = n.id;
    el.style.left = `${n.x}px`;
    el.style.top = `${n.y}px`;
    el.innerHTML =
      `<div class="t">${FLOW_TYPES[n.type]}${n.id === "start" ? " · начало" : ""}</div><div class="n">${esc(n.title)}</div>` +
      `<div class="x">${esc(n.kk) || "Нет текста"}</div>${n.files.length ? `<div class="f">🖼 ${esc(n.files.join(", "))}</div>` : ""}` +
      `<div class="flow-port" title="Потяните на другую карточку, чтобы провести стрелку"></div>`;
    world.append(el);
  }
  drawLines();
  applyView();
}
/** Where arrows leave and enter a card: spread along the edge, ordered so they cross less. */
function flowEnds() {
  const box = {};
  world.querySelectorAll(".flow-node").forEach((el) => {
    const n = flowNode(el.dataset.id);
    box[n.id] = { x: n.x, y: n.y, w: el.offsetWidth, h: el.offsetHeight };
  });
  const at = {};
  const spread = (side, other) => {
    for (const n of F.flow.nodes) {
      const es = F.flow.edges.filter((e) => e[side] === n.id && box[e[other]]).sort((a, b) => box[a[other]].x - box[b[other]].x);
      es.forEach((e, i) => ((at[e.id] ??= {})[side] = box[n.id].x + (box[n.id].w * (i + 1)) / (es.length + 1)));
    }
  };
  spread("from", "to");
  spread("to", "from");
  return { box, at };
}
function drawLines(ghost) {
  const { box, at } = flowEnds();
  let svg =
    '<defs><marker id="fa" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0 8 4 0 8z" style="fill:#7c8a83;stroke:none"/></marker></defs>';
  world.querySelectorAll(".flow-label").forEach((l) => l.remove());
  const placed = [];
  for (const e of F.flow.edges) {
    const a = box[e.from], b = box[e.to];
    if (!a || !b) continue;
    const x1 = at[e.id].from, y1 = a.y + a.h, x2 = at[e.id].to, y2 = b.y - 3;
    const bend = Math.max(40, Math.min(160, Math.abs(y2 - y1) / 2));
    const sel = F.arrow === e.id ? " sel" : "";
    svg += `<path class="${e.kind}${sel}" marker-end="url(#fa)" d="M${x1} ${y1}C${x1} ${y1 + bend} ${x2} ${y2 - bend} ${x2} ${y2}"/>`;
    const caption = [delayOf(e) ? `⏱ ${delayText(delayOf(e))}` : "", e.label].filter(Boolean).join(" · ");
    if (!caption) continue;
    const label = document.createElement("div");
    label.className = `flow-label ${e.kind}${sel}`;
    label.dataset.edge = e.id;
    label.textContent = caption;
    world.append(label);
    // The middle of the curve, moved along it while it would cover another label.
    const w = label.offsetWidth, h = label.offsetHeight;
    const point = (t) => {
      const m = 1 - t;
      return {
        x: m * m * m * x1 + 3 * m * m * t * x1 + 3 * m * t * t * x2 + t * t * t * x2,
        y: m * m * m * y1 + 3 * m * m * t * (y1 + bend) + 3 * m * t * t * (y2 - bend) + t * t * t * y2,
      };
    };
    const free = (p) => !placed.some((q) => Math.abs(p.x - q.x) < (w + q.w) / 2 + 4 && Math.abs(p.y - q.y) < (h + q.h) / 2 + 3);
    const p = [0.5, 0.62, 0.38, 0.74, 0.28, 0.84, 0.18].map(point).find(free) ?? point(0.5);
    placed.push({ ...p, w, h });
    label.style.left = `${p.x}px`;
    label.style.top = `${p.y}px`;
  }
  if (ghost) svg += `<path class="sel" d="M${ghost.x1} ${ghost.y1}L${ghost.x2} ${ghost.y2}"/>`;
  lines.innerHTML = svg;
}
function applyView() {
  const { x, y, k } = F.view;
  world.style.transform = `translate(${x}px, ${y}px) scale(${k})`;
  canvas.style.backgroundPosition = `${x}px ${y}px`;
  canvas.style.backgroundSize = `${22 * k}px ${22 * k}px`;
}
/** Show the whole map; on opening, no smaller than readable, starting from the first card. */
function fitFlow(minScale = 0) {
  const boxes = Object.values(flowEnds().box);
  if (!boxes.length || !canvas.clientWidth) return;
  const x0 = Math.min(...boxes.map((b) => b.x)), y0 = Math.min(...boxes.map((b) => b.y));
  const w = Math.max(...boxes.map((b) => b.x + b.w)) - x0, h = Math.max(...boxes.map((b) => b.y + b.h)) - y0;
  const whole = Math.min(1, (canvas.clientWidth - 60) / w, (canvas.clientHeight - 90) / h);
  const k = Math.max(whole, minScale);
  F.view = { k, x: (canvas.clientWidth - w * k) / 2 - x0 * k, y: 25 - y0 * k };
  const first = flowNode("start");
  if (k > whole && w * k > canvas.clientWidth) F.view.x = canvas.clientWidth / 2 - (first.x + 118) * k;
  applyView();
}
function zoomFlow(factor, cx = canvas.clientWidth / 2, cy = canvas.clientHeight / 2) {
  const k = Math.min(1.6, Math.max(0.2, F.view.k * factor));
  F.view = { k, x: cx - ((cx - F.view.x) * k) / F.view.k, y: cy - ((cy - F.view.y) * k) / F.view.k };
  applyView();
}
document.querySelector(".flow-zoom").addEventListener("click", (e) => {
  const z = e.target.dataset?.zoom;
  if (z === "fit") fitFlow();
  else if (z) zoomFlow(z === "in" ? 1.2 : 1 / 1.2);
});
canvas.addEventListener(
  "wheel",
  (e) => {
    e.preventDefault();
    if (e.ctrlKey || e.metaKey) {
      const r = canvas.getBoundingClientRect();
      zoomFlow(Math.exp(-e.deltaY * 0.01), e.clientX - r.left, e.clientY - r.top);
    } else {
      F.view.x -= e.deltaX;
      F.view.y -= e.deltaY;
      applyView();
    }
  },
  { passive: false },
);
/** Cards by level: how many arrows away from the start they are. */
$("#flow-tidy").addEventListener("click", () => {
  const level = { start: 0 };
  for (let i = 0; i < F.flow.nodes.length; i++) {
    for (const e of F.flow.edges) if (level[e.from] === i) level[e.to] ??= i + 1;
  }
  const rows = [];
  for (const n of F.flow.nodes) (rows[level[n.id] ?? Math.max(...Object.values(level)) + 1] ??= []).push(n);
  const { box } = flowEnds();
  let y = 0;
  for (const row of rows.filter(Boolean)) {
    row.sort((a, b) => a.x - b.x).forEach((n, i) => Object.assign(n, { x: Math.round((i - (row.length - 1) / 2) * 280), y }));
    y += Math.max(...row.map((n) => box[n.id].h)) + 120;
  }
  setDirty(true);
  drawFlow();
  fitFlow();
});

// ---------- mouse: move cards, draw arrows, move the map ----------
const toWorld = (e) => {
  const r = canvas.getBoundingClientRect();
  return { x: (e.clientX - r.left - F.view.x) / F.view.k, y: (e.clientY - r.top - F.view.y) / F.view.k };
};
canvas.addEventListener("pointerdown", (e) => {
  if (e.button || e.target.closest(".flow-zoom, .flow-legend")) return;
  const label = e.target.closest(".flow-label");
  if (label) return selectArrow(label.dataset.edge);
  const el = e.target.closest(".flow-node");
  const n = el && flowNode(el.dataset.id);
  const port = Boolean(e.target.closest(".flow-port"));
  const from = { x: e.clientX, y: e.clientY, nx: n?.x, ny: n?.y, vx: F.view.x, vy: F.view.y };
  let moved = false;
  canvas.setPointerCapture(e.pointerId);
  if (!n) canvas.classList.add("panning");
  const move = (ev) => {
    const dx = ev.clientX - from.x, dy = ev.clientY - from.y;
    if (!moved && Math.hypot(dx, dy) < 4) return;
    moved = true;
    if (port) {
      const p = toWorld(ev);
      drawLines({ x1: n.x + el.offsetWidth / 2, y1: n.y + el.offsetHeight, x2: p.x, y2: p.y });
    } else if (n) {
      n.x = Math.round(from.nx + dx / F.view.k);
      n.y = Math.round(from.ny + dy / F.view.k);
      el.style.left = `${n.x}px`;
      el.style.top = `${n.y}px`;
      drawLines();
    } else {
      F.view.x = from.vx + dx;
      F.view.y = from.vy + dy;
      applyView();
    }
  };
  const up = (ev) => {
    canvas.removeEventListener("pointermove", move);
    canvas.classList.remove("panning");
    if (ev.type === "pointercancel") return drawFlow();
    if (port && moved) {
      const to = document.elementFromPoint(ev.clientX, ev.clientY)?.closest(".flow-node")?.dataset.id;
      if (to && to !== n.id) return addArrow(n.id, to);
      return drawLines();
    }
    if (n && moved) return setDirty(true);
    if (n) selectCard(n.id);
    else if (!moved) selectCard(null);
  };
  canvas.addEventListener("pointermove", move);
  canvas.addEventListener("pointerup", up, { once: true });
  canvas.addEventListener("pointercancel", up, { once: true });
});

// ---------- editing ----------
function selectCard(id) {
  F.sel = id;
  F.arrow = null;
  if (F.test && id) F.test.open = false; // a card was opened to edit: the dialog waits
  drawFlow();
  renderSide();
}
function selectArrow(id) {
  selectCard(F.flow.edges.find((e) => e.id === id)?.from ?? null);
  F.arrow = id;
  drawFlow();
  renderSide();
  $("#flow-side .flow-arrow.sel")?.scrollIntoView({ block: "center" });
}
function addArrow(from, to) {
  const e = { id: newId("e"), from, to, kind: "answer", label: "", when: "" };
  F.flow.edges.push(e);
  setDirty(true);
  selectArrow(e.id);
}
$("#flow-add").addEventListener("click", () => {
  if (!F.flow) return;
  const n = {
    id: newId("n"), type: "message", title: "Новая карточка", kk: "", ru: "", hint: "", stage: "", files: [],
    x: Math.round((canvas.clientWidth / 2 - F.view.x) / F.view.k - 118),
    y: Math.round((canvas.clientHeight / 2 - F.view.y) / F.view.k - 40),
  };
  F.flow.nodes.push(n);
  setDirty(true);
  selectCard(n.id);
});
const options = (map, value) => Object.entries(map).map(([k, v]) => `<option value="${esc(k)}" ${k === value ? "selected" : ""}>${esc(v)}</option>`).join("");

function renderSide() {
  const side = $("#flow-side");
  if (F.test?.open) return renderFlowTest();
  const n = F.sel && flowNode(F.sel);
  if (!n) {
    side.innerHTML = `
      <h3>Общие правила</h3>
      <p class="muted small">Нажмите на карточку, чтобы изменить её. Тексты карточек уходят ученику слово в слово. ИИ выбирает стрелку по ответу и отвечает на вопросы вне сценария.</p>
      <label>Что бот знает <textarea class="big" data-g="info">${esc(F.flow.info)}</textarea><span class="muted small">Отсюда ИИ берёт факты для ответов на вопросы.</span></label>
      <label>Язык <select data-g="language">${options({ kk: "Только казахский", auto: "На языке ученика (казахский или русский)" }, F.flow.language)}</select></label>
      <label>Длина ответа ИИ, символов <input data-g="maxChars" type="number" min="50" max="2000" value="${F.flow.maxChars}" /><span class="muted small">Не касается текстов карточек.</span></label>`;
    return;
  }
  const others = Object.fromEntries(F.flow.nodes.filter((o) => o.id !== n.id).map((o) => [o.id, o.title]));
  const out = F.flow.edges.filter((e) => e.from === n.id);
  const missing = n.files.filter((f) => !F.files.includes(f));
  side.innerHTML = `
    <div class="row between"><h3>${esc(n.title)}</h3><button type="button" class="btn ghost" data-act="close">Закрыть</button></div>
    <label>Название <input data-n="title" value="${esc(n.title)}" maxlength="80" /></label>
    <label>Тип <select data-n="type">${options(FLOW_TYPES, n.type)}</select></label>
    <label>Текст, қазақша <textarea class="big" data-n="kk">${esc(n.kk)}</textarea><span class="muted small">{name} — имя, {score} — балл, {ref} — личный код в ссылке на тест.</span></label>
    <label>Текст, по-русски <textarea data-n="ru" placeholder="Необязательно">${esc(n.ru)}</textarea><span class="muted small">${F.flow.language === "kk" ? "Сейчас не используется: в общих правилах выбран только казахский." : "Если пусто, уйдёт казахский текст."}</span></label>
    <label>Подсказка для ИИ <textarea data-n="hint" placeholder="Ученик её не видит">${esc(n.hint)}</textarea></label>
    <label>Этап заявки <select data-n="stage">${options({ "": "Не менять", ...STAGE_LABELS }, n.stage)}</select></label>
    <label>Картинка или файл <select data-n="file">${options({ "": "Нет", ...Object.fromEntries([...F.files, ...missing].map((f) => [f, f])) }, n.files[0] ?? "")}</select></label>
    <h3>Куда дальше</h3>
    ${out.length ? "" : `<p class="muted small">${n.type === "end" ? "Стрелок нет: сценарий закончен. Если ученик напишет ещё, ИИ ответит, а если он исправит класс или предметы, бот вернётся к выбору из первой карточки." : "Стрелок нет. Потяните точку под карточкой на другую карточку или добавьте стрелку здесь."}</p>`}
    ${out
      .map(
        (e) => `<div class="flow-arrow${F.arrow === e.id ? " sel" : ""}" data-edge="${e.id}">
        <label>К карточке <select data-e="to">${options(others, e.to)}</select></label>
        <label>Когда <select data-e="kind">${options(FLOW_KINDS, e.kind)}</select></label>
        ${e.kind === "answer" ? `<label>Условие для ИИ <textarea data-e="when" placeholder="Напр.: ученик учится в 10 или 11 классе и выбрал био-хим">${esc(e.when)}</textarea></label>` : ""}
        ${
          e.kind === "auto"
            ? `<div class="flow-pause"><b>Пауза перед отправкой</b>
          <div class="row"><label><input data-e="min" type="number" min="0" max="180" inputmode="numeric" value="${Math.floor(delayOf(e) / 60)}" /> мин</label>
          <label><input data-e="sec" type="number" min="0" max="59" inputmode="numeric" value="${delayOf(e) % 60}" /> сек</label></div>
          <p class="muted small">0 мин 0 сек — сразу. Если ученик напишет во время паузы, бот сначала ответит ему, а карточка придёт после.</p></div>`
            : ""
        }
        <label>Подпись на схеме <input data-e="label" value="${esc(e.label)}" maxlength="60" /></label>
        <div><button type="button" class="btn ghost danger" data-act="del-edge">Удалить стрелку</button></div></div>`,
      )
      .join("")}
    <div class="row between"><button type="button" class="btn" data-act="add-edge" ${Object.keys(others).length ? "" : "disabled"}>+ Стрелка</button>
    ${n.id === "start" ? "" : '<button type="button" class="btn danger" data-act="del-node">Удалить карточку</button>'}</div>`;
}
const pauseInputs = (el) => ["min", "sec"].map((f) => el.closest(".flow-pause").querySelector(`[data-e="${f}"]`));
$("#flow-side").addEventListener("input", (e) => {
  const { g, n, e: field } = e.target.dataset;
  const v = e.target.value;
  if (g) F.flow[g] = g === "maxChars" ? Math.round(Number(v)) || 0 : v;
  else if (n) {
    const card = flowNode(F.sel);
    if (n === "file") card.files = v ? [v, ...card.files.slice(1)] : [];
    else card[n] = v;
  } else if (field) {
    const edge = F.flow.edges.find((x) => x.id === e.target.closest(".flow-arrow").dataset.edge);
    if (field === "min" || field === "sec") {
      const [min, sec] = pauseInputs(e.target).map((i) => Math.max(0, Math.round(Number(i.value)) || 0));
      edge.delaySec = min * 60 + sec;
    }
    else edge[field] = v;
  } else return;
  setDirty(true);
  if (n || field) drawFlow();
});
$("#flow-side").addEventListener("change", (e) => {
  const field = e.target.dataset.e;
  // These change what the panel itself shows.
  if (field === "kind" || e.target.dataset.n === "type") renderSide();
  else if (field === "min" || field === "sec") {
    // Tidy up in place (90 сек → 1 мин 30 сек, empty → 0): a redraw would throw the cursor out of the other field.
    const edge = F.flow.edges.find((x) => x.id === e.target.closest(".flow-arrow").dataset.edge);
    const [min, sec] = pauseInputs(e.target);
    min.value = Math.floor(delayOf(edge) / 60);
    sec.value = delayOf(edge) % 60;
  }
});
$("#flow-side").addEventListener("click", (e) => {
  const act = e.target.closest("[data-act]")?.dataset.act;
  if (!act) return;
  if (act === "close") return selectCard(null);
  if (act === "add-edge") return addArrow(F.sel, F.flow.nodes.find((n) => n.id !== F.sel).id);
  if (act === "del-edge") {
    const id = e.target.closest(".flow-arrow").dataset.edge;
    F.flow.edges = F.flow.edges.filter((x) => x.id !== id);
    F.arrow = null;
  } else if (act === "del-node") {
    if (!confirm(`Удалить карточку «${flowNode(F.sel).title}» и её стрелки?`)) return;
    F.flow.nodes = F.flow.nodes.filter((n) => n.id !== F.sel);
    F.flow.edges = F.flow.edges.filter((x) => x.from !== F.sel && x.to !== F.sel);
    F.sel = null;
  } else return flowTestAction(act);
  setDirty(true);
  drawFlow();
  renderSide();
});
$("#flow-save").addEventListener("click", async () => {
  if (!F.flow) return;
  try {
    const { versions } = await api("flow", { method: "PUT", body: { flow: F.flow } });
    flowVersions(versions);
    setDirty(false);
    $("#flow-status").textContent = `Сохранено в ${new Date().toLocaleTimeString("ru-RU")}`;
    toast(F.mode === "flow" ? "Схема сохранена: бот использует её со следующего сообщения" : "Схема сохранена. Ученики пока работают с текстом");
  } catch (err) {
    toast(err.message);
  }
});
$("#flow-versions").addEventListener("change", async (e) => {
  const name = e.target.value;
  e.target.value = "";
  if (!name || (F.dirty && !confirm("Несохранённые изменения пропадут. Загрузить версию?"))) return;
  try {
    F.flow = (await api(`flow/versions/${encodeURIComponent(name)}`)).flow;
    F.sel = F.arrow = F.test = null;
    setDirty(true);
    $("#flow-status").textContent = "Загружена прошлая версия — сохраните схему, чтобы вернуть её боту";
    drawFlow();
    renderSide();
    fitFlow();
  } catch (err) {
    toast(err.message);
  }
});

// ---------- test dialog: walks the map as it is on the screen ----------
const freshTest = () => ({ open: true, node: null, lead: {}, history: [], log: [], busy: false });
$("#flow-test").addEventListener("click", () => {
  if (!F.flow) return;
  F.test ??= freshTest();
  F.test.open = true;
  F.sel = F.arrow = null;
  drawFlow();
  renderSide();
  $("#flow-say")?.focus();
});
function renderFlowTest() {
  const t = F.test;
  $("#flow-side").innerHTML = `
    <div class="row between"><h3>Проверка диалога</h3><button type="button" class="btn ghost" data-act="test-close">Закрыть</button></div>
    <p class="muted small">Пишите как ученик. Никому ничего не отправляется. Карточка, где стоит диалог, обведена на схеме.</p>
    <div class="bubbles">${
      t.log
        .map((m) => (m.where ? `<div class="where">${esc(m.where)}</div>` : `<div class="bubble ${m.role === "user" ? "in" : "out"}">${esc(m.text)}</div>`))
        .join("") || '<p class="muted small">Начните с приветствия.</p>'
    }${t.busy ? '<div class="where">Бот отвечает…</div>' : ""}</div>
    <form id="flow-say-form" class="row"><input id="flow-say" placeholder="Сәлеметсіз бе…" autocomplete="off" /><button class="btn primary" ${t.busy ? "disabled" : ""}>Отправить</button></form>
    <div class="row"><button type="button" class="btn" data-act="test-result" ${t.busy || !t.node ? "disabled" : ""}>📊 Пришёл результат</button><button type="button" class="btn" data-act="test-silence" ${t.busy || !t.node ? "disabled" : ""}>Молчит 7 часов</button><button type="button" class="btn ghost" data-act="test-reset">Сначала</button></div>`;
  const log = $("#flow-side .bubbles");
  log.scrollTop = log.scrollHeight;
}
$("#flow-side").addEventListener("submit", (e) => {
  e.preventDefault();
  const text = $("#flow-say").value.trim();
  if (text) flowSay(text);
});
function flowTestAction(act) {
  if (act === "test-close") F.test.open = false;
  else if (act === "test-reset") F.test = freshTest();
  else if (act === "test-result") return flowSay("📊 Тест нәтижесі (тесттен автоматты түрде келді): 87/140");
  else if (act === "test-silence") return flowSay(null);
  drawFlow();
  renderSide();
}
/** Send a student's message, or null for "silent for hours". */
async function flowSay(text) {
  const t = F.test;
  if (t.busy) return;
  if (text) {
    t.history.push({ role: "user", text });
    t.log.push({ role: "user", text });
  }
  t.busy = true;
  renderSide();
  try {
    const ask = (extra) => api("flow/test", { method: "POST", body: { flow: F.flow, node: t.node, lead: t.lead, history: t.history, ...extra } });
    let { outcome: o } = await ask({ silence: !text });
    if (!o) t.log.push({ where: "Напоминания нет: у этой карточки нет стрелки «если молчит»" });
    while (o) {
      const { tags = [], removeTags = [], ...facts } = o.lead;
      for (const [k, v] of Object.entries(facts)) if (v) t.lead[k] = v;
      t.lead.tags = [...new Set([...(t.lead.tags ?? []), ...tags])].filter((x) => !removeTags.includes(x));
      for (const f of o.files) t.log.push({ role: "assistant", text: `🖼 ${f}` });
      for (const m of o.messages) {
        t.history.push({ role: "assistant", text: m });
        t.log.push({ role: "assistant", text: m });
      }
      t.node = o.node;
      const path = o.entered.map((id) => flowNode(id)?.title).filter(Boolean);
      t.log.push({ where: path.length ? `→ ${path.join(" → ")}` : `Остался на «${flowNode(o.node)?.title}»` });
      if (o.question) t.log.push({ where: `Вопрос менеджеру: ${o.question}` });
      if (o.human) t.log.push({ where: `Менеджер получит уведомление: ${o.human}` });
      if (!o.waitSec) break;
      t.log.push({ where: `⏱ Пауза ${delayText(o.waitSec)} (здесь не ждём)` });
      o = (await ask({ next: true })).outcome;
    }
  } catch (err) {
    if (text) t.history.pop();
    t.log.push({ where: `Ошибка: ${err.message}` });
  }
  t.busy = false;
  if (F.test !== t) return; // started over meanwhile
  drawFlow();
  renderSide();
  if (t.open) $("#flow-say")?.focus();
}
