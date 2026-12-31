import { Container, Image, Spacer, getCapabilities, getCellDimensions, type Component, type TuiMouseEvent } from "@earendil-works/pi-tui";
import {
  cellImage, decodeOriented, displayImage, encodePng, getProcessor, imageState,
  type Dimensions, type ImageState, type PixelImage, type Processor,
} from "./display-image.ts";
import { clickPicture } from "./open-picture.ts";

// Original components remain untouched; they are still used, at display size,
// individually when the group expands or only one image fits on a row.
type Tile = { image: Image; columns: number; widthPx: number; heightPx: number };
type Thumbnail = { key: string; pixels: Uint8Array };
type Shown = { tile: Tile; x: number; y: number; rows: number };
type RowCache = { key: string; images: Image[]; sheet?: Image };
const GAP = 2;

export class ImageGrid extends Container {
  images: readonly Component[] = [];
  private thumbnails = new WeakMap<Image, Thumbnail>();
  private rows = new WeakMap<Image, RowCache>();
  private orientedDimensions = new WeakMap<Image, Dimensions>();
  /** Where the pictures merged into one per row are, in cells. */
  private shown: Shown[] = [];

  private dimensions(image: Image, state: ImageState): Dimensions | undefined {
    if (state.mimeType !== "image/jpeg" && state.mimeType !== "image/webp") return state.dimensions;
    const cached = this.orientedDimensions.get(image);
    if (cached) return cached;
    const tools = getProcessor();
    if (!tools) return undefined;
    let oriented: PixelImage | undefined;
    try {
      oriented = decodeOriented(tools, state);
      const dimensions = { widthPx: oriented.get_width(), heightPx: oriented.get_height() };
      this.orientedDimensions.set(image, dimensions);
      return dimensions;
    } catch { return undefined; }
    finally { oriented?.free(); }
  }

  private tile(image: Image, available: number, cellWidth: number, cellHeight: number): Tile | undefined {
    const state = imageState(image);
    if (!state) return undefined;
    const dimensions = this.dimensions(image, state);
    if (!dimensions || dimensions.widthPx <= 0 || dimensions.heightPx <= 0) return undefined;
    const maxColumns = Math.max(1, Math.min(available, state.options.maxWidthCells ?? 60));
    const maxRows = state.options.maxHeightCells ?? Math.ceil(maxColumns * cellWidth / cellHeight);
    const scale = Math.min(maxColumns * cellWidth / dimensions.widthPx,
      maxRows * cellHeight / dimensions.heightPx);
    const widthPx = Math.max(1, Math.round(dimensions.widthPx * scale));
    const heightPx = Math.max(1, Math.round(dimensions.heightPx * scale));
    return { image, columns: Math.min(maxColumns, Math.ceil(widthPx / cellWidth)), widthPx, heightPx };
  }

  private thumbnail(tile: Tile, tools: Processor): Uint8Array {
    const key = `${tile.widthPx}:${tile.heightPx}`;
    const cached = this.thumbnails.get(tile.image);
    if (cached?.key === key) return cached.pixels;
    const oriented = decodeOriented(tools, tile.image as unknown as ImageState);
    let resized: PixelImage | undefined;
    try {
      resized = tools.photon.resize(oriented, tile.widthPx, tile.heightPx, tools.photon.SamplingFilter.Lanczos3);
      const pixels = resized.get_raw_pixels();
      this.thumbnails.set(tile.image, { key, pixels });
      return pixels;
    } finally {
      resized?.free();
      oriented.free();
    }
  }

