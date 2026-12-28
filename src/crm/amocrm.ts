import { config } from "../config.js";
import { db } from "../db.js";
import { crmFailed, crmSent, dueForCrm, setCrmLead, type CrmRow } from "../store/crm.js";
import { getLead, type Lead } from "../store/leads.js";
import { phoneFor } from "../store/phones.js";

/**
 * amoCRM: a student who reaches «Передан менеджеру» becomes a deal there, once per student.
 *  - no contact with their number: a new contact and deal;
 *  - a contact without an open deal: a new deal on that contact;
 *  - an open deal: nothing new, only a note on it.
 * The note holds what is known about the student and the whole conversation.
 */
const TIMEOUT_MS = 20_000;
const GAP_MS = 200; // amoCRM allows 7 requests a second
const MAX_DEALS_CHECKED = 30;
const NOTE_CHARS = 8000; // amoCRM states no limit; long conversations go out as several notes
const CLOSED = new Set([142, 143]); // won and lost, the same ids in every pipeline

interface Contact {
  id: number;
  custom_fields_values?: { field_code?: string; values?: { value?: unknown }[] }[] | null;
  _embedded?: { leads?: { id: number }[] };
}
interface Deal {
  id: number;
  status_id: number;
  pipeline_id: number;
  is_deleted?: boolean;
}

