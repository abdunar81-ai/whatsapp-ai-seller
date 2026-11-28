import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

// Photos students send (e.g. test-result screenshots), kept for 60 days.
export const MEDIA_DIR = "data/media";
const KEEP_DAYS = 60;
/** Claude accepts images up to 5 MB. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

const EXT: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
const TYPE: Record<string, string> = { jpg: "image/jpeg", png: "image/png", webp: "image/webp" };

export function saveImage(data: Buffer, mimetype: string): string {
  const ext = EXT[mimetype.split(";")[0]!.trim()] ?? "jpg";
  mkdirSync(MEDIA_DIR, { recursive: true });
  const name = `${new Date().toISOString().slice(0, 10)}-${randomUUID()}.${ext}`;
  writeFileSync(join(MEDIA_DIR, name), data);
  return name;
}

/** A saved image, or undefined if the name is not a plain file in data/media. */
export function readImage(name: string): { data: Buffer; mimetype: "image/jpeg" | "image/png" | "image/webp" } | undefined {
  if (!/^[\w-]+\.(jpg|png|webp)$/.test(name)) return undefined;
  const file = join(MEDIA_DIR, name);
  if (!existsSync(file)) return undefined;
  const mimetype = TYPE[name.split(".").pop()!] as "image/jpeg" | "image/png" | "image/webp";
  return { data: readFileSync(file), mimetype };
}

export function pruneOldMedia(): void {
  if (!existsSync(MEDIA_DIR)) return;
  const cutoff = Date.now() - KEEP_DAYS * 24 * 3600_000;
  for (const f of readdirSync(MEDIA_DIR)) {
    const file = join(MEDIA_DIR, f);
    if (statSync(file).mtimeMs < cutoff) rmSync(file);
  }
}
