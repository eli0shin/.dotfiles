import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { ToolExecutionComponent, getPackageDir, initTheme } from "@earendil-works/pi-coding-agent";
import { Container, Image, Text, getCapabilities, getCellDimensions, setCapabilities, setCellDimensions, type TUI } from "@earendil-works/pi-tui";
import { MAX_PNG_BYTES, trackCellSize } from "../compact-activity/display-image.ts";
import { ImageGrid } from "../compact-activity/image-grid.ts";
import { installActivityView } from "../compact-activity/index.ts";

initTheme("dark");
const photon = createRequire(join(getPackageDir(), "package.json"))("@silvia-odwyer/photon-node");
// Retina-like cells: terminals report CSI 16 t in device pixels.
const RETINA = { widthPx: 18, heightPx: 36 };
function withImages(protocol: "kitty" | "iterm2", cells: { widthPx: number; heightPx: number }, run: () => void) {
  const capabilities = getCapabilities();
  const original = getCellDimensions();
  setCapabilities({ ...capabilities, images: protocol });
  setCellDimensions(cells);
  try { run(); } finally { setCapabilities(capabilities); setCellDimensions(original); }
}

// A seeded, photograph-like image: smooth gradients with sensor-style noise,
// which PNG compresses about as poorly as a real photo.
function pixels(width: number, height: number, kind: "photo" | "screenshot"): Uint8Array {
  const data = new Uint8Array(width * height * 4);
  let seed = 7;
  const noise = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 16) % 17 - 8; };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * 4;
      if (kind === "screenshot") {
        const panel = (Math.floor(x / 200) + Math.floor(y / 150)) % 3;
        data.set(panel === 0 ? [30, 30, 30, 255] : panel === 1 ? [240, 240, 240, 255] : [40, 120, 220, 255], offset);
      } else {
        const clamp = (value: number) => Math.max(0, Math.min(255, value));
        data.set([clamp(x * 255 / width + noise()), clamp(y * 255 / height + noise()),
          clamp(128 + 100 * Math.sin(x / 90) * Math.cos(y / 70) + noise()), 255], offset);
      }
    }
  }
  return data;
}
function encode(width: number, height: number, kind: "photo" | "screenshot", format: "png" | "jpeg"): string {
  const raw = new photon.PhotonImage(pixels(width, height, kind), width, height);
  try { return Buffer.from(format === "png" ? raw.get_bytes() : raw.get_bytes_jpeg(90)).toString("base64"); }
  finally { raw.free(); }
}
const photoJpeg = encode(2000, 1500, "photo", "jpeg");
const photoPng = encode(2000, 1500, "photo", "png");
const screenshotPng = encode(2000, 1500, "screenshot", "png");

type Sent = { controls: string; bytes: Buffer; width: number; height: number };
// Reassemble the image a rendered line actually transmits to the terminal.
function sent(lines: readonly string[]): Sent[] {
  const result: Sent[] = [];
  for (const line of lines) {
    const kitty = [...line.matchAll(/\x1b_G([^;]*);([^\x1b]*)\x1b\\/g)];
    const iterm = /\x1b\]1337;File=([^:]*):([^\x07]*)\x07/.exec(line);
    if (!kitty.length && !iterm) continue;
    const controls = kitty.length ? kitty[0][1] : iterm![1];
    const bytes = Buffer.from(kitty.length ? kitty.map((chunk) => chunk[2]).join("") : iterm![2], "base64");
    const decoded = photon.PhotonImage.new_from_byteslice(bytes);
    try { result.push({ controls, bytes, width: decoded.get_width(), height: decoded.get_height() }); }
    finally { decoded.free(); }
  }
  return result;
}
const control = (image: Sent, key: string) => Number(new RegExp(`(?:^|[,;])${key}=(\\d+)`).exec(image.controls)?.[1]);
function tool(images: { data: string; mimeType: string }[]) {
  const source = new ToolExecutionComponent("read", "photo", { path: "photo.jpg" }, { imageWidthCells: 60 }, {
    renderCall: () => new Text("read photo.jpg", 0, 0), renderResult: () => new Text("", 0, 0),
  }, { requestRender() {} } as TUI, "/tmp");
  source.updateResult({ content: images.map((image) => ({ type: "image", ...image })), isError: false });
  return source;
}
function nativeImages(source: ToolExecutionComponent): Image[] {
  return (source as unknown as { imageComponents: Image[] }).imageComponents;
}

