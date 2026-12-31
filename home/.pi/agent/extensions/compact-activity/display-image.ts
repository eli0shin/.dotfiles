import { createRequire } from "node:module";
import { join } from "node:path";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import { Image, getCapabilities, getCellDimensions, type Component, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { clickPicture } from "./open-picture.ts";

export type PixelImage = {
  get_width(): number;
  get_height(): number;
  get_raw_pixels(): Uint8Array;
  get_bytes(): Uint8Array;
  free(): void;
};
type Photon = {
  PhotonImage: {
    new(pixels: Uint8Array, width: number, height: number): PixelImage;
    new_from_byteslice(bytes: Uint8Array): PixelImage;
  };
  resize(image: PixelImage, width: number, height: number, filter: number): PixelImage;
  SamplingFilter: { Lanczos3: number };
};
export type Processor = {
  photon: Photon;
  orient(photon: Photon, image: PixelImage, bytes: Uint8Array): PixelImage;
};
let processor: Processor | null | undefined;
export function getProcessor(): Processor | undefined {
  if (processor === undefined) {
    try {
      // Reuse Pi 1.4's own image dependency and orientation handling; no external
      // programs or second image-processing dependency are needed.
      const require = createRequire(join(getPackageDir(), "package.json"));
      processor = { photon: require("@silvia-odwyer/photon-node"),
        orient: require("./dist/utils/exif-orientation.js").applyExifOrientation };
    } catch { processor = null; }
  }
  return processor ?? undefined;
}

// Native Pi Image metadata. Originals stay untouched: the model's image data
// lives in the session, and these components only feed the terminal.
export type ImageState = {
  base64Data: string;
  mimeType: string;
  pngData?: string;
  theme: ConstructorParameters<typeof Image>[2];
  dimensions: { widthPx: number; heightPx: number };
  options: { maxWidthCells?: number; maxHeightCells?: number; filename?: string };
};
export type Dimensions = ImageState["dimensions"];

export function imageState(image: Image): ImageState | undefined {
  const state = image as unknown as ImageState;
  return state.dimensions && state.options && typeof state.base64Data === "string" ? state : undefined;
}

/** Decode a Pi image with its EXIF orientation applied. The caller frees the result. */
export function decodeOriented(tools: Processor, state: ImageState): PixelImage {
  const bytes = Buffer.from(state.pngData ?? state.base64Data, "base64");
  const original = tools.photon.PhotonImage.new_from_byteslice(bytes);
  try {
    const oriented = tools.orient(tools.photon, original, bytes);
    if (oriented === original) return original;
    original.free();
    return oriented;
  } catch (error) { original.free(); throw error; }
}

// herdr-core drops a viewer's backlog past 4 MiB and repaints it without
// images, so one large kitty upload can leave a preview blank. Photographs
// compress poorly as PNG; when one exceeds this, send fewer pixels in the same
// cells. 1 MiB (about 1.4 MiB as base64) keeps most Retina-density screenshots
// and renders whole while a couple of images still fit the backlog together.
export const MAX_PNG_BYTES = 1024 * 1024;

/**
 * Pi asks for the cell size (CSI 16 t) once, at startup. herdr answers a
 * terminal that is not on screen yet (a background worker, a resumed tab) with
 * a 1x default, which would halve every image's pixels for the whole session.
 * herdr updates the size just before the resize that shows the pane, so ask
 * again on every resize; Pi's input handler applies the reply and re-renders.
 */
export function trackCellSize(tui: TUI): () => void {
  if (typeof tui.terminal?.write !== "function") return () => {};
  const query = () => {
    // A stopped TUI has handed the terminal to another program (an external editor).
    if (getCapabilities().images && !(tui as unknown as { stopped?: boolean }).stopped) tui.terminal.write("\x1b[16t");
  };
  query();
  process.stdout.on("resize", query);
  return () => { process.stdout.off("resize", query); };
}

export type EncodedPng = { data: string; widthPx: number; heightPx: number };

/** Encode `source` as a PNG of about `widthPx`×`heightPx`, smaller when needed to stay within MAX_PNG_BYTES. */
export function encodePng(tools: Processor, source: PixelImage, widthPx: number, heightPx: number): EncodedPng {
  let width = widthPx;
  let height = heightPx;
  for (let attempt = 0; ; attempt++) {
    const sized = width === source.get_width() && height === source.get_height()
      ? source
      : tools.photon.resize(source, width, height, tools.photon.SamplingFilter.Lanczos3);
    let bytes: Uint8Array;
    try { bytes = sized.get_bytes(); } finally { if (sized !== source) sized.free(); }
    if (bytes.length <= MAX_PNG_BYTES || attempt === 4 || (width === 1 && height === 1)) {
      return { data: Buffer.from(bytes).toString("base64"), widthPx: width, heightPx: height };
    }
    // PNG size tracks pixel count; aim a little under so one retry usually suffices.
    const scale = Math.sqrt(MAX_PNG_BYTES / bytes.length) * 0.95;
    width = Math.max(1, Math.floor(width * scale));
    height = Math.max(1, Math.floor(height * scale));
  }
}

/**
 * Wrap encoded pixels in a native Image limited to `columns`×`rows` cells. Kitty
 * crops by the transmitted pixel size, so it gets the real dimensions; iTerm2
 * sizes by width, so it gets the intended display dimensions to reserve the
 * same rows when the budget reduced the pixels.
 */
export function cellImage(png: EncodedPng, display: Dimensions, columns: number, rows: number,
  theme: ImageState["theme"], filename?: string): Image {
  const dimensions = getCapabilities().images === "kitty" ? { widthPx: png.widthPx, heightPx: png.heightPx } : display;
  return new Image(png.data, "image/png", theme, { maxWidthCells: columns, maxHeightCells: rows, filename }, dimensions);
}

function lessDistorted(upper: number, ideal: number): number {
  if (upper <= 1) return upper;
  const lower = upper - 1;
  return Math.max(lower / ideal, ideal / lower) < Math.max(upper / ideal, ideal / upper) ? lower : upper;
}

// Pi 1.4's renderImage cell box (terminal-image.js calculateImageCellSize,
// not exported), so a downscaled image occupies exactly the original's cells.
export function cellBox(image: Dimensions, maxColumns: number, maxRows: number, cell: Dimensions, kitty: boolean) {
  const widthScale = maxColumns * cell.widthPx / Math.max(1, image.widthPx);
  const heightScale = maxRows * cell.heightPx / Math.max(1, image.heightPx);
  const scale = Math.min(widthScale, heightScale);
  let columns = Math.max(1, Math.min(maxColumns, Math.ceil(image.widthPx * scale / cell.widthPx)));
  let rows = Math.max(1, Math.min(maxRows, Math.ceil(image.heightPx * scale / cell.heightPx)));
  if (kitty) {
    if (widthScale <= heightScale) {
      rows = lessDistorted(rows, columns * cell.widthPx * image.heightPx / (image.widthPx * cell.heightPx));
    } else {
      columns = lessDistorted(columns, rows * cell.heightPx * image.widthPx / (image.heightPx * cell.widthPx));
    }
  }
  return { columns, rows };
}

function limits(state: ImageState, width: number, cell: Dimensions) {
  const maxColumns = Math.max(1, Math.min(width - 2, state.options.maxWidthCells ?? 60));
  const maxRows = state.options.maxHeightCells ?? Math.max(1, Math.ceil(maxColumns * cell.widthPx / cell.heightPx));
  return { maxColumns, maxRows };
}

/** The columns Pi's own image component covers in a transcript of `width` columns. */
export function nativeColumns(image: Image, width: number): number {
  const state = imageState(image);
  if (!state) return 0;
  const cell = getCellDimensions();
  const { maxColumns, maxRows } = limits(state, width, cell);
  return cellBox(state.dimensions, maxColumns, maxRows, cell, getCapabilities().images === "kitty").columns;
}

/**
 * Renders a Pi image at the pixel size it occupies in the terminal: its cells
 * times getCellDimensions(), which terminals report in device pixels, so
 * Retina displays stay sharp. Pi otherwise transmits the full-resolution
 * original. Images Pi would already send that small and within the byte
 * budget, unsupported terminals, and decoding failures render the original
 * component unchanged.
 */
export class DisplayImage implements Component {
  readonly source: Image;
  private key?: string;
  private scaled?: Image;

  constructor(source: Image) { this.source = source; }

  private target(width: number): Image | undefined {
    const protocol = getCapabilities().images;
    const state = imageState(this.source);
    if (!protocol || !state) return undefined;
    const cell = getCellDimensions();
    const { maxColumns, maxRows } = limits(state, width, cell);
    const key = `${protocol}:${cell.widthPx}:${cell.heightPx}:${maxColumns}:${maxRows}`;
    if (key === this.key) return this.scaled;
    this.key = key;
    this.scaled = undefined;
    const tools = getProcessor();
    if (!tools) return undefined;
    let oriented: PixelImage | undefined;
    try {
      oriented = decodeOriented(tools, state);
      const original = { widthPx: oriented.get_width(), heightPx: oriented.get_height() };
      const { columns, rows } = cellBox(original, maxColumns, maxRows, cell, protocol === "kitty");
      const widthPx = Math.max(1, Math.round(columns * cell.widthPx));
      // Kitty stretches the image over its whole cell box; iTerm2 fits the
      // width and keeps the aspect ratio.
      const heightPx = protocol === "kitty"
        ? Math.max(1, Math.round(rows * cell.heightPx))
        : Math.max(1, Math.ceil(widthPx * original.heightPx / original.widthPx));
      // Pi sends the source bytes as-is to iTerm2 and for PNGs; kitty gets
      // other formats as a full-size PNG conversion, which can be far larger.
      const sourceBytes = Buffer.byteLength(state.base64Data, "base64");
      const sendsSource = protocol === "iterm2" || state.mimeType === "image/png";
      const fits = original.widthPx <= widthPx && original.heightPx <= heightPx;
      if (fits && sendsSource && sourceBytes <= MAX_PNG_BYTES) return undefined;
      if (fits) {
        // The original's own pixels and size limits land in Pi's own cells.
        const png = encodePng(tools, oriented, original.widthPx, original.heightPx);
        if (png.widthPx === original.widthPx && png.heightPx === original.heightPx) {
          this.scaled = cellImage(png, original, maxColumns, maxRows, state.theme, state.options.filename);
          return this.scaled;
        }
      }
      // Pinned to Pi's cells. Kitty gets the cell box's shape, even slightly
      // enlarged, because Pi recomputes cells from the transmitted pixels.
      const png = encodePng(tools, oriented, widthPx, heightPx);
      // iTerm2 shows JPEGs natively, often in fewer bytes than any PNG.
      if (protocol === "iterm2" && sourceBytes <= Math.min(MAX_PNG_BYTES, Buffer.byteLength(png.data, "base64"))) {
        return undefined;
      }
      this.scaled = cellImage(png, { widthPx, heightPx }, columns, rows, state.theme, state.options.filename);
      return this.scaled;
    } catch {
      return undefined;
    } finally { oriented?.free(); }
  }

  render(width: number): readonly string[] {
    return (this.target(width) ?? this.source).render(width);
  }

  handleMouse(event: TuiMouseEvent): ReturnType<typeof clickPicture> {
    return clickPicture(this.source, event, nativeColumns(this.target(event.width) ?? this.source, event.width));
  }

  invalidate(): void {
    this.source.invalidate();
    this.scaled?.invalidate();
  }
}

const displays = new WeakMap<Image, DisplayImage>();

/**
 * The display-sized stand-in for a native Pi image, shared by collapsed and
 * expanded views so both reuse one transmitted image. Other components pass
 * through unchanged.
 */
export function displayImage(component: Component): Component {
  if (!(component instanceof Image)) return component;
  let display = displays.get(component);
  if (!display) {
    display = new DisplayImage(component);
    displays.set(component, display);
  }
  return display;
}