  private sheet(tiles: Tile[], cellWidth: number, cellHeight: number): Image | undefined {
    const key = `${getCapabilities().images}:${cellWidth}:${cellHeight}:` +
      tiles.map((tile) => `${tile.columns}:${tile.widthPx}:${tile.heightPx}`).join(",");
    const first = tiles[0].image;
    const cached = this.rows.get(first);
    if (cached?.key === key && cached.images.length === tiles.length &&
        cached.images.every((image, index) => image === tiles[index].image)) return cached.sheet;
    const row: RowCache = { key, images: tiles.map((tile) => tile.image) };
    this.rows.set(first, row);
    const tools = getProcessor();
    if (!tools) return undefined;
    try {
      const columns = tiles.reduce((sum, tile) => sum + tile.columns, 0) + GAP * (tiles.length - 1);
      const heightRows = Math.ceil(Math.max(...tiles.map((tile) => tile.heightPx)) / cellHeight);
      const widthPx = columns * cellWidth;
      const heightPx = heightRows * cellHeight;
      const pixels = new Uint8Array(widthPx * heightPx * 4); // transparent gaps and unused space
      let x = 0;
      for (const tile of tiles) {
        const thumbnail = this.thumbnail(tile, tools);
        for (let y = 0; y < tile.heightPx; y++) {
          pixels.set(thumbnail.subarray(y * tile.widthPx * 4, (y + 1) * tile.widthPx * 4),
            (y * widthPx + x) * 4);
        }
        x += (tile.columns + GAP) * cellWidth;
      }
      const canvas = new tools.photon.PhotonImage(pixels, widthPx, heightPx);
      try {
        row.sheet = cellImage(encodePng(tools, canvas, widthPx, heightPx), { widthPx, heightPx },
          columns, heightRows, { fallbackColor: (text) => text });
      } finally { canvas.free(); }
      return row.sheet;
    } catch {
      // If decoding/composition fails, keep every original preview visible.
      return undefined;
    }
  }

  render(width: number): readonly string[] {
    this.children = [];
    this.shown = [];
    let y = 0;
    const add = (image: Component) => {
      this.children.push(new Spacer(1), image);
      y += 1 + image.render(width).length;
    };
    const cell = getCellDimensions();
    const cellWidth = Math.max(1, Math.round(cell.widthPx));
    const cellHeight = Math.max(1, Math.round(cell.heightPx));
    const available = Math.max(1, width - 2); // matches native Image's horizontal reservation
    let tiles: Tile[] = [];
    let used = 0;
    const flush = () => {
      if (!tiles.length) return;
      // Pi's line renderer retains only one graphic per terminal line. Render
      // a cached PNG strip per row so scrolling, clipping, and both protocols
      // remain native, instead of concatenating unsupported image sequences.
      const sheet = tiles.length > 1 ? this.sheet(tiles, cellWidth, cellHeight) : undefined;
      if (sheet) {
        let x = 0;
        for (const tile of tiles) {
          this.shown.push({ tile, x, y: y + 1, rows: Math.ceil(tile.heightPx / cellHeight) });
          x += tile.columns + GAP;
        }
        add(sheet);
      } else for (const tile of tiles) add(displayImage(tile.image));
      tiles = [];
      used = 0;
    };
    for (const image of this.images) {
      const tile = image instanceof Image ? this.tile(image, available, cellWidth, cellHeight) : undefined;
      if (!tile) {
        flush();
        add(displayImage(image));
        continue;
      }
      const nextWidth = used + (tiles.length ? GAP : 0) + tile.columns;
      if (tiles.length && nextWidth > available) flush();
      used += (tiles.length ? GAP : 0) + tile.columns;
      tiles.push(tile);
    }
    flush();
    return super.render(width);
  }

  handleMouse(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> {
    const hit = this.shown.find(({ tile, x, y, rows }) =>
      event.x >= x && event.x < x + tile.columns && event.y >= y && event.y < y + rows);
    if (!hit) return super.handleMouse(event);
    if (!clickPicture(hit.tile.image, { ...event, x: event.x - hit.x }, hit.tile.columns)) return undefined;
    return { handled: true, target: { component: this,
      originX: event.screenX - event.x, originY: event.screenY - event.y, width: event.width, height: event.height } };
  }
}
