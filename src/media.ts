import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

// Photos and PDFs students send (e.g. test-result screenshots), kept for 60 days.
export const MEDIA_DIR = "data/media";
const KEEP_DAYS = 60;
/** Claude accepts images up to 5 MB; PDFs may be larger. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_PDF_BYTES = 20 * 1024 * 1024;

export type ImageType = "image/jpeg" | "image/png" | "image/gif" | "image/webp";

const EXT: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
  "application/pdf": "pdf",
};
const TYPE: Record<string, string> = Object.fromEntries(Object.entries(EXT).map(([t, e]) => [e, t]));

export const maxBytesFor = (mimetype: string) => (mimetype === "application/pdf" ? MAX_PDF_BYTES : MAX_IMAGE_BYTES);

export function saveMedia(data: Buffer, mimetype: string): string {
  const ext = EXT[mimetype.split(";")[0]!.trim()] ?? "bin";
  mkdirSync(MEDIA_DIR, { recursive: true });
  const name = `${new Date().toISOString().slice(0, 10)}-${randomUUID()}.${ext}`;
  writeFileSync(join(MEDIA_DIR, name), data);
  return name;
}

/** A saved file, or undefined if the name is not a plain file in data/media. */
export function readMedia(name: string): { data: Buffer; mimetype: string } | undefined {
  const m = /^[\w-]+\.(jpg|png|gif|webp|pdf)$/.exec(name);
  if (!m) return undefined;
  const file = join(MEDIA_DIR, name);
  if (!existsSync(file)) return undefined;
  return { data: readFileSync(file), mimetype: TYPE[m[1]!]! };
}

/** A saved photo (not a PDF), to attach to a Claude request. */
export function readImage(name: string): { data: Buffer; mimetype: ImageType } | undefined {
  const f = readMedia(name);
  return f && f.mimetype.startsWith("image/") ? { data: f.data, mimetype: f.mimetype as ImageType } : undefined;
}

export function pruneOldMedia(): void {
  if (!existsSync(MEDIA_DIR)) return;
  const cutoff = Date.now() - KEEP_DAYS * 24 * 3600_000;
  for (const f of readdirSync(MEDIA_DIR)) {
    if (f.startsWith("lib-")) continue; // the bot's image library (deleted in the panel)
    const file = join(MEDIA_DIR, f);
    if (statSync(file).mtimeMs < cutoff) rmSync(file);
  }
}
