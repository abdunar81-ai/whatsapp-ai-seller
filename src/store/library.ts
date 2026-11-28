import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { db, now } from "../db.js";
import { MEDIA_DIR } from "../media.js";

// Images and PDFs the bot can send to customers (uploaded in the panel). Files live in data/media
// with a "lib-" prefix, so sent copies show in the chat view like customers' photos.

db.exec(`
CREATE TABLE IF NOT EXISTS library (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  file TEXT NOT NULL,
  mimetype TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`);

export interface LibraryItem {
  id: number;
  name: string;
  description: string;
  file: string;
  mimetype: string;
  created_at: string;
}

export const LIBRARY_TYPES: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "application/pdf": "pdf",
};
export const MAX_LIBRARY_BYTES = 10 * 1024 * 1024;

const cleanName = (s: string) => s.replace(/[\[\]\n\r]/g, " ").replace(/\s+/g, " ").trim();

export function listLibrary(): LibraryItem[] {
  return db.prepare("SELECT * FROM library ORDER BY name").all() as unknown as LibraryItem[];
}

/** Case-insensitive for Kazakh and Russian too (SQLite's NOCASE only covers Latin letters). */
export function findLibrary(name: string): LibraryItem | undefined {
  const key = cleanName(name).toLocaleLowerCase("ru");
  return listLibrary().find((i) => i.name.toLocaleLowerCase("ru") === key);
}

export function addToLibrary(name: string, description: string, data: Buffer, mimetype: string): LibraryItem {
  const ext = LIBRARY_TYPES[mimetype];
  if (!ext) throw new Error("Можно загрузить JPG, PNG, WEBP или PDF");
  if (data.length > MAX_LIBRARY_BYTES) throw new Error("Файл больше 10 МБ");
  const n = cleanName(name);
  if (!n) throw new Error("Укажите название");
  if (findLibrary(n)) throw new Error("Файл с таким названием уже есть");
  mkdirSync(MEDIA_DIR, { recursive: true });
  const file = `lib-${randomUUID()}.${ext}`;
  writeFileSync(join(MEDIA_DIR, file), data);
  const r = db
    .prepare("INSERT INTO library (name, description, file, mimetype, created_at) VALUES (?, ?, ?, ?, ?)")
    .run(n, description.trim(), file, mimetype, now());
  return db.prepare("SELECT * FROM library WHERE id = ?").get(Number(r.lastInsertRowid)) as unknown as LibraryItem;
}

export function updateLibrary(id: number, name: string, description: string): void {
  const n = cleanName(name);
  if (!n) throw new Error("Укажите название");
  const other = findLibrary(n);
  if (other && other.id !== id) throw new Error("Файл с таким названием уже есть");
  db.prepare("UPDATE library SET name = ?, description = ? WHERE id = ?").run(n, description.trim(), id);
}

export function deleteLibrary(id: number): void {
  const item = db.prepare("SELECT * FROM library WHERE id = ?").get(id) as LibraryItem | undefined;
  if (!item) return;
  db.prepare("DELETE FROM library WHERE id = ?").run(id);
  const file = join(MEDIA_DIR, item.file);
  if (existsSync(file)) rmSync(file);
}

/** For the system prompt: one line per file. */
export function libraryText(): string {
  return listLibrary()
    .map((i) => `- ${i.name}${i.mimetype === "application/pdf" ? " (PDF)" : ""}${i.description ? `: ${i.description}` : ""}`)
    .join("\n");
}