async function amo<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T | undefined> {
  await new Promise((r) => setTimeout(r, GAP_MS));
  const res = await fetch(`${config.AMOCRM_URL}/api/v4/${path}`, {
    method,
    headers: { Authorization: `Bearer ${config.AMOCRM_TOKEN}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (res.status === 204) return undefined; // nothing found
  const text = await res.text();
  if (!res.ok) throw new Error(`amoCRM ${method} ${path.split("?")[0]}: ${res.status} ${text.slice(0, 300)}`);
  return JSON.parse(text) as T;
}

/** Numbers are compared by the last 10 digits: "8 701…", "+7 701…" and "7701…" are the same person. */
const tail = (phone: unknown) => String(phone ?? "").replace(/\D/g, "").slice(-10);

async function findContacts(phone: string): Promise<Contact[]> {
  const found = await amo<{ _embedded: { contacts: Contact[] } }>("GET", `contacts?query=${tail(phone)}&with=leads&limit=50`);
  // The search looks in every field, so check that it really is their number.
  return (found?._embedded.contacts ?? []).filter((c) =>
    c.custom_fields_values?.some((f) => f.field_code === "PHONE" && f.values?.some((v) => tail(v.value) === tail(phone))),
  );
}

/** The contacts' open deal: one in our pipeline if there is one, else the newest. */
async function findOpenDeal(contacts: Contact[]): Promise<Deal | undefined> {
  const ids = [...new Set(contacts.flatMap((c) => c._embedded?.leads ?? []).map((l) => l.id))].sort((a, b) => b - a);
  let other: Deal | undefined;
  for (const id of ids.slice(0, MAX_DEALS_CHECKED)) {
    const deal = await amo<Deal>("GET", `leads/${id}`);
    if (!deal || deal.is_deleted || CLOSED.has(deal.status_id)) continue;
    if (deal.pipeline_id === config.AMOCRM_PIPELINE_ID) return deal;
    other ??= deal;
  }
  return other;
}

/** The stage new deals land in; if it was deleted in amoCRM, the pipeline's first working stage. */
async function newDealStatus(): Promise<number> {
  const p = await amo<{ _embedded: { statuses: { id: number; sort: number; type: number }[] } }>("GET", `leads/pipelines/${config.AMOCRM_PIPELINE_ID}`);
  const stages = (p?._embedded.statuses ?? [])
    .filter((s) => s.type !== 1 && !CLOSED.has(s.id)) // type 1 = «Неразобранное»
    .sort((a, b) => a.sort - b.sort);
  const stage = stages.find((s) => s.id === config.AMOCRM_STATUS_ID) ?? stages[0];
  if (!stage) throw new Error(`amoCRM: no stages in pipeline ${config.AMOCRM_PIPELINE_ID}`);
  return stage.id;
}

const studentName = (lead: Lead | undefined, phone: string | undefined) => lead?.name || lead?.whatsappName || (phone ? `+${phone}` : "Аты белгісіз");

/** Finds or opens the student's deal; returns its id. */
async function dealFor(lead: Lead | undefined, phone: string | undefined): Promise<number> {
  const contacts = phone ? await findContacts(phone) : [];
  const open = await findOpenDeal(contacts);
  if (open) return open.id;
  const name = studentName(lead, phone);
  const deal = {
    name: `WhatsApp бот: ${name}`,
    pipeline_id: config.AMOCRM_PIPELINE_ID,
    status_id: await newDealStatus(),
    tags_to_add: [{ name: config.AMOCRM_TAG }],
  };
  if (contacts[0]) {
    const r = await amo<{ _embedded: { leads: { id: number }[] } }>("POST", "leads", [{ ...deal, _embedded: { contacts: [{ id: contacts[0].id }] } }]);
    return r!._embedded.leads[0]!.id;
  }
  const contact = {
    first_name: name,
    ...(phone ? { custom_fields_values: [{ field_code: "PHONE", values: [{ value: `+${phone}`, enum_code: "WORK" }] }] } : {}),
  };
  const r = await amo<{ id: number }[]>("POST", "leads/complex", [{ ...deal, _embedded: { contacts: [contact] } }]);
  return r![0]!.id;
}

const WHO = { in: "Оқушы", out: "Бот", manual: "Менеджер" };

/** What is known about the student, the link to the chat and the whole conversation, cut into notes. */
export function crmNotes(chatId: string, lead: Lead | undefined, phone: string | undefined): string[] {
  const facts = [
    ["Аты", lead?.name || lead?.whatsappName],
    ["Нөмірі", phone && `+${phone}`],
    ["Ата-ана нөмірі", lead?.parentPhone],
    ["Сыныбы", lead?.grade],
    ["Пәндері", lead?.subjects],
    ["Мамандығы", lead?.specialty],
    ["Тест балы", lead?.testResult],
    ["Чат", config.DOMAIN && `https://${config.DOMAIN}/admin/chats/${encodeURIComponent(chatId).replace(/%40/g, "@")}`],
  ].map(([k, v]) => `${k}: ${v || "—"}`);
  const messages = db.prepare("SELECT direction, text, created_at FROM messages WHERE chat_id = ? ORDER BY id").all(chatId) as unknown as {
    direction: keyof typeof WHO;
    text: string;
    created_at: string;
  }[];
  const lines = messages.map((m) => {
    const t = new Date(Date.parse(m.created_at) + config.TZ_OFFSET_HOURS * 3_600_000).toISOString(); // local time
    return `[${t.slice(8, 10)}.${t.slice(5, 7)} ${t.slice(11, 16)}] ${WHO[m.direction]}: ${m.text}`;
  });
  const notes = [`WhatsApp бот\n${facts.join("\n")}\n\nХат алмасу:`];
  for (const line of lines) {
    for (let rest = line; rest; rest = rest.slice(NOTE_CHARS)) {
      const piece = rest.slice(0, NOTE_CHARS);
      if (notes.at(-1)!.length + piece.length > NOTE_CHARS) notes.push(`Хат алмасу (жалғасы ${notes.length + 1}):`);
      notes[notes.length - 1] += `\n${piece}`;
    }
  }
  return notes;
}

async function send(row: CrmRow): Promise<void> {
  const lead = getLead(row.chat_id);
  const phone = phoneFor(row.chat_id);
  const dealId = row.lead_id ?? (await dealFor(lead, phone));
  if (!row.lead_id) setCrmLead(row.chat_id, dealId);
  const notes = crmNotes(row.chat_id, lead, phone).map((text) => ({ note_type: "common", params: { text } }));
  await amo("POST", `leads/${dealId}/notes`, notes);
  crmSent(row.chat_id);
  console.log(`[amocrm] ${row.chat_id} is in deal ${dealId}`);
}

let running = false;
let warned = false;

/** Sends the students who are due, one after another. `alert` tells the managers once when amoCRM stops accepting them. */
export async function syncCrm(alert: (text: string) => Promise<void>): Promise<void> {
  if (running) return;
  running = true;
  try {
    for (const row of dueForCrm()) {
      try {
        await send(row);
        warned = false;
      } catch (err) {
        const message = (err as Error).message;
        console.error(`[amocrm] ${row.chat_id} not sent (attempt ${row.attempts + 1}):`, message);
        crmFailed(row, message);
        if (row.attempts + 1 >= 3 && !warned) {
          warned = true;
          await alert("amoCRM не принимает учеников от бота. Они ждут в очереди, бот пробует снова. Проверьте токен amoCRM.");
        }
      }
    }
  } finally {
    running = false;
  }
}
