# WhatsApp AI Seller

A WhatsApp sales bot for **GLUCOSE** (ҰБТ prep courses) with its own server. Students write to the WhatsApp number; **Claude** (Anthropic API) answers as the sales manager, following the sales script in `data/script.md`: greets, asks name/subjects/grade, finds out their goals, presents the course and price, and closes on payment or a parent call. Every lead and conversation is saved, and everything is managed from a web admin panel.

## How it works

```
WhatsApp customer ──► WhatsApp connector (Baileys or WAHA) ──► Express server ──► Claude (tool use)
                                                                                    ├─ save_lead
                                                                                    ├─ ask_manager
                                                                                    └─ request_human
```

- **Voice notes** are transcribed by a local Whisper (`small`) container (Kazakh + Russian), then answered like text.
- `src/whatsapp/waha.ts` – **default.** A [WAHA](https://waha.devlike.pro) container holds the WhatsApp session (NOWEB engine, no browser) and posts messages to `/webhooks/waha`.
- `src/whatsapp/baileys.ts` – alternative: runs WhatsApp Web inside the Node process (session saved in `auth/`).
- `data/script.md` – **the sales script and course facts** (Kazakh). Edit it to change what the bot says, then restart the bot.
- `src/ai/seller.ts` – the seller: instructions around the script, tools, and per-chat conversation memory.
- `src/store/*` + `src/db.ts` – SQLite database `data/bot.db`: chats and messages, leads, Claude usage/cost, settings.
- `src/admin/*` + `public/admin/` – the **admin panel**.

## Admin panel

`https://glucose.kzboard.online/admin` (set `DOMAIN`, `ADMIN_PASSWORD` and `SESSION_SECRET` in `.env`):

- **Overview** – messages, conversations, leads, funnel by stage, Claude cost (today / 7 / 30 days), 14-day chart.
- **Export (Выгрузка)** – the tab after Chats: the customers' numbers as a sheet, and as files. **Filters** (stage, AI label, a date range on the first message / last message / lead update, search by name or number, "only with a phone number", "has parent's phone", "has a test result") choose who; a checklist of **fields** (number, name, stage, AI labels, grade, subjects, test result, parent's phone, dates, message count… with presets *Only numbers / Basic / All*) chooses the columns; the table below is exactly what goes into the file, and your field choice is remembered in the browser. **Download** as CSV, Excel (.xlsx: numbers stay text, header frozen, filter on), JSON, contacts (.vcf, to import into a phone: name + number, the other fields in the note) or a plain list of numbers (.txt), or copy the numbers. The phone comes from the chat id; chats WhatsApp hides behind an internal id (`@lid`) have no number, so "only with a phone number" is on by default. Text from customers can't run as an Excel formula, and the .xlsx is written by `src/admin/export.ts` itself (no extra package). API: `GET /admin/api/export/{meta,preview,download}`, all behind the login.
- **Calendar** – a month view: per day, how many people wrote, how many were new, and a bar of their leads' stages (each stage its own colour). A day opens on the right in two tabs: **Statistics**, every test status and stage even when zero, each with its people and their messages that day — wrote only once; got the test with no result; result came from the test page by itself; result sent by the student (screenshot/text) — every stage; **Clients**, who wrote, with tags, that day's messages by person (client / bot / manager) and a link to the chat (the chosen tab stays from day to day). Drag the divider between the calendar and the day to change their widths (remembered in the browser; double click resets). Everything is as it is now (stage changes are not kept with dates).
- **AI labels** – besides the fixed stages, the AI gives each lead short labels from what the customer says ("Другие предметы", "Младший класс", "Родитель пишет"…) through `save_lead` (`tags` / `removeTags`). It sees the labels already in use with every message and reuses them, so one thing keeps one spelling; new labels appear by themselves. They show in the Calendar (Statistics → «Метки ИИ», every label even when zero; chips under Clients), in the chat header, in Leads (column and filter) and in the CSV. Old chats get labels only once they write again.
- **Chats** – every conversation; take over a chat (pauses the bot there), write as the manager, reset the bot's memory.
  - The bot never goes quiet by itself. When a customer sends "+" (or asks for a person), the manager gets one alert and the bot keeps answering. Messages a manager sends from the phone or the panel go into the history, and the bot keeps replying after them.
  - Only the panel's Pause button stops the bot in a chat; a customer writing in a paused chat triggers an alert to the manager (at most every 15 minutes).
  - Photos and PDFs are read by the AI (test-result screenshots) and shown in the chat.
  - Test results arrive by themselves: the online test pages (repo `glucoseonline/glucose-tests1`) post each finished result to `/api/test-result` (see [docs/test-results-api.md](docs/test-results-api.md)) as well as to the Telegram bot. The result lands in the chat marked 📊, goes into the lead, and the bot answers at once. Students are matched by the personal code in their test link (write links in the script as `...html?ref={ref}`; the bot fills in `{ref}`), or by phone number for students still waiting to send a result.
  - Test reminders: a student who got the test link (stage "Отправлен тест") and went quiet without sending a result gets "have you finished the test?" after about 7 hours, and "why did you stop?" a day later if there is still no result. Students quiet for 1–14 days who never got the first one get only the second. At most two, one reminder every 5 minutes across all chats, never 22:00–09:00 Kazakhstan time; the wording is the script's "Тест аяқталмаса — еске салу" section.
  - One customer at a time: replies and reminders for the whole number wait in one line, with a random 3–7 s pause after anything was sent, so WhatsApp never sees the number writing to many chats at once (a reply stuck for 4 minutes lets the next customer go).
  - If WhatsApp drops and WAHA gives up (session FAILED), the bot restarts the session itself within a minute, then after 2, 5, 10, 15 and every 30 minutes. Once back, it answers what was missed and tells the manager how long it was down.
  - Every 5 minutes the bot answers customers whose last message (in the past 24 hours) got no reply, e.g. after a restart or a WhatsApp outage. A reply that fails is retried twice before the manager is alerted.
- **Leads** – everything the bot collected, change stages, export CSV for Excel.
- **Questions** – questions the script doesn't cover. The bot asks the managers (WhatsApp alert to the manager number, or the store number's own "You" chat) instead of guessing; answer in the panel and tick "add to knowledge base" so the bot answers it itself next time. The knowledge base is editable here too.
- **Script map («Схема»)** – Настройка бота → Схема: the script as cards and arrows instead of one text. Cards are sent word for word; the AI only picks the arrow that matches the student's answer, answers side questions and fills in the lead. Saved in `data/flow.json` (earlier versions in `data/flow-history`); the first map is `src/flow/default.ts`. The text script stays in charge until «Включить схему для учеников» is pressed, and can be switched back at any time. An arrow taken without waiting for an answer can have a pause in minutes and seconds (1 second to 180 minutes); the waiting card is kept in the database, and a student who writes meanwhile is answered first.
- **Bot tuning** – edit the sales script, reply depth (effort), Kaspi link, alert number; a **test chat** to try the bot without touching real customers.
- **WhatsApp** – connection status, **QR code** to link the store number, or a pairing code, unlink/restart.
- **Server** – uptime, CPU, memory, disk, live logs, restart the bot.
- The **Bot on** switch in the header stops all automatic replies at once.

