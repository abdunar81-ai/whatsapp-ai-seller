// GLUCOSE Bot admin panel — plain JS, no build step.
const $ = (sel) => document.querySelector(sel);
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const STAGE_LABELS = {
  new: "Новая",
  qualifying: "Выявление потребностей",
  test_sent: "Отправлен тест",
  presented: "Презентация",
  handed_over: "Передан менеджеру",
  price_sent: "Озвучена цена",
  ready_to_pay: "Готов оплатить",
  parent_call: "Звонок родителям",
  paid: "Оплачено",
  not_interested: "Не интересно",
};
const MODEL_LABELS = {
  "claude-haiku-5-5": "Claude Haiku 5.5 — $0.10 / $0.50 за 1M токенов",
  "claude-sonnet-5-5": "Claude Sonnet 5.5 — $2 / $10 за 1M токенов",
  "claude-opus-5-5": "Claude Opus 5.5 — $4 / $20 за 1M токенов",
};
const HOT = new Set(["handed_over", "ready_to_pay", "parent_call", "paid"]);

async function api(path, opts = {}) {
  const res = await fetch(`/admin/api/${path}`, {
    method: opts.method ?? "GET",
    headers: opts.body ? { "Content-Type": "application/json" } : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (res.status === 401 && path !== "login") {
    showLogin();
    throw new Error("Требуется вход");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Ошибка запроса (${res.status})`);
  return data;
}

function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.add("hidden"), 2800);
}

// ---------- phone mask: +7 (7XX) XXX-XX-XX ----------
/** Format digits as a Kazakhstan number, as far as they go. 8XXXXXXXXXX is treated as 7XXXXXXXXXX. */
function formatPhone(value) {
  let d = String(value ?? "").replace(/\D/g, "");
  if (!d) return "";
  if (d[0] === "8") d = "7" + d.slice(1);
  if (d[0] !== "7") d = "7" + d;
  d = d.slice(0, 11);
  const p = [d.slice(1, 4), d.slice(4, 7), d.slice(7, 9), d.slice(9, 11)];
  let out = "+7";
  if (p[0]) out += ` (${p[0]}${p[0].length === 3 ? ")" : ""}`;
  if (p[1]) out += ` ${p[1]}`;
  if (p[2]) out += `-${p[2]}`;
  if (p[3]) out += `-${p[3]}`;
  return out;
}
const phoneDigits = (value) => {
  const d = String(value ?? "").replace(/\D/g, "");
  return d[0] === "8" ? "7" + d.slice(1) : d;
};
const isFullPhone = (value) => /^7\d{10}$/.test(phoneDigits(value));

function maskPhoneInput(input) {
  input.addEventListener("input", (e) => {
    // Let backspace remove a digit even when it lands on a formatting character.
    const deleting = e.inputType?.startsWith("delete");
    let digits = phoneDigits(input.value);
    if (deleting && formatPhone(digits) === input.value + ")") digits = digits.slice(0, -1);
    // Typed "8 701…" after the "+7 (" prefix: Kazakh codes never start with 8, so drop it.
    if (!deleting && digits[1] === "8") digits = "7" + digits.slice(2);
    input.value = formatPhone(digits);
  });
  input.addEventListener("focus", () => {
    if (!input.value) input.value = "+7 (";
    // Put the cursor after the prefix (a click would otherwise place it inside "+7 (").
    setTimeout(() => input.setSelectionRange(input.value.length, input.value.length));
  });
  input.addEventListener("blur", () => {
    if (phoneDigits(input.value).length <= 1) input.value = "";
  });
}
document.querySelectorAll("input[data-phone]").forEach(maskPhoneInput);

// WhatsApp shows most customers as "<id>@lid"; the server knows the number behind the id.
let lidPhones = {};
const loadPhones = async () => {
  lidPhones = await api("phones").catch(() => lidPhones);
};
const phone = (chatId) => {
  const [id, domain] = String(chatId).split("@");
  const d = lidPhones[chatId] ?? id;
  if (domain === "lid" && d === id) return `WhatsApp ID ${id}`; // the number isn't known yet
  return /^7\d{10}$/.test(d) ? formatPhone(d) : "+" + d;
};
const time = (iso) => (iso ? new Date(iso).toLocaleString("ru-RU", { dateStyle: "short", timeStyle: "short" }) : "");
const money = (n) => "$" + (n ?? 0).toFixed(2);
const num = (n) => (n ?? 0).toLocaleString("ru-RU");
const bytes = (n) => (n / 1024 ** 3).toFixed(1) + " ГБ";
const duration = (s) => {
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return d ? `${d} д ${h} ч` : h ? `${h} ч ${m} мин` : `${m} мин`;
};

// ---------- auth ----------
function showLogin() {
  $("#app").classList.add("hidden");
  $("#login").classList.remove("hidden");
  $("#password").focus();
}
function showApp() {
  $("#login").classList.add("hidden");
  $("#app").classList.remove("hidden");
}

$("#login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("#login-error").textContent = "";
  try {
    await api("login", { method: "POST", body: { password: $("#password").value } });
    $("#password").value = "";
    start();
  } catch (err) {
    $("#login-error").textContent = err.message;
  }
});
$("#logout").addEventListener("click", async () => {
  await api("logout", { method: "POST" }).catch(() => {});
  showLogin();
});

// ---------- routing ----------
// URLs: /admin/overview, /admin/chats, /admin/chats/<chat id>, /admin/leads?stage=<stage>,
//       /admin/handed, /admin/handed/<chat id>, /admin/export, /admin/tuning, /admin/tuning/flow, /admin/whatsapp, /admin/server
const TABS = ["overview", "chats", "handed", "export", "calendar", "leads", "questions", "tuning", "whatsapp", "server"];
const TAB_TITLES = { overview: "Обзор", chats: "Чаты", handed: "Переданы менеджеру", export: "Выгрузка", calendar: "Календарь", leads: "Заявки", questions: "Вопросы", tuning: "Настройка бота", whatsapp: "WhatsApp", server: "Сервер" };
const BASE = "/admin";
let currentTab = "overview";
const loaders = {};

const chatPath = (id) => encodeURIComponent(id).replace(/%40/g, "@");

function parseRoute() {
  const parts = location.pathname.slice(BASE.length).split("/").filter(Boolean);
  const tab = TABS.includes(parts[0]) ? parts[0] : "overview";
  return {
    tab,
    chatId: tab === "chats" && parts[1] ? decodeURIComponent(parts[1]) : null,
    handedId: tab === "handed" && parts[1] ? decodeURIComponent(parts[1]) : null,
    questionId: tab === "questions" && parts[1] ? Number(parts[1]) : null,
    calDay: tab === "calendar" && /^\d{4}-\d{2}-\d{2}$/.test(parts[1] ?? "") ? parts[1] : null,
    stage: new URLSearchParams(location.search).get("stage") ?? "",
    view: tab === "tuning" && parts[1] === "flow" ? "flow" : "text",
  };
}

/** Change the URL (adds a browser history entry) and show the matching page. */
function navigate(path, { replace = false } = {}) {
  const url = `${BASE}/${path}`;
  if (url !== location.pathname + location.search) history[replace ? "replaceState" : "pushState"](null, "", url);
  applyRoute();
}

function applyRoute() {
  const r = parseRoute();
  const tabChanged = r.tab !== currentTab;
  currentTab = r.tab;
  document.querySelectorAll("#tabs button").forEach((b) => b.classList.toggle("active", b.dataset.tab === r.tab));
  document.querySelectorAll("[data-panel]").forEach((p) => p.classList.toggle("hidden", p.dataset.panel !== r.tab));
  document.title = `${TAB_TITLES[r.tab]} — GLUCOSE Bot`;

  if (r.tab === "chats") {
    if (r.chatId !== openChatId) {
      openChatId = r.chatId;
      if (!r.chatId) $("#chat-view").innerHTML = '<p class="muted">Выберите диалог.</p>';
    }
    loaders.chats();
  } else if (r.tab === "questions") {
    loaders.questions(r.questionId);
  } else if (r.tab === "calendar") {
    loaders.calendar(r.calDay);
  } else if (r.tab === "leads") {
    $("#lead-filter").value = r.stage;
    loaders.leads();
  } else if (r.tab === "handed") {
    handedId = r.handedId;
    loaders.handed();
  } else if (r.tab === "tuning") {
    if (tabChanged || !loaded.has(r.tab)) loaders.tuning();
    showScriptView(r.view); // flow.js
  } else if (tabChanged || !loaded.has(r.tab)) {
    loaders[r.tab]?.();
  }
  loaded.add(r.tab);
}
const loaded = new Set();

window.addEventListener("popstate", applyRoute);
$("#tabs").addEventListener("click", (e) => {
  const tab = e.target.dataset?.tab;
  if (!tab) return;
  if (tab === "chats" && openChatId && currentTab !== "chats") return navigate(`chats/${chatPath(openChatId)}`);
  if (tab === "handed" && handedId && currentTab !== "handed") return navigate(`handed/${chatPath(handedId)}`);
  navigate(tab === "leads" && $("#lead-filter").value ? `leads?stage=${$("#lead-filter").value}` : tab);
});

// ---------- header: WhatsApp pill + bot switch ----------
async function refreshHeader() {
  api("questions?status=open").then((r) => setQuestionBadge(r.open)).catch(() => {});
  try {
    const s = await api("whatsapp");
    const pill = $("#wa-pill");
    const map = { CONNECTED: ["WhatsApp подключён", "ok"], SCAN_QR_CODE: ["WhatsApp: отсканируйте QR", "warn"], STARTING: ["WhatsApp запускается…", "warn"] };
    const [text, cls] = map[s.status] ?? [s.status === "STOPPED" ? "WhatsApp не подключён" : "WhatsApp: ошибка", "bad"];
    pill.textContent = text;
    pill.className = `pill ${cls}`;
  } catch {}
}
$("#bot-enabled").addEventListener("change", async (e) => {
  try {
    await api("settings", { method: "PUT", body: { botEnabled: e.target.checked } });
    toast(e.target.checked ? "Бот отвечает клиентам" : "Бот на паузе: автоответы отключены");
  } catch (err) {
    toast(err.message);
    e.target.checked = !e.target.checked;
  }
});

// ---------- export: the numbers as a sheet, and as files ----------
const EX = { meta: null, fields: new Set(), timer: 0, seq: 0 };
const EX_FIELDS_KEY = "ex.fields";
const EX_FORMAT_NOTES = {
  csv: "Открывается в Excel и Google Таблицах",
  xlsx: "Excel: номера остаются текстом, шапка закреплена, включён фильтр",
  json: "Для программ и интеграций",
  vcf: "Контакты для телефона: имя и номер, остальные поля — в заметке",
  txt: "Только номера, по одному в строке",
};

function exFilterParams() {
  const q = new URLSearchParams();
  const v = (id) => $(id).value.trim();
  if (v("#ex-stage")) q.set("stage", v("#ex-stage"));
  if (v("#ex-tag")) q.set("tag", v("#ex-tag"));
  if (v("#ex-from") || v("#ex-to")) q.set("dateField", $("#ex-datefield").value);
  if (v("#ex-from")) q.set("from", v("#ex-from"));
  if (v("#ex-to")) q.set("to", v("#ex-to"));
  if (v("#ex-q")) q.set("q", v("#ex-q"));
  for (const [id, key] of [["#ex-onlyphones", "onlyPhones"], ["#ex-withparent", "withParent"], ["#ex-withtest", "withTest"]]) {
    if ($(id).checked) q.set(key, "1");
  }
  q.set("fields", [...EX.meta.fields.map((f) => f.key).filter((k) => EX.fields.has(k))].join(","));
  return q;
}

function exRenderFields() {
  const groups = [...new Set(EX.meta.fields.map((f) => f.group))];
  $("#ex-fields").innerHTML = groups
    .map(
      (g) => `<div class="ex-group"><div class="muted small">${esc(g)}</div><div class="checks">${EX.meta.fields
        .filter((f) => f.group === g)
        .map((f) => `<label><input type="checkbox" data-field="${f.key}" ${EX.fields.has(f.key) ? "checked" : ""} /> ${esc(f.label)}</label>`)
        .join("")}</div></div>`,
    )
    .join("");
}

function exSaveFields() {
  try {
    localStorage.setItem(EX_FIELDS_KEY, JSON.stringify([...EX.fields]));
  } catch {}
}

function exRefreshLinks(params) {
  $("#ex-downloads").innerHTML =
    EX.meta.formats
      .map((f) => {
        const q = new URLSearchParams(params);
        q.set("format", f.key);
        return `<a class="btn ${f.key === "xlsx" ? "primary" : ""}" href="/admin/api/export/download?${q}" title="${esc(EX_FORMAT_NOTES[f.key] ?? "")}" download>${esc(f.label)}</a>`;
      })
      .join("") + `<button class="btn ghost" id="ex-copy" type="button" title="Скопировать номера в буфер обмена">Скопировать номера</button>`;
  $("#ex-copy").addEventListener("click", async () => {
    try {
      const q = new URLSearchParams(params);
      q.set("format", "txt");
      const text = await (await fetch(`/admin/api/export/download?${q}`)).text();
      await navigator.clipboard.writeText(text.trim());
      toast(`Скопировано номеров: ${text.trim() ? text.trim().split("\n").length : 0}`);
    } catch {
      toast("Не удалось скопировать");
    }
  });
}

async function exPreview() {
  const mine = ++EX.seq;
  const params = exFilterParams();
  exRefreshLinks(params);
  try {
    const d = await api(`export/preview?${params}`);
    if (mine !== EX.seq) return; // a newer change is already on its way
    $("#ex-count").textContent = `— найдено: ${d.total}`;
    $("#ex-table").innerHTML = d.rows.length
      ? `<thead><tr>${d.columns.map((c) => `<th>${esc(c.label)}</th>`).join("")}</tr></thead><tbody>${d.rows
          .map((r) => `<tr>${d.columns.map((c) => `<td>${esc(r[c.key])}</td>`).join("")}</tr>`)
          .join("")}</tbody>`
      : `<tbody><tr><td class="muted">Никого не нашли. Смягчите фильтры.</td></tr></tbody>`;
    $("#ex-note").textContent =
      (d.total > d.shown ? `Показаны первые ${d.shown} из ${d.total}; в файл попадут все. ` : "") +
      (d.withPhone < d.total ? `Без номера (чат скрыт WhatsApp): ${d.total - d.withPhone} — их можно убрать галочкой «Только с номером». ` : "") +
      "Файл .txt и «Скопировать номера» дают только номера.";
  } catch (err) {
    if (mine === EX.seq) toast(err.message);
  }
}
const exSoon = () => {
  clearTimeout(EX.timer);
  EX.timer = setTimeout(exPreview, 250);
};

loaders.export = async () => {
  if (!EX.meta) {
    EX.meta = await api("export/meta");
    let saved = null;
    try {
      saved = JSON.parse(localStorage.getItem(EX_FIELDS_KEY) ?? "null");
    } catch {}
    const known = new Set(EX.meta.fields.map((f) => f.key));
    EX.fields = new Set((Array.isArray(saved) ? saved : EX.meta.defaults).filter((k) => known.has(k)));
    if (!EX.fields.size) EX.fields = new Set(EX.meta.defaults);
    $("#ex-stage").innerHTML = `<option value="">Все этапы</option>` + EX.meta.stages.map((s) => `<option value="${s.key}">${esc(s.label)}</option>`).join("");
    $("#ex-tag").innerHTML = `<option value="">Все метки</option>` + EX.meta.tags.map((t) => `<option value="${esc(t.tag)}">${esc(t.tag)} (${t.n})</option>`).join("");
    const names = { numbers: "Только номера", basic: "Основные", all: "Все поля" };
    $("#ex-presets").innerHTML = Object.keys(EX.meta.presets).map((k) => `<button class="btn ghost" type="button" data-preset="${k}">${names[k] ?? k}</button>`).join("");
    exRenderFields();
    $("#ex-presets").addEventListener("click", (e) => {
      const k = e.target.dataset?.preset;
      if (!k) return;
      EX.fields = new Set(EX.meta.presets[k]);
      exSaveFields();
      exRenderFields();
      exSoon();
    });
    $("#ex-fields").addEventListener("change", (e) => {
      const key = e.target.dataset?.field;
      if (!key) return;
      e.target.checked ? EX.fields.add(key) : EX.fields.delete(key);
      if (!EX.fields.size) {
        EX.fields.add("phone"); // a sheet needs at least one column
        exRenderFields();
        toast("Нужно оставить хотя бы одно поле");
      }
      exSaveFields();
      exSoon();
    });
    for (const id of ["#ex-stage", "#ex-tag", "#ex-datefield", "#ex-from", "#ex-to", "#ex-onlyphones", "#ex-withparent", "#ex-withtest"]) {
      $(id).addEventListener("change", exSoon);
    }
    $("#ex-q").addEventListener("input", exSoon);
    $("#ex-reset").addEventListener("click", () => {
      for (const id of ["#ex-stage", "#ex-tag", "#ex-from", "#ex-to", "#ex-q"]) $(id).value = "";
      $("#ex-datefield").value = "first";
      $("#ex-onlyphones").checked = true;
      $("#ex-withparent").checked = false;
      $("#ex-withtest").checked = false;
      exSoon();
    });
  }
  exPreview();
};

// ---------- overview ----------
loaders.overview = async () => {
  const s = await api("stats");
  const t = s.totals;
  const conv = t.leads ? Math.round((t.readyToPay / t.leads) * 100) : 0;
  $("#kpis").innerHTML = [
    ["Сообщений сегодня", num(t.messagesToday), `новых чатов сегодня: ${num(t.newChatsToday)}`],
    ["Диалоги", num(t.chats), `ведёт менеджер: ${num(t.paused)}`],
    ["Заявки", num(t.leads), "с сохранёнными данными"],
    ["Переданы менеджеру / готовы оплатить", num(t.readyToPay), `${conv}% от заявок`],
    ["Расход Claude сегодня", money(s.cost.today.usd), `${money(s.cost.month.usd)} за 30 дней`],
  ]
    .map(([l, v, sub]) => `<div class="card kpi"><div class="label">${l}</div><div class="value">${v}</div><div class="sub">${sub}</div></div>`)
    .join("");

  const max = Math.max(1, ...s.daily.map((d) => Math.max(d.incoming, d.new_chats)));
  $("#chart").innerHTML = s.daily
    .map(
      (d) => `<div class="col" title="${d.day}: сообщений ${d.incoming}, новых чатов ${d.new_chats}, переданы менеджеру ${d.ready}, ${money(d.cost)}">
        <div class="bars"><div class="bar a" style="height:${(d.incoming / max) * 100}%"></div><div class="bar b" style="height:${(d.new_chats / max) * 100}%"></div></div>
        <div class="day">${d.day.slice(8)}</div></div>`,
    )
    .join("");

  const fmax = Math.max(1, ...s.stages.map((x) => x.n));
  $("#funnel").innerHTML = s.stages
    .map(
      (x) => `<div class="funnel-row"><span>${STAGE_LABELS[x.stage] ?? x.stage}</span>
        <div class="funnel-track"><div class="funnel-bar" style="width:${(x.n / fmax) * 100}%"></div></div><span class="n">${x.n}</span></div>`,
    )
    .join("");

  $("#costs").innerHTML = [
    ["Сегодня", s.cost.today],
    ["За 7 дней", s.cost.week],
    ["За 30 дней", s.cost.month],
  ]
    .map(
      ([l, c]) => `<div class="kpi"><div class="label">${l}</div><div class="value">${money(c.usd)}</div>
        <div class="sub">запросов: ${num(c.calls)} · токенов: ${num(c.input)} вход / ${num(c.output)} выход · из кэша: ${num(c.cache_read)}</div></div>`,
    )
    .join("");
};

// ---------- chats ----------
let chats = [];
let openChatId = null;

function renderChatList() {
  const q = $("#chat-search").value.trim().toLowerCase();
  // "+7 (701) 123…" and "8 701 123…" find the number too
  const qDigits = /^[\d\s()+-]+$/.test(q) ? q.replace(/\D/g, "").replace(/^8(?=\d{3})/, "7") : "";
  $("#chat-list").innerHTML = chats
    .filter(
      (c) =>
        !q ||
        `${c.lead_name ?? ""} ${c.name ?? ""} ${c.chat_id}`.toLowerCase().includes(q) ||
        (qDigits.length >= 3 && (lidPhones[c.chat_id] ?? "").includes(qDigits)),
    )
    .map((c) => {
      const tags = [
        c.paused ? '<span class="tag paused">Менеджер</span>' : "",
        c.stage ? `<span class="tag ${HOT.has(c.stage) ? "hot" : ""}">${esc(STAGE_LABELS[c.stage] ?? c.stage)}</span>` : "",
      ].join(" ");
      return `<li data-id="${esc(c.chat_id)}" class="${c.chat_id === openChatId ? "active" : ""}">
        <div class="name"><span>${esc(c.lead_name || c.name || phone(c.chat_id))}</span><span>${tags}</span></div>
        <div class="preview">${c.last_direction !== "in" ? "↪ " : ""}${esc(c.last_text)}</div>
        <div class="preview">${esc(phone(c.chat_id))} · ${time(c.last_message_at)}</div></li>`;
    })
    .join("") || '<li class="muted">Пока нет диалогов.</li>';
}

loaders.chats = async () => {
  chats = await api("chats");
  renderChatList();
  if (openChatId) openChat(openChatId, true);
};
$("#chat-search").addEventListener("input", renderChatList);
$("#chat-list").addEventListener("click", (e) => {
  const li = e.target.closest("li[data-id]");
  if (li) navigate(`chats/${chatPath(li.dataset.id)}`);
});

async function openChat(id, keepScroll = false) {
  openChatId = id;
  renderChatList();
  await showChat($("#chat-view"), id, { keepScroll, refresh: () => loaders.chats() });
}

/** What the student told the bot in their own words (the AI sometimes saves a list as '["…"]'). */
const studentFacts = (l) =>
  [l.startedPrep, l.priorities, l.notes].filter(Boolean).map((t) => String(t).replace(/^\["?|"?\]$/g, "").replace(/","/g, "; "));

/**
 * A conversation with its reply box, drawn into `view` («Чаты» and «Переданы менеджеру» share it).
 * `refresh` redraws it after an action; `details` adds the stage and the student's own words on top;
 * `onClose` adds a close button.
 */
async function showChat(view, id, { keepScroll = false, refresh, details = false, onClose } = {}) {
  view.dataset.want = id;
  const [{ chat, messages }, leads] = await Promise.all([api(`chats/${encodeURIComponent(id)}/messages`), api("leads")]);
  if (view.dataset.want !== id) return; // another chat was opened (or this one closed) meanwhile
  if (view.dataset.chat === id && view.contains(document.activeElement) && document.activeElement.matches("select")) return; // stage list open
  const lead = leads.find((l) => l.chatId === id);
  const sameChat = view.dataset.chat === id;
  // A refresh keeps the place, except at the end of the chat: there the new messages should show.
  const old = keepScroll && sameChat ? view.querySelector(".bubbles") : null;
  const prevScroll = old && old.scrollHeight - old.scrollTop - old.clientHeight > 40 ? old.scrollTop : null;
  // Keep what the manager is typing when the chat refreshes itself.
  const input = view.querySelector(".chat-text");
  const draft = sameChat && input ? { value: input.value, focused: document.activeElement === input, at: input.selectionStart } : null;
  view.dataset.chat = id;
  const leadBits = lead
    ? [
        lead.name && `👤 ${lead.name}`,
        lead.grade && `${lead.grade} сынып`,
        lead.subjects && `📚 ${lead.subjects}`,
        lead.specialty && `🎓 ${lead.specialty}`,
        lead.testResult && `📝 тест: ${lead.testResult}`,
        lead.targetScore && `🎯 ${lead.targetScore}`,
        lead.parentPhone && `📞 ${lead.parentPhone}`,
        lead.paymentPreference && `💳 ${lead.paymentPreference}`,
        ...(details ? studentFacts(lead).map((t) => `💬 ${t}`) : []),
        ...(lead.tags ?? []).map((t) => `🏷 ${t}`),
      ].filter(Boolean)
    : [];
  view.innerHTML = `
    <div class="chat-head">
      <div><strong>${esc(lead?.name || chat?.name || phone(id))}</strong> <span class="muted">${esc(phone(id))}</span></div>
      <div class="row">
        ${details && lead ? stageSelect(lead) : ""}
        <button class="btn chat-pause">${chat?.paused ? "▶ Вернуть бота" : "⏸ Взять диалог (пауза бота)"}</button>
        <button class="btn ghost chat-reset" title="Бот забудет этот диалог (сообщения останутся здесь)">Сбросить память бота</button>
        ${onClose ? '<button class="btn ghost chat-close">✕ Закрыть</button>' : ""}
      </div>
    </div>
    ${leadBits.length ? `<div class="lead-box">${leadBits.map(esc).join(" · ")}</div>` : ""}
    <div class="bubbles">${messages
      .map(
        (m) => `<div class="bubble ${m.direction}">${
          !m.media
            ? ""
            : m.media.endsWith(".pdf")
              ? `<a class="file" href="${BASE}/api/media/${encodeURIComponent(m.media)}" target="_blank" rel="noopener">📄 Открыть PDF</a>`
              : `<a href="${BASE}/api/media/${encodeURIComponent(m.media)}" target="_blank" rel="noopener"><img class="photo" src="${BASE}/api/media/${encodeURIComponent(m.media)}" alt="фото" loading="lazy"></a>`
        }${esc(m.text)}${
          m.raw_text && m.raw_text !== m.text.replace(/^🎤 /, "")
            ? `<div class="raw" title="Как услышал Whisper до исправления">распознано: ${esc(m.raw_text)}</div>`
            : ""
        }<div class="meta">${
          m.direction === "in" ? "Ученик" : m.direction === "out" ? "Бот" : "Менеджер"
        } · ${time(m.created_at)}</div></div>`,
      )
      .join("")}</div>
    <form class="row chat-send">
      <input class="chat-text" placeholder="Написать от менеджера… (бот продолжит отвечать)" autocomplete="off" />
      <button class="btn primary" type="submit">Отправить</button>
    </form>`;
  const bubbles = view.querySelector(".bubbles");
  bubbles.scrollTop = prevScroll ?? bubbles.scrollHeight;
  const box = view.querySelector(".chat-text");
  if (draft) {
    box.value = draft.value;
    if (draft.focused) {
      box.focus();
      box.setSelectionRange(draft.at ?? box.value.length, draft.at ?? box.value.length);
    }
  }

  if (onClose) view.querySelector(".chat-close").onclick = onClose;
  view.querySelector(".chat-pause").onclick = async () => {
    await api(`chats/${encodeURIComponent(id)}/pause`, { method: "POST", body: { paused: !chat?.paused } });
    toast(chat?.paused ? "Бот снова отвечает в этом чате" : "Бот на паузе в этом чате");
    refresh();
  };
  view.querySelector(".chat-reset").onclick = async () => {
    if (!confirm("Бот забудет этот диалог и начнёт заново со следующего сообщения. Продолжить?")) return;
    await api(`chats/${encodeURIComponent(id)}/reset`, { method: "POST" });
    toast("Память бота для этого чата сброшена");
  };
  view.querySelector(".chat-send").onsubmit = async (e) => {
    e.preventDefault();
    const text = box.value.trim();
    if (!text || view.dataset.sending) return;
    view.dataset.sending = "1"; // a second Enter must not send it twice
    try {
      await api(`chats/${encodeURIComponent(id)}/send`, { method: "POST", body: { text } });
      // The box may have been redrawn by a refresh while the message was on its way.
      const now = view.dataset.chat === id ? view.querySelector(".chat-text") : null;
      if (now?.value.trim() === text) now.value = "";
      if (view.dataset.want === id) refresh();
    } catch (err) {
      toast(err.message);
    } finally {
      delete view.dataset.sending;
    }
  };
}

// ---------- calendar ----------
// URL: /admin/calendar/<YYYY-MM-DD> opens that day (and its month).
const MONTHS = ["Январь", "Февраль", "Март", "Апрель", "Май", "Июнь", "Июль", "Август", "Сентябрь", "Октябрь", "Ноябрь", "Декабрь"];
const stageLabel = (s) => (s === "none" ? "Без заявки" : (STAGE_LABELS[s] ?? s));
let calMonth = null; // "YYYY-MM"
let calData = null;
let calSelected = null;
let calSide = "stats"; // the right side's tab: the day's statistics or its clients; kept from day to day

/** The AI's labels for a lead, as chips. */
const labelTags = (tags) => (tags ?? []).map((t) => `<span class="tag label">🏷 ${esc(t)}</span>`).join("");
const TEST_TAGS = { auto: "Результат: авто", self: "Результат: прислали", waiting: "Тест без результата" };

// Each stage its own colour: the day's bar in the calendar and the stage bars on the right.
const STAGE_COLORS = {
  none: "#cbd5e1",
  new: "#94a3b8",
  qualifying: "#64748b",
  test_sent: "#0ea5e9",
  presented: "#a78bfa",
  price_sent: "#7c3aed",
  handed_over: "#f59e0b",
  ready_to_pay: "#ea580c",
  parent_call: "#f472b6",
  paid: "#16a34a",
  not_interested: "#dc2626",
};
const STAGE_ORDER = ["none", ...Object.keys(STAGE_LABELS)];

const legendItem = (color, label, cls = "") =>
  `<li><span class="sw ${cls}" ${color ? `style="background:${color}"` : ""}></span>${label}</li>`;
$("#cal-legend").innerHTML = STAGE_ORDER.map((s) => legendItem(STAGE_COLORS[s], esc(stageLabel(s)))).join("");
$("#cal-legend-test").innerHTML = [
  ["cal-once", "Написали только один раз"],
  ["cal-test", "Получили тест, результата нет"],
  ["cal-auto", "Результат пришёл сам с теста"],
  ["cal-self", "Результат прислали сами (скрин/текст)"],
]
  .map(([cls, label]) => legendItem(null, label, cls))
  .join("");
$("#cal-info").addEventListener("click", () => $("#cal-legend-dialog").showModal());
$("#cal-legend-close").addEventListener("click", () => $("#cal-legend-dialog").close());
// A click on the dark backdrop (outside the box) closes it too.
$("#cal-legend-dialog").addEventListener("click", (e) => {
  if (e.target === e.currentTarget) e.currentTarget.close();
});

function shiftMonth(m, by) {
  const [y, mo] = m.split("-").map(Number);
  const d = new Date(Date.UTC(y, mo - 1 + by, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

function renderCalendar() {
  const { month, today, days } = calData;
  const [y, mo] = month.split("-").map(Number);
  $("#cal-title").textContent = `${MONTHS[mo - 1]} ${y}`;
  const byDay = new Map(days.map((d) => [d.day, d]));
  const first = new Date(Date.UTC(y, mo - 1, 1));
  const lead = (first.getUTCDay() + 6) % 7; // Monday first
  const count = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  const head = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"].map((d) => `<div class="cal-head">${d}</div>`).join("");
  const blanks = '<div class="cal-cell empty"></div>'.repeat(lead);
  const cells = Array.from({ length: count }, (_, i) => {
    const day = `${month}-${String(i + 1).padStart(2, "0")}`;
    const d = byDay.get(day);
    const future = day > today;
    const bar = d
      ? `<div class="cal-bar">${STAGE_ORDER.map((s) =>
          d.stages[s] ? `<span style="flex:${d.stages[s]};background:${STAGE_COLORS[s]}" title="${esc(stageLabel(s))}: ${d.stages[s]}"></span>` : "",
        ).join("")}</div>`
      : "";
    return `<button class="cal-cell${d ? " has" : ""}${day === today ? " today" : ""}${day === calSelected ? " selected" : ""}" data-day="${day}" ${future ? "disabled" : ""}>
      <span class="cal-date">${i + 1}</span>
      ${d ? `<span class="cal-top"><span class="cal-n">${d.conversations}</span><span class="cal-new">${d.newChats ? `+${d.newChats} новых` : ""}</span></span>${bar}` : ""}
    </button>`;
  }).join("");
  $("#cal-grid").innerHTML = head + blanks + cells;
  const total = days.reduce((a, d) => a + d.conversations, 0);
  const fresh = days.reduce((a, d) => a + d.newChats, 0);
  $("#cal-total").textContent = `За месяц: ${num(total)} разговоров по дням, ${num(fresh)} новых людей.`;
}

async function loadCalDay(day) {
  calSelected = day;
  document.querySelectorAll(".cal-cell").forEach((c) => c.classList.toggle("selected", c.dataset.day === day));
  const box = $("#cal-day");
  if (!day) return void (box.innerHTML = '<p class="muted">Выберите день, чтобы увидеть, кто писал.</p>');
  box.innerHTML = '<p class="muted">Загрузка…</p>';
  try {
    const { people, tags } = await api(`calendar/${day}`);
    // Every status and stage, zeros too (greyed), so days compare line for line. Each row: how many
    // people, and their messages that day (client + bot + manager; the split in the tooltip).
    const stats = (list) => ({
      n: list.length,
      client: list.reduce((a, p) => a + p.messages, 0),
      bot: list.reduce((a, p) => a + p.bot, 0),
      manager: list.reduce((a, p) => a + p.manager, 0),
    });
    const rows = (items) => {
      const max = Math.max(1, ...items.map((i) => i.st.n));
      return `<div class="cal-row head"><span></span><span></span><span>Людей</span><span>Сообщ.</span></div>${items
        .map(({ label, color, cls, st }) => {
          const all = st.client + st.bot + st.manager;
          return `<div class="cal-row${st.n ? "" : " zero"}"><span>${label}</span>
            <div class="funnel-track"><div class="funnel-bar ${cls ?? ""}" style="${color ? `background:${color};` : ""}width:${(st.n / max) * 100}%"></div></div>
            <b>${st.n}</b><b title="Клиент ${st.client} · бот ${st.bot} · менеджер ${st.manager}">${all}</b></div>`;
        })
        .join("")}`;
    };
    const TEST_ROWS = [
      { label: "Написали только один раз", cls: "cal-once", has: (p) => p.once },
      { label: "Получили тест, результата нет", cls: "cal-test", has: (p) => p.test === "waiting" },
      { label: "Результат пришёл сам с теста", cls: "cal-auto", has: (p) => p.test === "auto" },
      { label: "Результат прислали сами (скрин/текст)", cls: "cal-self", has: (p) => p.test === "self" },
    ];
    const statuses = rows(TEST_ROWS.map((r) => ({ ...r, st: stats(people.filter(r.has)) })));
    const stages = rows(
      STAGE_ORDER.map((s) => ({ label: esc(stageLabel(s)), color: STAGE_COLORS[s], st: stats(people.filter((p) => p.stage === s)) })),
    );
    // The AI's labels: every one in use (zeros greyed), the day's most common first.
    const labels = rows(
      tags
        .map((t) => ({ label: esc(t), cls: "cal-label", st: stats(people.filter((p) => p.tags.includes(t))) }))
        .sort((a, b) => b.st.n - a.st.n),
    );
    const total = stats(people);
    const hhmm = (iso) => new Date(iso).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
    box.innerHTML = `
      <div class="seg" role="tablist">
        <button role="tab" data-side="stats" aria-selected="${calSide === "stats"}">Статистика</button>
        <button role="tab" data-side="people" aria-selected="${calSide === "people"}">Клиенты (${people.length})</button>
      </div>
      <div data-side-panel="stats" ${calSide === "stats" ? "" : "hidden"}>
        <p class="muted small">Сообщений за день у этих людей: <b>${total.client + total.bot + total.manager}</b> (клиенты ${total.client} · бот ${total.bot} · менеджер ${total.manager})</p>
        <h4 class="cal-sub">Тест и активность</h4><div class="cal-stages">${statuses}</div>
        <h4 class="cal-sub">Этапы заявок сейчас</h4><div class="cal-stages">${stages}</div>
        <h4 class="cal-sub">Метки ИИ</h4>
        ${tags.length ? `<div class="cal-stages">${labels}</div>` : '<p class="muted small">ИИ ещё не поставил ни одной метки.</p>'}
      </div>
      <div data-side-panel="people" ${calSide === "people" ? "" : "hidden"}>
      ${people.length ? "" : '<p class="muted">В этот день никто не писал.</p>'}
      <ul class="cal-people">
        ${people
          .map(
            (p) => `<li>
              <div class="row between"><a href="${BASE}/chats/${chatPath(p.chatId)}" data-chat="${esc(p.chatId)}">${esc(p.name || "—")}</a>
                <span class="muted small">${hhmm(p.firstAt)}${p.firstAt !== p.lastAt ? `–${hhmm(p.lastAt)}` : ""}</span></div>
              <div class="row wrap-tight"><span class="muted small">${esc(phone(p.chatId))}</span>
                ${p.isNew ? '<span class="tag hot">новый</span>' : ""}
                <span class="tag ${HOT.has(p.stage) ? "hot" : ""}">${esc(stageLabel(p.stage))}</span>
                ${p.once ? '<span class="tag">1 сообщение</span>' : ""}
                ${p.test ? `<span class="tag cal-tag-${p.test}">${TEST_TAGS[p.test]}</span>` : ""}
                ${labelTags(p.tags)}
                </div>
              <div class="cal-msgs small">Сообщения за день: <span>клиент <b>${p.messages}</b></span> · <span>бот <b>${p.bot}</b></span> · <span>менеджер <b>${p.manager}</b></span></div>
              ${p.testResult ? `<div class="muted small">📊 ${esc(p.testResult)}</div>` : ""}
            </li>`,
          )
          .join("")}
      </ul>
      </div>`;
  } catch (err) {
    box.innerHTML = `<p class="error">${esc(err.message)}</p>`;
  }
}

async function showCalMonth(month) {
  calData = await api(`calendar${month ? `?month=${month}` : ""}`);
  calMonth = calData.month;
  renderCalendar();
}

// Today by default: the calendar opens on it, and coming back to this month selects it again.
const defaultDay = () => (calData.today.startsWith(calMonth) ? calData.today : null);
loaders.calendar = async (day) => {
  const month = day ? day.slice(0, 7) : calMonth;
  if (!calData || month !== calMonth || !day) await showCalMonth(month);
  await loadCalDay(day ?? (calSelected?.startsWith(calMonth) ? calSelected : defaultDay()));
};
const goMonth = (by) => showCalMonth(shiftMonth(calMonth, by)).then(() => loadCalDay(defaultDay()));
$("#cal-prev").addEventListener("click", () => goMonth(-1));
$("#cal-next").addEventListener("click", () => goMonth(1));
$("#cal-today").addEventListener("click", () => navigate(`calendar/${calData?.today ?? ""}`));
$("#cal-grid").addEventListener("click", (e) => {
  const cell = e.target.closest(".cal-cell[data-day]");
  if (!cell || cell.disabled) return;
  navigate(`calendar/${cell.dataset.day}`);
  // On a small screen the day's list is under the calendar: bring it into view.
  if (matchMedia("(max-width: 1000px)").matches) $("#cal-day").scrollIntoView({ behavior: "smooth", block: "start" });
});
$("#cal-day").addEventListener("click", (e) => {
  const tab = e.target.closest("[data-side]");
  if (tab) {
    calSide = tab.dataset.side;
    document.querySelectorAll("#cal-day [data-side]").forEach((b) => b.setAttribute("aria-selected", String(b === tab)));
    document.querySelectorAll("#cal-day [data-side-panel]").forEach((p) => (p.hidden = p.dataset.sidePanel !== calSide));
    return;
  }
  const a = e.target.closest("a[data-chat]");
  if (!a) return;
  e.preventDefault();
  navigate(`chats/${chatPath(a.dataset.chat)}`);
});

// The calendar | day divider: drag it (or use ← →) to set the right side's width; remembered in this
// browser; a double click goes back to the default.
{
  const layout = $(".cal-layout");
  const split = $("#cal-split");
  const KEY = "glucose.calSide";
  const DEFAULT = 400;
  const clamp = (w) => Math.round(Math.min(Math.max(w, 300), layout.clientWidth - 420));
  const setWidth = (w, save = true) => {
    const width = clamp(w);
    layout.style.setProperty("--cal-side", `${width}px`);
    split.setAttribute("aria-valuenow", String(width));
    if (save) localStorage.setItem(KEY, String(width));
  };
  const saved = Number(localStorage.getItem(KEY));
  if (saved) layout.style.setProperty("--cal-side", `${saved}px`);
  split.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    split.setPointerCapture(e.pointerId);
    split.classList.add("dragging");
    document.body.classList.add("resizing");
    const right = layout.getBoundingClientRect().right;
    const move = (ev) => setWidth(right - ev.clientX - 6, false);
    const up = () => {
      split.removeEventListener("pointermove", move);
      split.classList.remove("dragging");
      document.body.classList.remove("resizing");
      setWidth(parseFloat(getComputedStyle(layout).getPropertyValue("--cal-side")));
    };
    split.addEventListener("pointermove", move);
    split.addEventListener("pointerup", up, { once: true });
    split.addEventListener("pointercancel", up, { once: true });
  });
  split.addEventListener("dblclick", () => {
    localStorage.removeItem(KEY);
    layout.style.setProperty("--cal-side", `${DEFAULT}px`);
  });
  split.addEventListener("keydown", (e) => {
    const now = parseFloat(getComputedStyle(layout).getPropertyValue("--cal-side")) || DEFAULT;
    if (e.key === "ArrowLeft") setWidth(now + 40);
    else if (e.key === "ArrowRight") setWidth(now - 40);
    else return;
    e.preventDefault();
  });
}

// ---------- leads ----------
let leads = [];
$("#lead-filter").innerHTML += Object.entries(STAGE_LABELS).map(([k, v]) => `<option value="${k}">${v}</option>`).join("");
$("#lead-filter").addEventListener("change", () => {
  const stage = $("#lead-filter").value;
  history.replaceState(null, "", stage ? `${BASE}/leads?stage=${stage}` : `${BASE}/leads`);
  renderLeads();
});

$("#lead-tag-filter").addEventListener("change", () => renderLeads());

const stageSelect = (l) =>
  `<select data-lead="${esc(l.chatId)}">${Object.entries(STAGE_LABELS)
    .map(([k, v]) => `<option value="${k}" ${k === l.stage ? "selected" : ""}>${v}</option>`)
    .join("")}</select>`;

function renderLeads() {
  const f = $("#lead-filter").value;
  const tagSel = $("#lead-tag-filter");
  const tag = tagSel.value;
  const counts = new Map();
  for (const l of leads) for (const t of l.tags ?? []) counts.set(t, (counts.get(t) ?? 0) + 1);
  tagSel.innerHTML = `<option value="">Все метки</option>${[...counts]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([t, n]) => `<option value="${esc(t)}" ${t === tag ? "selected" : ""}>${esc(t)} (${n})</option>`)
    .join("")}`;
  const rows = leads.filter((l) => (!f || l.stage === f) && (!tag || (l.tags ?? []).includes(tag)));
  $("#leads-table").innerHTML = `
    <tr><th>Имя</th><th>Телефон</th><th>Класс</th><th>Предметы</th><th>Специальность</th><th>Цель (балл)</th><th>Телефон родителя</th><th>Оплата</th><th>Метки ИИ</th><th>Этап</th><th>Обновлено</th></tr>
    ${rows
      .map(
        (l) => `<tr>
          <td>${esc(l.name || l.whatsappName || "—")}</td><td>${esc(phone(l.chatId))}</td><td>${esc(l.grade)}</td>
          <td>${esc(l.subjects)}</td><td>${esc(l.specialty)}</td><td>${esc(l.targetScore)}</td>
          <td>${esc(l.parentPhone)}</td><td>${esc(l.paymentPreference)}</td><td><div class="row wrap-tight">${labelTags(l.tags)}</div></td><td>${stageSelect(l)}</td><td>${time(l.updatedAt)}</td></tr>`,
      )
      .join("") || '<tr><td colspan="11" class="muted">Пока нет заявок.</td></tr>'}`;
}
async function changeStage(e) {
  const id = e.target.dataset?.lead;
  if (!id) return;
  try {
    await api(`leads/${encodeURIComponent(id)}/stage`, { method: "POST", body: { stage: e.target.value } });
    toast("Этап обновлён");
  } catch (err) {
    toast(err.message);
  }
}
$("#leads-table").addEventListener("change", changeStage);
loaders.leads = async () => {
  leads = await api("leads");
  renderLeads();
};

// ---------- handed over to a manager ----------
// The list of students; a click on one opens the conversation next to it (/admin/handed/<chat id>).
let handedId = null;

async function renderHanded() {
  const rows = (await api("leads")).filter((l) => l.stage === "handed_over");
  $("#handed-count").textContent = rows.length;
  if (document.activeElement?.matches("#handed-table select")) return; // don't close a stage list the manager has open
  $("#handed-table").innerHTML = `
    <tr><th>Имя</th><th>Телефон</th><th>Этап</th><th>Класс</th><th>Предметы</th><th>Результат теста</th><th>Специальность</th><th>Что рассказал ученик</th></tr>
    ${rows
      .map(
        (l) => `<tr data-chat="${esc(l.chatId)}" class="${l.chatId === handedId ? "active" : ""}">
          <td><a href="${BASE}/handed/${chatPath(l.chatId)}">${esc(l.name || l.whatsappName || "Без имени")}</a><div class="muted nowrap" title="Последнее обновление">${time(l.updatedAt)}</div></td>
          <td class="nowrap">${esc(phone(l.chatId))}${l.parentPhone ? `<div class="muted">Родитель: ${esc(l.parentPhone)}</div>` : ""}</td>
          <td>${stageSelect(l)}</td><td>${esc(l.grade)}</td><td>${esc(l.subjects)}</td>
          <td>${esc(l.testResult)}${l.targetScore ? `<div class="muted">Цель: ${esc(l.targetScore)}</div>` : ""}</td><td>${esc(l.specialty)}</td>
          <td class="facts">${studentFacts(l).map((t) => `<div>${esc(t)}</div>`).join("")}${l.tags?.length ? `<div class="row wrap-tight">${labelTags(l.tags)}</div>` : ""}</td></tr>`,
      )
      .join("") || '<tr><td colspan="8" class="muted">Пока никого не передали менеджеру.</td></tr>'}`;
}

loaders.handed = async () => {
  const view = $("#handed-chat");
  const opened = handedId !== (view.dataset.want || null);
  $("#handed").classList.toggle("open", Boolean(handedId));
  view.classList.toggle("hidden", !handedId);
  if (opened) view.innerHTML = view.dataset.chat = view.dataset.want = "";
  await Promise.all([
    renderHanded().then(() => opened && $("#handed-table tr.active")?.scrollIntoView({ block: "nearest" })),
    handedId &&
      showChat(view, handedId, { keepScroll: true, details: true, refresh: () => loaders.handed(), onClose: () => navigate("handed") }),
  ]);
};
$("#handed").addEventListener("change", (e) => {
  if (!e.target.dataset.lead) return;
  e.target.blur();
  changeStage(e).then(loaders.handed);
});
$("#handed-table").addEventListener("click", (e) => {
  const row = e.target.closest("tr[data-chat]");
  if (!row || e.target.closest("select") || e.metaKey || e.ctrlKey) return; // ⌘/Ctrl-click on the name: a new browser tab
  e.preventDefault();
  navigate(`handed/${chatPath(row.dataset.chat)}`);
});

// ---------- questions & knowledge base ----------
function setQuestionBadge(n) {
  const b = $("#q-badge");
  b.textContent = n;
  b.classList.toggle("hidden", !n);
}

let questionsCache = [];
loaders.questions = async (highlightId = null) => {
  if (highlightId) {
    // Opened from the WhatsApp link: make sure that question is in the list.
    $("#q-filter").value = "";
  }
  const status = $("#q-filter").value;
  const [{ questions, open }, { items }] = await Promise.all([
    api(`questions${status ? `?status=${status}` : ""}`),
    api("knowledge"),
  ]);
  questionsCache = questions;
  setQuestionBadge(open);
  renderQuestions(highlightId);
  renderKnowledge(items);
};
$("#q-filter").addEventListener("change", () => loaders.questions());

function renderQuestions(highlightId) {
  const STATUS = { open: "Новый", answered: "Отвечен", dismissed: "Отклонён" };
  $("#q-list").innerHTML =
    questionsCache
      .map(
        (q) => `<div class="q-item ${q.id === highlightId ? "highlight" : ""}" data-q="${q.id}">
          <div class="q-head">
            <span>#${q.id} · ${esc(q.customer_name || "без имени")} · <a href="/admin/chats/${chatPath(q.chat_id)}" data-chat="${esc(q.chat_id)}">${esc(phone(q.chat_id))}</a></span>
            <span>${STATUS[q.status]} · ${time(q.created_at)}</span>
          </div>
          <div class="q-text">${esc(q.question)}</div>
          ${
            q.status === "open"
              ? `<textarea class="q-answer-input" placeholder="Ответ ученику…"></textarea>
                 <div class="checks">
                   <label><input type="checkbox" class="q-send" checked /> Отправить ученику в WhatsApp</label>
                   <label><input type="checkbox" class="q-kb" checked /> Добавить в базу знаний</label>
                 </div>
                 <div class="row between">
                   <button class="btn ghost q-dismiss">Отклонить</button>
                   <button class="btn primary q-submit">Ответить</button>
                 </div>`
              : q.answer
              ? `<div class="q-answer">${esc(q.answer)}</div>`
              : ""
          }
        </div>`,
      )
      .join("") || '<p class="muted">Вопросов нет 🎉</p>';
  if (highlightId) document.querySelector(`[data-q="${highlightId}"]`)?.scrollIntoView({ block: "center" });
}

$("#q-list").addEventListener("click", async (e) => {
  const link = e.target.closest("a[data-chat]");
  if (link) {
    e.preventDefault();
    return navigate(`chats/${chatPath(link.dataset.chat)}`);
  }
  const item = e.target.closest(".q-item");
  if (!item) return;
  const id = Number(item.dataset.q);
  try {
    if (e.target.classList.contains("q-submit")) {
      const answer = item.querySelector(".q-answer-input").value.trim();
      if (!answer) return toast("Напишите ответ");
      e.target.disabled = true;
      await api(`questions/${id}/answer`, {
        method: "POST",
        body: {
          answer,
          sendToCustomer: item.querySelector(".q-send").checked,
          addToKnowledge: item.querySelector(".q-kb").checked,
        },
      });
      toast(item.querySelector(".q-send").checked ? "Ответ отправлен ученику" : "Ответ сохранён");
      loaders.questions();
    } else if (e.target.classList.contains("q-dismiss")) {
      await api(`questions/${id}/dismiss`, { method: "POST" });
      toast("Вопрос отклонён");
      loaders.questions();
    }
  } catch (err) {
    e.target.disabled = false;
    toast(err.message);
  }
});

function renderKnowledge(items) {
  $("#kb-count").textContent = items.length ? `записей: ${items.length}` : "";
  $("#kb-list").innerHTML =
    items
      .map(
        (k) => `<div class="kb-item" data-kb="${k.id}">
          <input class="kb-edit-q" value="${esc(k.question)}" />
          <textarea class="kb-edit-a">${esc(k.answer)}</textarea>
          <div class="row between">
            <button class="btn ghost danger kb-delete">Удалить</button>
            <button class="btn kb-save">Сохранить</button>
          </div>
        </div>`,
      )
      .join("") || '<p class="muted small">Пока пусто. Записи появятся, когда вы ответите на вопросы, или добавьте их сами.</p>';
}

$("#kb-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    await api("knowledge", { method: "POST", body: { question: $("#kb-q").value, answer: $("#kb-a").value } });
    $("#kb-q").value = "";
    $("#kb-a").value = "";
    toast("Добавлено в базу знаний");
    loaders.questions();
  } catch (err) {
    toast(err.message);
  }
});

$("#kb-list").addEventListener("click", async (e) => {
  const item = e.target.closest(".kb-item");
  if (!item) return;
  const id = item.dataset.kb;
  try {
    if (e.target.classList.contains("kb-save")) {
      await api(`knowledge/${id}`, {
        method: "PUT",
        body: { question: item.querySelector(".kb-edit-q").value, answer: item.querySelector(".kb-edit-a").value },
      });
      toast("Сохранено");
    } else if (e.target.classList.contains("kb-delete")) {
      if (!confirm("Удалить эту запись из базы знаний?")) return;
      await api(`knowledge/${id}`, { method: "DELETE" });
      toast("Удалено");
      loaders.questions();
    }
  } catch (err) {
    toast(err.message);
  }
});

// ---------- tuning ----------
async function loadScriptVersions() {
  const { versions } = await api("script/versions");
  $("#script-versions").innerHTML =
    `<option value="">Прошлые версии (${versions.length})…</option>` +
    versions.map((v) => `<option value="${esc(v.name)}">до сохранения ${time(v.savedAt)}</option>`).join("");
}
$("#script-restore").addEventListener("click", async () => {
  const name = $("#script-versions").value;
  if (!name) return toast("Выберите версию в списке");
  if ($("#script-status").textContent.startsWith("Есть несохранённые") && !confirm("Несохранённые изменения пропадут. Загрузить версию?")) return;
  try {
    const { script } = await api(`script/versions/${encodeURIComponent(name)}`);
    $("#script").value = script;
    $("#script-status").textContent = "Загружена прошлая версия — нажмите «Сохранить скрипт», чтобы вернуть её боту";
  } catch (err) {
    toast(err.message);
  }
});

loaders.tuning = async () => {
  loadScriptVersions().catch(() => {});
  loadLibrary().catch((err) => toast(err.message));
  const [{ script }, { settings, efforts, models }] = await Promise.all([api("script"), api("settings")]);
  $("#model").innerHTML = models
    .map((m) => `<option value="${m}" ${m === settings.model ? "selected" : ""}>${MODEL_LABELS[m] ?? m}</option>`)
    .join("");
  $("#script").value = script;
  $("#script-status").textContent = "";
  $("#effort").innerHTML = efforts.map((e) => `<option ${e === settings.effort ? "selected" : ""}>${e}</option>`).join("");
  setScriptMode(settings.scriptMode); // flow.js
  $("#paymentLink").value = settings.paymentLink;
  $("#adminPhone").value = formatPhone(settings.adminPhone);
};
$("#script").addEventListener("input", () => ($("#script-status").textContent = "Есть несохранённые изменения"));
$("#save-script").addEventListener("click", async () => {
  try {
    await api("script", { method: "PUT", body: { script: $("#script").value } });
    $("#script-status").textContent = `Сохранено в ${new Date().toLocaleTimeString("ru-RU")}`;
    toast("Скрипт сохранён: бот использует его со следующего сообщения");
    loadScriptVersions().catch(() => {});
  } catch (err) {
    toast(err.message);
  }
});
$("#settings-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  if ($("#adminPhone").value && !isFullPhone($("#adminPhone").value)) return toast("Введите номер менеджера полностью: +7 (7XX) XXX-XX-XX");
  try {
    await api("settings", {
      method: "PUT",
      body: { model: $("#model").value, effort: $("#effort").value, paymentLink: $("#paymentLink").value, adminPhone: phoneDigits($("#adminPhone").value) },
    });
    toast("Настройки сохранены");
  } catch (err) {
    toast(err.message);
  }
});

// ---------- Images and files the bot sends ----------
const mediaUrl = (file) => `${BASE}/api/media/${encodeURIComponent(file)}`;
async function loadLibrary() {
  const { items } = await api("library");
  $("#lib-count").textContent = items.length ? `${items.length} шт.` : "";
  $("#lib-list").innerHTML =
    items
      .map(
        (i) => `<div class="lib-item" data-id="${i.id}">
        <a class="thumb" href="${mediaUrl(i.file)}" target="_blank" rel="noopener">${
          i.mimetype === "application/pdf" ? "📄" : `<img src="${mediaUrl(i.file)}" alt="" loading="lazy">`
        }</a>
        <input data-f="name" value="${esc(i.name)}" />
        <textarea data-f="desc" placeholder="Что на ней">${esc(i.description)}</textarea>
        <div class="row between">
          <button class="btn danger ghost" data-act="del" type="button">Удалить</button>
          <button class="btn" data-act="save" type="button">Сохранить</button>
        </div>
      </div>`,
      )
      .join("") || '<p class="muted small">Пока пусто. Загрузите первую картинку.</p>';
}
$("#lib-list").addEventListener("click", async (e) => {
  const btn = e.target.closest("button[data-act]");
  if (!btn) return;
  const item = btn.closest(".lib-item");
  const id = item.dataset.id;
  try {
    if (btn.dataset.act === "del") {
      if (!confirm("Удалить файл? Бот больше не сможет его отправлять.")) return;
      await api(`library/${id}`, { method: "DELETE" });
      toast("Удалено");
    } else {
      await api(`library/${id}`, {
        method: "PUT",
        body: { name: item.querySelector("[data-f=name]").value, description: item.querySelector("[data-f=desc]").value },
      });
      toast("Сохранено");
    }
    await loadLibrary();
  } catch (err) {
    toast(err.message);
  }
});
$("#lib-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const file = $("#lib-file").files[0];
  const name = $("#lib-name").value.trim();
  if (!file) return toast("Выберите файл");
  if (!name) return toast("Укажите название");
  if (file.size > 10 * 1024 * 1024) return toast("Файл больше 10 МБ");
  const btn = e.submitter;
  btn.disabled = true;
  try {
    const data = await new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).split(",")[1]);
      r.onerror = () => reject(new Error("Не удалось прочитать файл"));
      r.readAsDataURL(file);
    });
    await api("library", { method: "POST", body: { name, description: $("#lib-desc").value, mimetype: file.type, data } });
    $("#lib-form").reset();
    toast("Загружено: бот может отправлять этот файл");
    await loadLibrary();
  } catch (err) {
    toast(err.message);
  } finally {
    btn.disabled = false;
  }
});

let testHistory = [];
function renderTest() {
  const log = $("#test-log");
  log.innerHTML = testHistory
    .map((t) => `<div class="bubble ${t.role === "user" ? "in" : "out"}">${esc(t.text)}</div>`)
    .join("") || '<p class="muted small">Начните с приветствия, как написал бы ученик.</p>';
  log.scrollTop = log.scrollHeight;
}
$("#test-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = $("#test-input").value.trim();
  if (!text) return;
  $("#test-input").value = "";
  testHistory.push({ role: "user", text });
  renderTest();
  const btn = e.submitter;
  btn.disabled = true;
  btn.textContent = "…";
  try {
    const { reply, files } = await api("test", { method: "POST", body: { history: testHistory } });
    for (const f of files ?? []) testHistory.push({ role: "assistant", text: `🖼 ${f}` });
    testHistory.push({ role: "assistant", text: reply || "(нет ответа)" });
  } catch (err) {
    testHistory.push({ role: "assistant", text: `⚠️ ${err.message}` });
  } finally {
    btn.disabled = false;
    btn.textContent = "Отправить";
    renderTest();
  }
});
$("#test-reset").addEventListener("click", () => {
  testHistory = [];
  renderTest();
});
renderTest();

// ---------- WhatsApp ----------
let qrTimer = null;
async function refreshWhatsApp() {
  const s = await api("whatsapp");
  const labels = {
    CONNECTED: "✅ Подключён",
    SCAN_QR_CODE: "📷 Ожидает сканирования QR",
    STARTING: "⏳ Запускается…",
    STOPPED: "⏹ Не подключён",
    FAILED: "❌ Ошибка",
  };
  const me = s.me?.id ? ` — ${esc(s.me.pushName ?? "")} ${esc(phone(s.me.id.replace(/:\d+/, "")))}` : "";
  $("#wa-status").innerHTML = `<strong>${labels[s.status] ?? s.status}</strong>${me}${
    s.detail && s.status !== "CONNECTED" ? `<div class="muted small">${esc(s.detail)}</div>` : ""
  }`;
  if (s.status === "SCAN_QR_CODE" || s.status === "STARTING") {
    // WAHA sometimes still says STARTING while the QR is already available.
    const { qr } = await api("whatsapp/qr").catch(() => ({}));
    $("#wa-qr").innerHTML = qr ? `<img alt="QR-код WhatsApp" src="${qr}" />` : '<p class="muted">Загрузка QR…</p>';
  } else if (s.status === "CONNECTED") {
    $("#wa-qr").innerHTML = '<p class="muted">✅ Номер привязан. Сканировать ничего не нужно.</p>';
  }
  refreshHeader();
  return s;
}
function pollWhatsApp() {
  clearInterval(qrTimer);
  qrTimer = setInterval(() => {
    if (currentTab !== "whatsapp") return clearInterval(qrTimer);
    refreshWhatsApp().then((s) => s.status === "CONNECTED" && clearInterval(qrTimer)).catch(() => {});
  }, 4000);
}
loaders.whatsapp = async () => {
  const s = await refreshWhatsApp();
  if (s.status !== "CONNECTED") pollWhatsApp();
};
$("#wa-connect").addEventListener("click", async () => {
  try {
    await api("whatsapp/connect", { method: "POST" });
    toast("Запуск сессии… QR появится через несколько секунд");
    pollWhatsApp();
    setTimeout(refreshWhatsApp, 1500);
  } catch (err) {
    toast(err.message);
  }
});
$("#wa-restart").addEventListener("click", async () => {
  try {
    await api("whatsapp/restart", { method: "POST" });
    toast("Сессия перезапускается");
    pollWhatsApp();
  } catch (err) {
    toast(err.message);
  }
});
$("#wa-logout").addEventListener("click", async () => {
  if (!confirm("Отвязать номер WhatsApp от бота? Потом нужно будет снова сканировать QR.")) return;
  try {
    await api("whatsapp/logout", { method: "POST" });
    toast("Номер отвязан");
    refreshWhatsApp();
  } catch (err) {
    toast(err.message);
  }
});
$("#pair-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    if (!isFullPhone($("#pair-phone").value)) return toast("Введите номер полностью: +7 (7XX) XXX-XX-XX");
    const { code } = await api("whatsapp/pairing-code", { method: "POST", body: { phone: phoneDigits($("#pair-phone").value) } });
    $("#pair-code").textContent = code;
  } catch (err) {
    toast(err.message);
  }
});

// ---------- server ----------
loaders.server = async () => {
  const s = await api("server");
  const memUsed = s.memory.total - s.memory.free;
  const diskUsed = s.disk.total - s.disk.free;
  $("#server-kpis").innerHTML = [
    ["Бот работает", duration(s.uptimeSec), `сервер: ${duration(s.hostUptimeSec)}`],
    ["Нагрузка CPU", s.load[0].toFixed(2), `ядер: ${s.cpus} · за 5 мин ${s.load[1].toFixed(2)}`],
    ["Память", `${Math.round((memUsed / s.memory.total) * 100)}%`, `${bytes(memUsed)} из ${bytes(s.memory.total)} · бот ${Math.round(s.memory.process / 1048576)} МБ`],
    ["Диск", `${Math.round((diskUsed / s.disk.total) * 100)}%`, `свободно ${bytes(s.disk.free)} из ${bytes(s.disk.total)}`],
    ["Конфигурация", s.provider.toUpperCase(), `${esc(s.model)} · Node ${esc(s.node)}`],
  ]
    .map(([l, v, sub]) => `<div class="card kpi"><div class="label">${l}</div><div class="value">${v}</div><div class="sub">${sub}</div></div>`)
    .join("");
  await loadLogs();
};
async function loadLogs() {
  const { lines } = await api("logs");
  const pre = $("#logs");
  pre.textContent = lines.join("\n") || "Логов пока нет.";
  pre.scrollTop = pre.scrollHeight;
}
$("#logs-refresh").addEventListener("click", loadLogs);
$("#restart-bot").addEventListener("click", async () => {
  if (!confirm("Перезапустить бота? Он будет недоступен несколько секунд.")) return;
  await api("restart", { method: "POST" }).catch(() => {});
  toast("Перезапуск… обновите страницу через ~10 секунд");
});

// ---------- start ----------
async function start() {
  const { authed } = await api("me");
  if (!authed) return showLogin();
  showApp();
  const [{ settings }] = await Promise.all([api("settings"), loadPhones()]);
  $("#bot-enabled").checked = settings.botEnabled;
  refreshHeader();
  currentTab = null; // force the first page load
  applyRoute();
  if (start.timer) return;
  start.timer = setInterval(() => {
    if (document.hidden || $("#app").classList.contains("hidden")) return;
    refreshHeader();
    loadPhones().then(() => {
      if (["overview", "chats", "handed"].includes(currentTab)) loaders[currentTab]().catch(() => {});
    });
  }, 15000);
}
start().catch((err) => toast(err.message));
