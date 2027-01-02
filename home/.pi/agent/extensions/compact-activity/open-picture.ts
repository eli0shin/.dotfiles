import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { access, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Component, Image, TuiMouseEvent } from "@earendil-works/pi-tui";
import { imageState } from "./display-image.ts";

// Clicking a picture opens the original over Horde, on the device he clicked on. Pi writes the session's own bytes to a
// private folder on its machine, with a list of every picture in the transcript, and names the list in a label. The
// Horde window that owns the terminal reads both from this machine (Horde's docs/cli.md, "Opening pictures where you
// are"). An older Horde, or another terminal, ignores the label.

export const LABEL = "herdr.open_picture";

const EXTENSIONS: Record<string, string> = {
  "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp",
};

let open: ((image: Image) => void) | undefined;

/** What a click on a picture does, until the returned function is called. */
export function onPictureClick(handler: (image: Image) => void): () => void {
  open = handler;
  return () => { if (open === handler) open = undefined; };
}

/** Opens `image` for a click on the `columns` it covers, not on the blank space beside it. */
export function clickPicture(image: Image, event: TuiMouseEvent, columns: number): ReturnType<NonNullable<Component["handleMouse"]>> {
  if (!open || event.type !== "click" || event.button !== "left" || event.x < 0 || event.x >= columns) return undefined;
  open(image);
  return { handled: true };
}

type Label = (terminal: string, label: string) => Promise<unknown>;
const hcLabel: Label = (terminal, label) => promisify(execFile)("hc", ["label", terminal, label], { timeout: 5000 });

export type Original = { data: string; mimeType: string };

/** Original pictures as files Horde can read, in one private folder, each written once. */
export class OriginalFiles {
  private folder?: string;
  private names = new WeakMap<object, string>();
  private makeFolder: () => string;

  constructor(makeFolder: () => string) { this.makeFolder = makeFolder; }

  private name(key: object, { data, mimeType }: Original): string {
    let name = this.names.get(key);
    if (!name) {
      name = `${createHash("sha256").update(data).digest("hex").slice(0, 32)}.${EXTENSIONS[mimeType] ?? "img"}`;
      this.names.set(key, name);
    }
    return name;
  }

  /** Writes `pictures` and the list that names them, to be opened at the one numbered `at`. `key` outlives the call. */
  async list(pictures: readonly (Original & { key: object })[], at: number): Promise<{ nonce: string; path: string }> {
    const folder = this.folder ??= this.makeFolder();
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const paths: string[] = [];
    for (const picture of pictures) {
      const path = join(folder, this.name(picture.key, picture));
      // The system clears old temporary files, also under a session that is still open.
      const there = await access(path).then(() => true, () => false);
      if (!there) await writeFile(path, Buffer.from(picture.data, "base64"), { mode: 0o600 });
      paths.push(path);
    }
    const nonce = randomBytes(8).toString("hex");
    const path = join(folder, `${nonce}.json`);
    await writeFile(path, JSON.stringify({ pictures: paths, at }), { mode: 0o600 });
    return { nonce, path };
  }

  /** At once, because Pi exits right after a session ends. */
  remove(): void {
    if (this.folder) rmSync(this.folder, { recursive: true, force: true });
    this.folder = undefined;
  }
}

/** The original pictures of one Pi session, opened by a click on them in its terminal. */
export class PictureFiles {
  private files = new OriginalFiles(() => mkdtempSync(join(tmpdir(), "pi-pictures-")));
  private terminal: string;
  private label: Label;

  constructor(terminal: string, label: Label = hcLabel) {
    this.terminal = terminal;
    this.label = label;
  }

  /** Asks Horde to show `clicked`, with `all` of the transcript's pictures before and after it. */
  async open(clicked: Image, all: readonly Image[]): Promise<void> {
    const pictures = (all.includes(clicked) ? all : [clicked]).flatMap((image) => {
      const state = imageState(image);
      return state ? [{ key: image, data: state.base64Data, mimeType: state.mimeType }] : [];
    });
    if (!pictures.length) return;
    const at = Math.max(0, pictures.findIndex((picture) => picture.key === clicked));
    const { nonce, path } = await this.files.list(pictures, at);
    await this.label(this.terminal, `${LABEL}=${nonce} ${path}`);
  }

  remove(): void { this.files.remove(); }
}