for (const [label, data, mimeType] of [["JPEG", photoJpeg, "image/jpeg"], ["PNG", photoPng, "image/png"]] as const) {
  test(`kitty: a collapsed single ${label} photo is sent at its cell size, within the byte budget, in the native cells`, () => {
    withImages("kitty", RETINA, () => {
      const source = tool([{ data, mimeType }]);
      // Pi converts JPEGs to full-size PNGs for kitty; the PNG fixture shows that upload.
      const native = sent(nativeImages(tool([{ data: photoPng, mimeType: "image/png" }]))[0].render(100))[0];
      assert.ok(native.bytes.length > 4 * MAX_PNG_BYTES, "Pi alone would upload the full-resolution photo");
      const chat = new Container(); chat.addChild(source);
      installActivityView(chat, () => {}, (text) => text, () => false);
      const shown = sent(chat.render(100));
      assert.equal(shown.length, 1);
      const [image] = shown;
      assert.equal(control(image, "c"), control(native, "c"), "same columns as Pi's own image");
      assert.equal(control(image, "r"), control(native, "r"), "same rows as Pi's own image");
      assert.ok(image.bytes.length <= MAX_PNG_BYTES, `${image.bytes.length} bytes`);
      assert.ok(image.width <= control(image, "c") * RETINA.widthPx);
      assert.ok(image.height <= control(image, "r") * RETINA.heightPx);
      assert.ok(Math.abs(image.width / image.height - control(image, "c") * RETINA.widthPx /
        (control(image, "r") * RETINA.heightPx)) < 0.01, "fewer pixels, spread over the same cells");
      assert.equal((nativeImages(source)[0] as unknown as { base64Data: string }).base64Data, data,
        "Pi's own image component is not modified");
      assert.equal((source as unknown as { result: { content: { data: string }[] } }).result.content[0].data, data,
        "the model's image data is untouched");
    });
  });
}

test("kitty: screenshots that compress well are sent at exactly their cells times the terminal's cell pixels", () => {
  for (const cells of [{ widthPx: 9, heightPx: 18 }, RETINA]) {
    withImages("kitty", cells, () => {
      const source = tool([{ data: screenshotPng, mimeType: "image/png" }]);
      const chat = new Container(); chat.addChild(source);
      installActivityView(chat, () => {}, (text) => text, () => false);
      const [image] = sent(chat.render(100));
      assert.equal(image.width, control(image, "c") * cells.widthPx);
      assert.equal(image.height, control(image, "r") * cells.heightPx);
      assert.equal(control(image, "c"), 60);
      assert.ok(image.bytes.length < MAX_PNG_BYTES);
    });
  }
});

test("iterm2: single photos keep Pi's width and row reservation, sent at the shown width", () => {
  withImages("iterm2", RETINA, () => {
    const source = tool([{ data: screenshotPng, mimeType: "image/png" }]);
    const native = nativeImages(source)[0].render(100);
    const chat = new Container(); chat.addChild(source);
    installActivityView(chat, () => {}, (text) => text, () => false);
    const grid = new ImageGrid(); grid.images = nativeImages(source);
    const lines = grid.render(100);
    const [image] = sent(lines);
    assert.equal(lines.length - 1, native.length, "same rows, after the grid's spacer");
    assert.equal(control(image, "width"), control(sent(native)[0], "width"));
    assert.equal(image.width, control(image, "width") * RETINA.widthPx);
    assert.equal(image.height, Math.ceil(image.width * 1500 / 2000));

    const photo = new ImageGrid(); photo.images = nativeImages(tool([{ data: photoJpeg, mimeType: "image/jpeg" }]));
    const photoLines = photo.render(100);
    assert.equal(photoLines.length - 1, native.length, "a budget-reduced photo reserves the same rows");
    assert.ok(sent(photoLines)[0].bytes.length <= MAX_PNG_BYTES);
  });
});

test("kitty: a JPEG photo smaller than its cells is still kept within the byte budget, in Pi's cells", () => {
  withImages("kitty", RETINA, () => {
    // 1000x750 fits in 60 Retina cells (1080px), but Pi's own kitty conversion
    // would send it as a full-size PNG of over 1 MB.
    const small = encode(1000, 750, "photo", "jpeg");
    const native = sent(nativeImages(tool([{ data: encode(1000, 750, "photo", "png"), mimeType: "image/png" }]))[0].render(100))[0];
    assert.ok(native.bytes.length > MAX_PNG_BYTES);
    const grid = new ImageGrid(); grid.images = nativeImages(tool([{ data: small, mimeType: "image/jpeg" }]));
    const [image] = sent(grid.render(100));
    assert.ok(image.bytes.length <= MAX_PNG_BYTES, `${image.bytes.length} bytes`);
    assert.equal(control(image, "c"), control(native, "c"));
    assert.equal(control(image, "r"), control(native, "r"));

    // A smaller one that fits the budget keeps its own pixels: no enlarging.
    for (const [width, height] of [[300, 43], [251, 333], [600, 450]]) {
      const nativeSmall = sent(nativeImages(tool([{ data: encode(width, height, "photo", "png"), mimeType: "image/png" }]))[0].render(100))[0];
      const smallGrid = new ImageGrid();
      smallGrid.images = nativeImages(tool([{ data: encode(width, height, "photo", "jpeg"), mimeType: "image/jpeg" }]));
      const [shown] = sent(smallGrid.render(100));
      assert.deepEqual([shown.width, shown.height], [width, height]);
      assert.equal(control(shown, "c"), control(nativeSmall, "c"), `${width}x${height} columns`);
      assert.equal(control(shown, "r"), control(nativeSmall, "r"), `${width}x${height} rows`);
    }
  });
});

