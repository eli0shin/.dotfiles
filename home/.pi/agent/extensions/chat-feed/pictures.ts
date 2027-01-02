import { getImageDimensions } from "@earendil-works/pi-tui";
import { getProcessor, type PixelImage, type Processor } from "../compact-activity/display-image.ts";

const MAX_PIXELS = 64_000_000; // Decoding takes four bytes a pixel, in Pi's own process.
const HEADER = 256 * 1024; // Sizes are at the start of the file, after a camera's own notes.

function typeOf(bytes: Uint8Array): string | undefined {
  const at = (start: number, text: string) => Buffer.from(bytes.subarray(start, start + text.length)).toString("latin1") === text;
  if (at(0, "\x89PNG")) return "image/png";
  if (at(0, "\xff\xd8")) return "image/jpeg";
  if (at(0, "GIF8")) return "image/gif";
  return at(0, "RIFF") && at(8, "WEBP") ? "image/webp" : undefined;
}

/** Whether the picture is shown on its side, by Pi's own reading of its orientation, tried on a picture of 2 by 1. */
function onItsSide(tools: Processor, bytes: Uint8Array): boolean {
  class Two {
    private w: number; private h: number;
    constructor(_pixels: Uint8Array, w: number, h: number) { this.w = w; this.h = h; }
    get_width() { return this.w; }
    get_height() { return this.h; }
    get_raw_pixels() { return new Uint8Array(8); }
  }
  const nothing = () => {};
  const shown = tools.orient({ PhotonImage: Two, fliph: nothing, flipv: nothing } as never, new Two(new Uint8Array(8), 2, 1) as never, bytes);
  return shown.get_width() === 1;
}

/** A picture's size in pixels, turned the way it's shown. Both 0 when it can't be read. */
export function pictureSize(data: string): { w: number; h: number } {
  const read = (part: string) => {
    const bytes = Buffer.from(part, "base64");
    const size = getImageDimensions(part, typeOf(bytes) ?? "");
    return size && size.widthPx > 0 && size.heightPx > 0 ? { bytes, size } : undefined;
  };
  try {
    const found = read(data.slice(0, HEADER)) ?? (data.length > HEADER ? read(data) : undefined);
    if (!found) return { w: 0, h: 0 };
    const { widthPx: w, heightPx: h } = found.size;
    const tools = getProcessor();
    return tools && onItsSide(tools, found.bytes) ? { w: h, h: w } : { w, h };
  } catch { return { w: 0, h: 0 }; }
}

/** Draws the see-through parts on white: a JPEG has none. */
function onWhite(tools: Processor, image: PixelImage): PixelImage {
  const pixels = image.get_raw_pixels();
  let solid = true;
  for (let at = 0; at < pixels.length; at += 4) {
    const alpha = pixels[at + 3];
    if (alpha === 255) continue;
    solid = false;
    for (let color = at; color < at + 3; color++) pixels[color] = Math.round((pixels[color] * alpha + 255 * (255 - alpha)) / 255);
    pixels[at + 3] = 255;
  }
  return solid ? image : new tools.photon.PhotonImage(pixels, image.get_width(), image.get_height());
}

/** A copy that fits in `w` by `h`, or undefined when none can be made. Pi's picture library isn't in every install. */
export function smallCopy(data: string, w: number, h: number, tools = getProcessor()): Buffer | undefined {
  if (!tools) return undefined;
  const made: PixelImage[] = [];
  const keep = (image: PixelImage) => { if (!made.includes(image)) made.push(image); return image; };
  try {
    const size = pictureSize(data);
    if (size.w * size.h > MAX_PIXELS) return undefined;
    const bytes = Buffer.from(data, "base64");
    const original = keep(tools.photon.PhotonImage.new_from_byteslice(bytes));
    const shown = keep(tools.orient(tools.photon, original, bytes));
    const [width, height] = [shown.get_width(), shown.get_height()];
    const scale = Math.min(1, w / width, h / height);
    const small = scale === 1 ? shown : keep(tools.photon.resize(shown, Math.max(1, Math.round(width * scale)),
      Math.max(1, Math.round(height * scale)), tools.photon.SamplingFilter.Lanczos3));
    const copy = Buffer.from((keep(onWhite(tools, small)) as PixelImage & { get_bytes_jpeg(quality: number): Uint8Array }).get_bytes_jpeg(70));
    // The original is as good as a copy when it's no bigger, and isn't lying on its side.
    return scale === 1 && shown === original && typeOf(bytes) && bytes.length <= copy.length ? bytes : copy;
  } catch { return undefined; } finally {
    for (const image of made) try { image.free(); } catch { /* A library that failed can't always free. */ }
  }
}
