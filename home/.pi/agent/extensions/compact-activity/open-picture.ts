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

/** The original pictures of one Pi session, as files Horde can read. */
export class PictureFiles {
  private folder?: string;
  private names = new WeakMap<Image, string>();
  private terminal: string;
  private label: Label;

  constructor(terminal: string, label: Label = hcLabel) {
    this.terminal = terminal;
    this.label = label;
  }

  private name(image: Image): string | undefined {
    const known = this.names.get(image);
    if (known) return known;
    const state = imageState(image);
    if (!state) return undefined;
    const name = `${createHash("sha256").update(state.base64Data).digest("hex").slice(0, 32)}.${EXTENSIONS[state.mimeType] ?? "img"}`;
    this.names.set(image, name);
    return name;
  }

  private async write(folder: string, image: Image): Promise<string | undefined> {
    const name = this.name(image);
    if (!name) return undefined;
    const path = join(folder, name);
    // The system clears old temporary files, also under a session that is still open.
    const there = await access(path).then(() => true, () => false);
    if (!there) await writeFile(path, Buffer.from(imageState(image)!.base64Data, "base64"), { mode: 0o600 });
    return path;
  }

  /** Asks Horde to show `clicked`, with `all` of the transcript's pictures before and after it. */
  async open(clicked: Image, all: readonly Image[]): Promise<void> {
    const folder = this.folder ??= mkdtempSync(join(tmpdir(), "pi-pictures-"));
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const pictures: string[] = [];
    let at = 0;
    for (const image of all.includes(clicked) ? all : [clicked]) {
      const path = await this.write(folder, image);
      if (!path) continue;
      if (image === clicked) at = pictures.length;
      pictures.push(path);
    }
    if (!pictures.length) return;
    const nonce = randomBytes(8).toString("hex");
    const list = join(folder, `${nonce}.json`);
    await writeFile(list, JSON.stringify({ pictures, at }), { mode: 0o600 });
    await this.label(this.terminal, `${LABEL}=${nonce} ${list}`);
  }

  /** At once, because Pi exits right after a session ends. */
  remove(): void {
    if (this.folder) rmSync(this.folder, { recursive: true, force: true });
    this.folder = undefined;
  }
}