test("small images Pi already sends within budget, and iTerm2 JPEGs smaller than a PNG, are sent unchanged", () => {
  const icon = encode(200, 150, "screenshot", "png");
  withImages("kitty", RETINA, () => {
    const grid = new ImageGrid(); grid.images = nativeImages(tool([{ data: icon, mimeType: "image/png" }]));
    assert.equal(sent(grid.render(100))[0].bytes.toString("base64"), icon);
  });
  withImages("iterm2", RETINA, () => {
    const jpeg = encode(1400, 1050, "photo", "jpeg");
    assert.ok(Buffer.byteLength(jpeg, "base64") <= MAX_PNG_BYTES);
    const grid = new ImageGrid(); grid.images = nativeImages(tool([{ data: jpeg, mimeType: "image/jpeg" }]));
    assert.equal(sent(grid.render(100))[0].bytes.toString("base64"), jpeg, "iTerm2 shows the original JPEG");
  });
});

test("expanded tools send the same display-size image as the collapsed preview", () => {
  withImages("kitty", RETINA, () => {
    const source = tool([{ data: photoJpeg, mimeType: "image/jpeg" }]);
    const chat = new Container(); chat.addChild(source);
    const { view } = installActivityView(chat, () => {}, (text) => text, () => false);
    const [collapsed] = sent(chat.render(100));
    view.toggleLatestGroup();
    const expanded = sent(chat.render(100));
    assert.equal(expanded.length, 1);
    assert.equal(control(expanded[0], "i"), control(collapsed, "i"), "one transmitted image, reused by id");
    assert.ok(expanded[0].bytes.length <= MAX_PNG_BYTES);
    view.toggleLatestGroup();
    assert.equal(control(sent(chat.render(100))[0], "i"), control(collapsed, "i"));
  });
});

test("multi-image gallery strips also stay within the byte budget in their cells", () => {
  withImages("kitty", RETINA, () => {
    const source = tool([{ data: photoJpeg, mimeType: "image/jpeg" }, { data: photoPng, mimeType: "image/png" }]);
    const chat = new Container(); chat.addChild(source);
    installActivityView(chat, () => {}, (text) => text, () => false);
    const shown = sent(chat.render(124));
    assert.equal(shown.length, 1, "one composed row");
    assert.equal(control(shown[0], "c"), 122, "two 60-cell previews and the gap");
    assert.ok(shown[0].bytes.length <= MAX_PNG_BYTES, `${shown[0].bytes.length} bytes`);
  });
});

test("narrowing the terminal resizes the sent image to the new cells", () => {
  withImages("kitty", RETINA, () => {
    const source = tool([{ data: screenshotPng, mimeType: "image/png" }]);
    const chat = new Container(); chat.addChild(source);
    installActivityView(chat, () => {}, (text) => text, () => false);
    assert.equal(sent(chat.render(100))[0].width, 60 * RETINA.widthPx);
    const narrow = sent(chat.render(32))[0];
    assert.equal(control(narrow, "c"), 30);
    assert.equal(narrow.width, 30 * RETINA.widthPx);
  });
});

test("the cell size is asked for again on every resize, so a pane shown after Pi started gets device pixels", () => {
  withImages("kitty", RETINA, () => {
    const writes: string[] = [];
    const tui = { stopped: false, terminal: { write: (data: string) => { writes.push(data); } } };
    const stop = trackCellSize(tui as unknown as TUI);
    try {
      assert.deepEqual(writes, ["\x1b[16t"], "asks once when installed");
      process.stdout.emit("resize");
      assert.deepEqual(writes, ["\x1b[16t", "\x1b[16t"]);
      tui.stopped = true; // an external editor owns the terminal; its input must not get the reply
      process.stdout.emit("resize");
      assert.equal(writes.length, 2);
    } finally { stop(); }
    tui.stopped = false;
    process.stdout.emit("resize");
    assert.equal(writes.length, 2, "stops listening after cleanup");
  });
  const writes: string[] = [];
  const stop = trackCellSize({ terminal: { write: (data: string) => { writes.push(data); } } } as unknown as TUI);
  stop();
  assert.equal(writes.length, getCapabilities().images ? 1 : 0, "no query without image support");
});
