import { deflateRawSync } from "node:zlib";
import { config } from "../config.js";
import { db } from "../db.js";
import { LEAD_STAGES, knownTags, type LeadData } from "../store/leads.js";

/**
 * «Выгрузка»: the customers' numbers as a sheet — which people (filters), which
 * columns (fields) — and the same sheet as a file: CSV, Excel, JSON, vCard or a plain
 * list of numbers. One person per WhatsApp chat; the phone is taken from the chat id.
 */

export const STAGE_LABELS: Record<string, string> = {
  none: "Без заявки",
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

/** Everything one exported person has. The JSON file carries these values as they are. */
export interface Person {
  phone: string;
  name: string;
  whatsappName: string;
  stage: string;
  tags: string[];
  grade: string;
  subjects: string;
  specialty: string;
  startedPrep: string;
  testResult: string;
  targetScore: string;
  priorities: string;
  parentPhone: string;
  paymentPreference: string;
  notes: string;
  firstMessageAt: string;
  lastMessageAt: string;
  messages: number;
  leadCreatedAt: string;
  leadUpdatedAt: string;
  chatId: string;
}
export type FieldKey = keyof Person;

export const FIELDS: { key: FieldKey; label: string; group: string }[] = [
  { key: "phone", label: "Номер", group: "Контакт" },
  { key: "name", label: "Имя", group: "Контакт" },
  { key: "whatsappName", label: "Имя в WhatsApp", group: "Контакт" },
  { key: "parentPhone", label: "Телефон родителя", group: "Контакт" },
  { key: "stage", label: "Этап", group: "Заявка" },
  { key: "tags", label: "Метки ИИ", group: "Заявка" },
  { key: "grade", label: "Класс", group: "Заявка" },
  { key: "subjects", label: "Предметы", group: "Заявка" },
  { key: "specialty", label: "Специальность", group: "Заявка" },
  { key: "startedPrep", label: "Начал(а) подготовку", group: "Заявка" },
  { key: "testResult", label: "Результат теста", group: "Заявка" },
  { key: "targetScore", label: "Целевой балл", group: "Заявка" },
  { key: "priorities", label: "Приоритеты", group: "Заявка" },
  { key: "paymentPreference", label: "Способ оплаты", group: "Заявка" },
  { key: "notes", label: "Заметки", group: "Заявка" },
  { key: "firstMessageAt", label: "Первое сообщение", group: "Активность" },
  { key: "lastMessageAt", label: "Последнее сообщение", group: "Активность" },
  { key: "messages", label: "Сообщений от клиента", group: "Активность" },
  { key: "leadCreatedAt", label: "Заявка создана", group: "Активность" },
  { key: "leadUpdatedAt", label: "Заявка обновлена", group: "Активность" },
  { key: "chatId", label: "ID чата", group: "Служебное" },
];
const FIELD_KEYS = new Set<string>(FIELDS.map((f) => f.key));
export const DEFAULT_FIELDS: FieldKey[] = ["phone", "name", "stage", "tags"];
export const PRESETS: Record<string, FieldKey[]> = {
  numbers: ["phone"],
  basic: DEFAULT_FIELDS,
  all: FIELDS.filter((f) => f.key !== "chatId").map((f) => f.key),
};

export const FORMATS = {
  csv: { label: "CSV", ext: "csv", type: "text/csv; charset=utf-8" },
  xlsx: { label: "Excel (.xlsx)", ext: "xlsx", type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
  json: { label: "JSON", ext: "json", type: "application/json; charset=utf-8" },
  vcf: { label: "Контакты (.vcf)", ext: "vcf", type: "text/vcard; charset=utf-8" },
  txt: { label: "Только номера (.txt)", ext: "txt", type: "text/plain; charset=utf-8" },
} as const;
export type Format = keyof typeof FORMATS;

// ---------- who ----------

export interface ExportFilter {
  stage: string; // "" = any, "none" = no lead yet, or a stage
  tag: string;
  dateField: "first" | "last" | "lead";
  from: string; // YYYY-MM-DD, in the bot's local time
  to: string;
  q: string;
  onlyPhones: boolean; // chats WhatsApp hides behind an internal id have no number
  withParent: boolean;
  withTest: boolean;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const first = (v: unknown): string => (Array.isArray(v) ? String(v[0] ?? "") : v == null ? "" : String(v));
const flag = (v: unknown) => ["1", "true", "on"].includes(first(v));

export function parseFilter(q: Record<string, unknown>): ExportFilter {
  const dateField = first(q.dateField);
  const day = (v: unknown) => (DAY.test(first(v)) ? first(v) : "");
  return {
    stage: first(q.stage),
    tag: first(q.tag).trim(),
    dateField: dateField === "last" || dateField === "lead" ? dateField : "first",
    from: day(q.from),
    to: day(q.to),
    q: first(q.q).trim().slice(0, 100),
    onlyPhones: flag(q.onlyPhones),
    withParent: flag(q.withParent),
    withTest: flag(q.withTest),
  };
}

/** The fields asked for, in the sheet's own order; the basics when none are valid. */
export function parseFields(v: unknown): FieldKey[] {
  const asked = new Set(first(v).split(",").filter((k) => FIELD_KEYS.has(k)));
  const keys = FIELDS.map((f) => f.key).filter((k) => asked.has(k));
  return keys.length ? keys : DEFAULT_FIELDS;
}

const phoneOf = (chatId: string, name: string): string => {
  const m = /^(\d{7,15})@(c\.us|s\.whatsapp\.net)$/.exec(chatId);
  if (m) return `+${m[1]}`;

  // Try to extract from the name (e.g. "87010000000 (Bekzat)").
  // Look for 10-11 digits starting with 7 or 8.
  const match = name.match(/(?:^|\D)([78]\d{10})(?:\D|$)/) || name.match(/(?:^|\D)(7\d{9})(?:\D|$)/);
  if (match) {
    const d = match[1]!;
    return "+7" + (d.length === 11 ? d.slice(1) : d);
  }

  const [user, domain] = chatId.split("@");
  if (domain === "lid") return `WhatsApp ID ${user}`;
  return "";
};

const localMs = (iso: string) => Date.parse(iso) + config.TZ_OFFSET_HOURS * 3_600_000;
const localDay = (iso: string) => (iso ? new Date(localMs(iso)).toISOString().slice(0, 10) : "");
const localStamp = (iso: string) => (iso ? new Date(localMs(iso)).toISOString().slice(0, 16).replace("T", " ") : "");
const lower = (s: string) => s.toLocaleLowerCase("ru");

interface Row {
  chat_id: string;
  name: string | null;
  created_at: string;
  last_message_at: string | null;
  stage: string | null;
  data: string | null;
  lead_created: string | null;
  lead_updated: string | null;
  msgs: number;
}

function allPeople(): Person[] {
  const rows = db
    .prepare(
      `SELECT c.chat_id, c.name, c.created_at, c.last_message_at,
              l.stage, l.data, l.created_at AS lead_created, l.updated_at AS lead_updated,
              (SELECT COUNT(*) FROM messages m WHERE m.chat_id = c.chat_id AND m.direction = 'in') AS msgs
         FROM chats c LEFT JOIN leads l ON l.chat_id = c.chat_id
        WHERE c.chat_id NOT LIKE '%@g.us' AND c.chat_id NOT LIKE '%@broadcast'`,
    )
    .all() as unknown as Row[];
  return rows.map((r) => {
    let d: LeadData = {};
    try {
      d = r.data ? (JSON.parse(r.data) as LeadData) : {};
    } catch {}
    const name = d.name ?? r.name ?? "";
    return {
      phone: phoneOf(r.chat_id, name),
      name,
      whatsappName: d.whatsappName ?? r.name ?? "",
      stage: r.stage ?? "none",
      tags: d.tags ?? [],
      grade: d.grade ?? "",
      subjects: d.subjects ?? "",
      specialty: d.specialty ?? "",
      startedPrep: d.startedPrep ?? "",
      testResult: d.testResult ?? "",
      targetScore: d.targetScore ?? "",
      priorities: d.priorities ?? "",
      parentPhone: d.parentPhone ?? "",
      paymentPreference: d.paymentPreference ?? "",
      notes: d.notes ?? "",
      firstMessageAt: r.created_at,
      lastMessageAt: r.last_message_at ?? r.created_at,
      messages: r.msgs,
      leadCreatedAt: r.lead_created ?? "",
      leadUpdatedAt: r.lead_updated ?? "",
      chatId: r.chat_id,
    };
  });
}

export function selectPeople(f: ExportFilter): Person[] {
  const wanted = lower(f.q);
  const digits = f.q.replace(/\D/g, "");
  const at = { first: "firstMessageAt", last: "lastMessageAt", lead: "leadUpdatedAt" }[f.dateField] as FieldKey;
  return allPeople()
    .filter((p) => {
      if (f.onlyPhones && !p.phone) return false;
      if (f.stage && p.stage !== f.stage) return false;
      if (f.tag && !p.tags.some((t) => lower(t) === lower(f.tag))) return false;
      if (f.withParent && !p.parentPhone.trim()) return false;
      if (f.withTest && !p.testResult.trim()) return false;
      if (f.from || f.to) {
        const day = localDay(String(p[at]));
        if (!day || (f.from && day < f.from) || (f.to && day > f.to)) return false;
      }
      if (wanted) {
        const hay = lower(`${p.name} ${p.whatsappName} ${p.chatId} ${p.parentPhone}`);
        const byDigits = digits.length >= 3 && `${p.phone}${p.parentPhone}`.replace(/\D/g, "").includes(digits);
        if (!hay.includes(wanted) && !byDigits) return false;
      }
      return true;
    })
    .sort((a, b) => b.lastMessageAt.localeCompare(a.lastMessageAt));
}

// ---------- what a cell says ----------

const DATES = new Set<FieldKey>(["firstMessageAt", "lastMessageAt", "leadCreatedAt", "leadUpdatedAt"]);

/** No control characters (a NUL breaks importers) and no broken surrogate pairs; line breaks and tabs stay. */
const clean = (s: string) =>
  s
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");

/** The text of one cell, as a sheet shows it. */
export function cellText(p: Person, key: FieldKey): string {
  const v = p[key];
  if (key === "stage") return STAGE_LABELS[p.stage] ?? p.stage;
  if (key === "tags") return clean(p.tags.join("; "));
  if (DATES.has(key)) return localStamp(String(v));
  return clean(String(v ?? ""));
}

const label = (key: FieldKey) => FIELDS.find((f) => f.key === key)!.label;

// ---------- the files ----------

/** Text from customers must never run as a formula in Excel; phone-like text is left alone. */
function guard(s: string): string {
  if (/^[=@\t\r]/.test(s) || (/^[+-]/.test(s) && !/^[+-]?[\d\s()-]+$/.test(s))) return "'" + s;
  return s;
}
const csvCell = (s: string) => {
  const t = guard(s);
  return /[",;\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
};

function toCsv(people: Person[], fields: FieldKey[]): string {
  const lines = [fields.map((k) => csvCell(label(k))).join(","), ...people.map((p) => fields.map((k) => csvCell(cellText(p, k))).join(","))];
  return "\uFEFF" + lines.join("\r\n") + "\r\n";
}

function toJson(people: Person[], fields: FieldKey[]): string {
  return JSON.stringify(
    people.map((p) => Object.fromEntries(fields.map((k) => [k, p[k]]))),
    null,
    2,
  );
}

function toTxt(people: Person[]): string {
  const numbers = people.map((p) => p.phone).filter((p) => p.startsWith("+"));
  return numbers.join("\n") + (numbers.length ? "\n" : "");
}

/** vCard 3.0: name + number, and the other chosen fields as the contact's note. */
function toVcf(people: Person[], fields: FieldKey[]): string {
  const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/\r?\n/g, "\\n").replace(/;/g, "\\;").replace(/,/g, "\\,");
  const fold = (line: string) => {
    const out: string[] = [];
    let cur = "";
    let bytes = 0;
    for (const ch of line) {
      const n = Buffer.byteLength(ch);
      if (bytes + n > (out.length ? 74 : 75)) {
        out.push(cur);
        cur = "";
        bytes = 0;
      }
      cur += ch;
      bytes += n;
    }
    out.push(cur);
    return out.join("\r\n ");
  };
  const noteKeys = fields.filter((k) => k !== "phone" && k !== "name" && k !== "chatId");
  const cards = people
    .filter((p) => p.phone.startsWith("+"))
    .map((p) => {
      const name = p.name || p.whatsappName || p.phone;
      const note = noteKeys.map((k) => ({ k, v: cellText(p, k) })).filter((x) => x.v).map((x) => `${label(x.k)}: ${x.v}`).join("\n");
      return [
        "BEGIN:VCARD",
        "VERSION:3.0",
        fold(`FN:${esc(name)}`),
        fold(`N:${esc(name)};;;;`),
        `TEL;TYPE=CELL:${p.phone}`,
        ...(note ? [fold(`NOTE:${esc(note)}`)] : []),
        "END:VCARD",
      ].join("\r\n");
    });
  return cards.length ? cards.join("\r\n") + "\r\n" : "";
}

// -- xlsx: a zip of a few XML files, written by hand so the bot needs no extra package

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function zip(files: { name: string; data: Buffer }[]): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  const d = new Date();
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  for (const f of files) {
    const name = Buffer.from(f.name, "utf8");
    const packed = deflateRawSync(f.data);
    const crc = crc32(f.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // names are UTF-8
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(f.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    parts.push(local, name, packed);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(20, 6);
    head.writeUInt16LE(0x0800, 8);
    head.writeUInt16LE(8, 10);
    head.writeUInt16LE(time, 12);
    head.writeUInt16LE(date, 14);
    head.writeUInt32LE(crc, 16);
    head.writeUInt32LE(packed.length, 20);
    head.writeUInt32LE(f.data.length, 24);
    head.writeUInt16LE(name.length, 28);
    head.writeUInt32LE(offset, 42);
    central.push(head, name);
    offset += local.length + name.length + packed.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, dir, end]);
}

/** Text for an XML node: no characters XML forbids, no broken surrogate pairs. */
const xml = (s: string) =>
  s
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
const colName = (i: number) => {
  let s = "";
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
};

function toXlsx(people: Person[], fields: FieldKey[]): Buffer {
  const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
  const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const text = (ref: string, s: string, style = "") => `<c r="${ref}" t="inlineStr"${style}><is><t xml:space="preserve">${xml(s)}</t></is></c>`;
  const widths = fields.map((k) => Math.min(60, Math.max(10, label(k).length + 2, ...people.slice(0, 500).map((p) => cellText(p, k).length + 2))));
  const rows = [
    `<row r="1">${fields.map((k, i) => text(`${colName(i)}1`, label(k), ' s="1"')).join("")}</row>`,
    ...people.map((p, r) => {
      const cells = fields.map((k, i) => {
        const ref = `${colName(i)}${r + 2}`;
        if (k === "messages") return `<c r="${ref}"><v>${p.messages}</v></c>`;
        const s = cellText(p, k);
        return s ? text(ref, s) : "";
      });
      return `<row r="${r + 2}">${cells.join("")}</row>`;
    }),
  ];
  const last = `${colName(fields.length - 1)}${people.length + 1}`;
  const sheet =
    `${head}<worksheet ${NS}><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>` +
    `<sheetFormatPr defaultRowHeight="15"/><cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join("")}</cols>` +
    `<sheetData>${rows.join("")}</sheetData><autoFilter ref="A1:${last}"/></worksheet>`;
  const styles =
    `${head}<styleSheet ${NS}><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>` +
    `<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFDCFCE7"/><bgColor indexed="64"/></patternFill></fill></fills>` +
    `<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
    `<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/></cellXfs>` +
    `<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;
  const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const files = [
    {
      name: "[Content_Types].xml",
      body: `${head}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`,
    },
    { name: "_rels/.rels", body: `${head}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>` },
    { name: "xl/workbook.xml", body: `${head}<workbook ${NS} xmlns:r="${rel}"><sheets><sheet name="Номера" sheetId="1" r:id="rId1"/></sheets></workbook>` },
    { name: "xl/_rels/workbook.xml.rels", body: `${head}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${rel}/styles" Target="styles.xml"/></Relationships>` },
    { name: "xl/styles.xml", body: styles },
    { name: "xl/worksheets/sheet1.xml", body: sheet },
  ];
  return zip(files.map((f) => ({ name: f.name, data: Buffer.from(f.body, "utf8") })));
}

export function buildFile(format: Format, people: Person[], fields: FieldKey[]): Buffer | string {
  switch (format) {
    case "csv":
      return toCsv(people, fields);
    case "json":
      return toJson(people, fields);
    case "txt":
      return toTxt(people);
    case "vcf":
      return toVcf(people, fields);
    case "xlsx":
      return toXlsx(people, fields);
  }
}

export const fileName = (format: Format) => `glucose-nomera-${localDay(new Date().toISOString())}.${FORMATS[format].ext}`;

// ---------- for the page ----------

export function exportMeta() {
  return {
    fields: FIELDS,
    stages: Object.entries(STAGE_LABELS).map(([key, name]) => ({ key, label: name })).sort((a, b) => ["none", ...LEAD_STAGES].indexOf(a.key as never) - ["none", ...LEAD_STAGES].indexOf(b.key as never)),
    tags: knownTags(),
    formats: Object.entries(FORMATS).map(([key, f]) => ({ key, label: f.label })),
    presets: PRESETS,
    defaults: DEFAULT_FIELDS,
  };
}

const PREVIEW_ROWS = 100;

export function exportPreview(f: ExportFilter, fields: FieldKey[]) {
  const people = selectPeople(f);
  return {
    total: people.length,
    withPhone: people.filter((p) => p.phone).length,
    shown: Math.min(PREVIEW_ROWS, people.length),
    columns: fields.map((k) => ({ key: k, label: label(k) })),
    rows: people.slice(0, PREVIEW_ROWS).map((p) => Object.fromEntries(fields.map((k) => [k, cellText(p, k)]))),
  };
}
