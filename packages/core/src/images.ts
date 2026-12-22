import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { ImagePart, Message, ModelInfo } from "@venicode/venice";
import { resolvePath } from "./tools/paths.js";
import { addNote } from "./notes.js";

/** A picture goes along with every request after it, so size matters. */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/** Told from the bytes: a wrong file name should not reach the model as a broken picture. */
export function asImage(name: string, bytes: Uint8Array): ImagePart {
  const starts = (at: number, ...expected: number[]): boolean => expected.every((b, i) => bytes[at + i] === b);
  const mediaType = starts(0, 0x89, 0x50, 0x4e, 0x47)
    ? "image/png"
    : starts(0, 0xff, 0xd8, 0xff)
      ? "image/jpeg"
      : starts(0, 0x52, 0x49, 0x46, 0x46) && starts(8, 0x57, 0x45, 0x42, 0x50)
        ? "image/webp"
        : null;
  if (!mediaType) throw new Error(`${name} is not a PNG, JPEG or WebP picture.`);
  if (bytes.length > MAX_IMAGE_BYTES) {
    throw new Error(`${name} is larger than ${MAX_IMAGE_BYTES / 1024 / 1024} MB. Make it smaller first.`);
  }
  return { name, mediaType, data: Buffer.from(bytes).toString("base64") };
}

/** Read a picture the user named. Accepts a path as a terminal pastes one: quoted or escaped. */
export async function loadImage(typed: string, cwd: string): Promise<ImagePart> {
  const quoted = /^(["'])(.*)\1$/.exec(typed.trim());
  let path = quoted ? quoted[2]! : typed.trim();
  if (!quoted && process.platform !== "win32") path = path.replace(/\\(.)/g, "$1");
  if (/^~[\\/]/.test(path)) path = join(homedir(), path.slice(2));
  const abs = resolvePath(cwd, path);
  const size = await stat(abs).then((s) => (s.isFile() ? s.size : null), () => null);
  if (size === null) throw new Error(`There is no file at ${path}.`);
  // Before reading: this may be a video of many gigabytes.
  if (size > MAX_IMAGE_BYTES) throw new Error(`${basename(path)} is larger than ${MAX_IMAGE_BYTES / 1024 / 1024} MB. Make it smaller first.`);
  return asImage(basename(path), await readFile(abs));
}

/** Why `model` cannot be sent this many pictures at once. Null when it can. */
export function imageProblem(model: ModelInfo | undefined, count: number): string | null {
  if (count === 0) return null;
  const limit = model?.maxImages ?? 0;
  if (limit === 0) return `${model?.id ?? "This model"} cannot look at pictures.`;
  return count > limit ? `${model!.id} takes at most ${limit} ${limit === 1 ? "picture" : "pictures"} at a time.` : null;
}

/** Keep the newest `limit` pictures; in place of the others, say that they were there. */
export function withinImageLimit(messages: Message[], limit: number): Message[] {
  let left = limit;
  const out = [...messages];
  for (let i = out.length - 1; i >= 0; i--) {
    const { images = [], ...message } = out[i]!;
    const kept = left > 0 ? images.slice(-left) : [];
    left -= kept.length;
    if (kept.length === images.length) continue;
    const gone = images.slice(0, images.length - kept.length).map((image) => image.name).join(", ");
    out[i] = {
      ...message,
      content: addNote(message.content ?? "", `No longer attached: ${gone}`),
      ...(kept.length > 0 ? { images: kept } : {}),
    };
  }
  return out;
}