Pick the connector with `WHATSAPP_PROVIDER=waha|baileys` (default `waha`).

## amoCRM

With `AMOCRM_TOKEN` in `.env`, a student who reaches the stage «Передан менеджеру» goes to amoCRM about a minute
later, once per student: a new contact and deal, a new deal on an existing contact, or a note on a deal that is
already open. The note holds what the student told the bot, the link to the chat and the whole conversation.
If amoCRM is unavailable, students wait in a queue (table `crm`) and are sent later. Account, pipeline,
stage and tag: `src/config.ts`. Code: `src/crm/amocrm.ts`.

## Run on the server (Docker + WAHA)

```bash
cp .env.example .env      # add ANTHROPIC_API_KEY, WAHA_API_KEY, store details
docker compose up -d --build
```

Link the WhatsApp number once:

1. Open `https://<DOMAIN>/admin` → **WhatsApp** → **Connect / show QR**.
2. Scan the QR from the store phone (WhatsApp → Settings → Linked devices → Link a device), or use the pairing code option.

The login is saved in `waha-sessions/`, so restarts don't need a new scan. Check the bot with `docker compose logs -f bot`.

Edit the script, payment link and alert number in the admin panel (**Bot tuning**). `data/` on the server holds the live script and the database; deploys never overwrite it. Customers can send `/reset` to start over.

Both ports are bound to `127.0.0.1`, so nothing is exposed to the internet. Never commit `waha-sessions/` or `auth/`: they are a logged-in WhatsApp session.

## Automatic deploys (GitHub Actions)

Every push to `main` runs `.github/workflows/deploy.yml`: type-check and build, then upload the code to the server over SSH and run `docker compose up -d --build`. The server's `.env`, `waha-sessions/` and `data/` (database + live script) are never touched.

One-time setup:

1. **Deploy key** (on your Mac):
   ```bash
   ssh-keygen -t ed25519 -f ~/.ssh/glucose_deploy -N "" -C "github-actions-deploy"
   ssh-copy-id -i ~/.ssh/glucose_deploy.pub USER@SERVER_IP
   ssh-keyscan SERVER_IP
   ```
2. **Server**: install Docker (`curl -fsSL https://get.docker.com | sudo sh`), then create `~/whatsapp-ai-seller/.env` from `.env.example`.
3. **GitHub repo secrets** (Settings → Secrets and variables → Actions):
   | Secret | Value |
   |---|---|
   | `SSH_HOST` | server IP |
   | `SSH_USER` | SSH user, e.g. `root` |
   | `SSH_PRIVATE_KEY` | contents of `~/.ssh/glucose_deploy` (the file **without** `.pub`) |
   | `SSH_KNOWN_HOSTS` | output of `ssh-keyscan SERVER_IP` |

## Local development

```bash
docker compose up -d waha   # WAHA only; set its webhook to your machine or run the bot in Docker too
npm install
npm run dev
```

> ⚠️ WAHA and Baileys use the unofficial WhatsApp Web protocol. WhatsApp may ban numbers that look like spam bots. Use a dedicated number, reply only to people who message you first, and avoid bulk messaging.

## Next steps

- Move conversations/orders to a database (SQLite/Postgres) — memory is in-process today and resets on restart.
- Handle images (Claude can read images).
- Admin dashboard for orders and live takeover of chats.
