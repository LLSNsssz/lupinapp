import { ipcRenderer } from "electron";
import { readRing, RING_REACH_PX, type BackdropRgb, type BackdropRing } from "../stealth-backdrop";

// Camouflage sampler: a hidden view that keeps a live feed of the display the memo sits on and
// reads only the thin ring of pixels around the window, several times a second. The main process
// gets a new ring only when one of those pixels changes, so a still backdrop costs almost nothing.
//
// The main process sends the window's place (DIP), its display and that display's capture source;
// null pauses the feed. Debug runs can swap the display for a synthetic two-band picture.

type Bounds = { x: number; y: number; width: number; height: number };
type SyntheticScreen = { splitY: number; above: BackdropRgb; below: BackdropRgb };
type SamplerConfig = {
  generation: number;
  sourceId: string;
  bounds: Bounds;
  display: Bounds;
  scaleFactor: number;
  settleMs: number;
};

// The parts of the Insertable Streams API used here; TypeScript's DOM library does not have them yet.
type FrameReader = {
  read(): Promise<{ done: boolean; value?: VideoFrame }>;
  cancel(): Promise<void>;
};
type TrackProcessorClass = new (init: { track: MediaStreamTrack }) => { readable: { getReader(): FrameReader } };
type TrackGeneratorClass = new (init: { kind: "video" }) => MediaStreamTrack & { writable: WritableStream<VideoFrame> };

const SYNTHETIC_SOURCE = "synthetic";
const FRAME_RATE = 8;
// The display only sends a frame when something on it changes, and frames during the settling wait
// after a move are dropped: on a still screen the first backdrop could wait seconds. A minimum rate
// makes Chromium repeat the last frame at least this often; an unchanged band is skipped cheaply.
const MIN_FRAME_RATE = 4;
// Frames closer together than this are skipped.
const MIN_FRAME_GAP_MS = 100;

let config: SamplerConfig | null = null;
let synthetic: SyntheticScreen | null = null;
let settleUntil = 0;
let lastFrameAt = 0;
let lastCode: Int32Array | null = null;
// The ring's raw pixels from the last processed frame; when they match, the frame is skipped
// before the (much slower) ring reading.
let lastBand: Uint32Array | null = null;
let streamToken = 0;
let activeSourceId = "";
let activeTrack: MediaStreamTrack | null = null;
let activeReader: FrameReader | null = null;
let syntheticTimer = 0;
let cropCanvas: OffscreenCanvas | null = null;
let cropContext: OffscreenCanvasRenderingContext2D | null = null;

function isBounds(value: unknown): value is Bounds {
  const bounds = value as Partial<Bounds> | null;
  return Boolean(bounds)
    && [bounds?.x, bounds?.y, bounds?.width, bounds?.height].every((part) => Number.isFinite(part))
    && Number(bounds?.width) > 0
    && Number(bounds?.height) > 0;
}

function isRgb(value: unknown): value is BackdropRgb {
  const rgb = value as Partial<BackdropRgb> | null;
  return Boolean(rgb) && [rgb?.r, rgb?.g, rgb?.b].every((part) => Number.isFinite(part));
}

function readConfig(value: unknown): SamplerConfig | null {
  const candidate = value as Partial<SamplerConfig> | null;
  if (!candidate || typeof candidate !== "object"
    || !Number.isFinite(candidate.generation) || typeof candidate.sourceId !== "string" || candidate.sourceId.length === 0
    || !isBounds(candidate.bounds) || !isBounds(candidate.display)
    || !Number.isFinite(candidate.scaleFactor) || Number(candidate.scaleFactor) <= 0) {
    return null;
  }

  return {
    generation: Number(candidate.generation),
    sourceId: candidate.sourceId,
    bounds: candidate.bounds,
    display: candidate.display,
    scaleFactor: Number(candidate.scaleFactor),
    settleMs: Math.max(0, Number(candidate.settleMs) || 0)
  };
}

function report(state: "streaming" | "error", detail: Record<string, unknown> = {}): void {
  ipcRenderer.send("camo-sampler:status", { state, ...detail });
}

// ---------- the ring from one frame ----------

function encodeRing(ring: BackdropRing): Int32Array {
  const edges = [ring.left, ring.right, ring.top, ring.bottom, ring.flatLeft ?? [], ring.flatRight ?? [], ring.flatTop ?? [], ring.flatBottom ?? []];
  const code = new Int32Array(edges.reduce((sum, edge) => sum + edge.length, 0));
  let offset = 0;
  edges.forEach((edge) => {
    edge.forEach((color) => {
      code[offset] = color ? (color.r << 16) | (color.g << 8) | color.b : -1;
      offset += 1;
    });
  });
  return code;
}

function sameCode(left: Int32Array | null, right: Int32Array): boolean {
  if (!left || left.length !== right.length) {
    return false;
  }

  for (let index = 0; index < right.length; index += 1) {
    if (left[index] !== right[index]) {
      return false;
    }
  }
  return true;
}

// Everything in the crop outside the window: full rows above and below it, the side columns beside it.
function copyBand(
  pixels: Uint32Array,
  width: number,
  height: number,
  insideLeft: number,
  insideTop: number,
  insideRight: number,
  insideBottom: number
): Uint32Array {
  const sideWidth = insideLeft + (width - insideRight);
  const middleRows = Math.max(0, insideBottom - insideTop);
  const band = new Uint32Array((width * (height - middleRows)) + (sideWidth * middleRows));
  let offset = 0;
  for (let row = 0; row < height; row += 1) {
    const start = row * width;
    if (row < insideTop || row >= insideBottom) {
      band.set(pixels.subarray(start, start + width), offset);
      offset += width;
      continue;
    }
    band.set(pixels.subarray(start, start + insideLeft), offset);
    offset += insideLeft;
    band.set(pixels.subarray(start + insideRight, start + width), offset);
    offset += width - insideRight;
  }
  return band;
}

function sameBand(left: Uint32Array | null, right: Uint32Array): boolean {
  if (!left || left.length !== right.length) {
    return false;
  }

  for (let index = 0; index < right.length; index += 1) {
    if (left[index] !== right[index]) {
      return false;
    }
  }
  return true;
}

function handleFrame(frame: VideoFrame): void {
  const target = config;
  const now = performance.now();
  if (!target || now < settleUntil || now - lastFrameAt < MIN_FRAME_GAP_MS) {
    return;
  }
  lastFrameAt = now;

  const frameWidth = frame.displayWidth;
  const frameHeight = frame.displayHeight;
  const { bounds, display } = target;
  const scaleX = frameWidth / display.width;
  const scaleY = frameHeight / display.height;
  const reach = RING_REACH_PX;
  // Only the window plus its ring is copied out of the frame.
  const cropLeft = Math.max(0, Math.floor((bounds.x - reach - display.x) * scaleX));
  const cropTop = Math.max(0, Math.floor((bounds.y - reach - display.y) * scaleY));
  const cropRight = Math.min(frameWidth, Math.ceil((bounds.x + bounds.width + reach - display.x) * scaleX));
  const cropBottom = Math.min(frameHeight, Math.ceil((bounds.y + bounds.height + reach - display.y) * scaleY));
  const cropWidth = cropRight - cropLeft;
  const cropHeight = cropBottom - cropTop;
  if (cropWidth < 2 || cropHeight < 2) {
    return;
  }

  if (!cropCanvas || cropCanvas.width !== cropWidth || cropCanvas.height !== cropHeight) {
    cropCanvas = new OffscreenCanvas(cropWidth, cropHeight);
    cropContext = cropCanvas.getContext("2d", { willReadFrequently: true });
  }
  if (!cropContext) {
    return;
  }

  cropContext.drawImage(frame, cropLeft, cropTop, cropWidth, cropHeight, 0, 0, cropWidth, cropHeight);
  const pixels = cropContext.getImageData(0, 0, cropWidth, cropHeight).data;
  const insideLeft = Math.max(0, Math.floor((bounds.x - display.x) * scaleX) - cropLeft);
  const insideTop = Math.max(0, Math.floor((bounds.y - display.y) * scaleY) - cropTop);
  const insideRight = Math.min(cropWidth, Math.ceil((bounds.x + bounds.width - display.x) * scaleX) - cropLeft);
  const insideBottom = Math.min(cropHeight, Math.ceil((bounds.y + bounds.height - display.y) * scaleY) - cropTop);
  const band = copyBand(new Uint32Array(pixels.buffer, pixels.byteOffset, cropWidth * cropHeight), cropWidth, cropHeight, insideLeft, insideTop, insideRight, insideBottom);
  if (sameBand(lastBand, band)) {
    return;
  }
  lastBand = band;
  const readPixel = (x: number, y: number): BackdropRgb | null => {
    if (x < display.x || y < display.y || x >= display.x + display.width || y >= display.y + display.height) {
      return null;
    }

    const px = Math.floor((x - display.x + 0.5) * scaleX) - cropLeft;
    const py = Math.floor((y - display.y + 0.5) * scaleY) - cropTop;
    if (px < 0 || py < 0 || px >= cropWidth || py >= cropHeight) {
      return null;
    }

    const offset = ((py * cropWidth) + px) * 4;
    return { r: pixels[offset], g: pixels[offset + 1], b: pixels[offset + 2] };
  };

  const { ring } = readRing(bounds, readPixel);
  const code = encodeRing(ring);
  if (sameCode(lastCode, code)) {
    return;
  }

  lastCode = code;
  ipcRenderer.send("camo-sampler:ring", { generation: target.generation, ring });
}

// ---------- the feed ----------

function stopStream(): void {
  streamToken += 1;
  activeSourceId = "";
  window.clearInterval(syntheticTimer);
  syntheticTimer = 0;
  const reader = activeReader;
  const track = activeTrack;
  activeReader = null;
  activeTrack = null;
  if (reader) {
    void reader.cancel().catch(() => undefined);
  }
  track?.stop();
}

// Debug runs: a display-sized picture split into two bands at splitY (screen DIP).
function startSyntheticTrack(): MediaStreamTrack {
  const Generator = (globalThis as unknown as { MediaStreamTrackGenerator?: TrackGeneratorClass }).MediaStreamTrackGenerator;
  if (!Generator) {
    throw new Error("MediaStreamTrackGenerator is unavailable");
  }

  const track = new Generator({ kind: "video" });
  const writer = track.writable.getWriter();
  let canvas: OffscreenCanvas | null = null;
  syntheticTimer = window.setInterval(() => {
    const target = config;
    const picture = synthetic;
    if (!target || !picture) {
      return;
    }

    const width = Math.round(target.display.width * target.scaleFactor);
    const height = Math.round(target.display.height * target.scaleFactor);
    if (!canvas || canvas.width !== width || canvas.height !== height) {
      canvas = new OffscreenCanvas(width, height);
    }
    const context = canvas.getContext("2d");
    if (!context) {
      return;
    }

    const split = Math.round((picture.splitY - target.display.y) * target.scaleFactor);
    const { above, below } = picture;
    context.fillStyle = `rgb(${above.r}, ${above.g}, ${above.b})`;
    context.fillRect(0, 0, width, Math.max(0, split));
    context.fillStyle = `rgb(${below.r}, ${below.g}, ${below.b})`;
    context.fillRect(0, Math.max(0, split), width, height);
    const frame = new VideoFrame(canvas, { timestamp: Math.round(performance.now() * 1000) });
    void writer.write(frame).catch(() => frame.close());
  }, 1000 / FRAME_RATE);
  return track;
}

async function openTrack(target: SamplerConfig): Promise<MediaStreamTrack> {
  if (target.sourceId === SYNTHETIC_SOURCE) {
    return startSyntheticTrack();
  }

  const width = Math.round(target.display.width * target.scaleFactor);
  const height = Math.round(target.display.height * target.scaleFactor);
  // Chromium's legacy desktop-capture constraints: the source id comes from the main process.
  const constraints = {
    audio: false,
    video: {
      mandatory: {
        chromeMediaSource: "desktop",
        chromeMediaSourceId: target.sourceId,
        maxWidth: width,
        maxHeight: height,
        maxFrameRate: FRAME_RATE,
        minFrameRate: MIN_FRAME_RATE
      }
    }
  } as unknown as MediaStreamConstraints;
  const stream = await navigator.mediaDevices.getUserMedia(constraints);
  const track = stream.getVideoTracks()[0];
  if (!track) {
    throw new Error("the capture stream has no video track");
  }
  return track;
}

async function startStream(target: SamplerConfig): Promise<void> {
  stopStream();
  const token = streamToken;
  activeSourceId = target.sourceId;
  try {
    const Processor = (globalThis as unknown as { MediaStreamTrackProcessor?: TrackProcessorClass }).MediaStreamTrackProcessor;
    if (!Processor) {
      throw new Error("MediaStreamTrackProcessor is unavailable");
    }

    const track = await openTrack(target);
    if (token !== streamToken) {
      track.stop();
      return;
    }

    activeTrack = track;
    const reader = new Processor({ track }).readable.getReader();
    activeReader = reader;
    report("streaming", { source: target.sourceId === SYNTHETIC_SOURCE ? "synthetic" : "screen" });
    while (token === streamToken) {
      const result = await reader.read();
      if (result.done || !result.value) {
        break;
      }

      const frame = result.value;
      try {
        if (token === streamToken) {
          handleFrame(frame);
        }
      } finally {
        frame.close();
      }
    }
    if (token === streamToken) {
      stopStream();
      report("error", { message: "the capture stream ended" });
    }
  } catch (error) {
    if (token === streamToken) {
      stopStream();
      report("error", { message: error instanceof Error ? error.message : String(error) });
    }
  }
}

ipcRenderer.on("camo-sampler:synthetic", (_event, value: unknown) => {
  const candidate = value as Partial<SyntheticScreen> | null;
  synthetic = candidate && Number.isFinite(candidate.splitY) && isRgb(candidate.above) && isRgb(candidate.below)
    ? { splitY: Number(candidate.splitY), above: candidate.above, below: candidate.below }
    : null;
});

ipcRenderer.on("camo-sampler:config", (_event, value: unknown) => {
  const next = readConfig(value);
  const previous = config;
  config = next;
  if (!next) {
    stopStream();
    lastCode = null;
    lastBand = null;
    return;
  }

  if (!previous || previous.generation !== next.generation) {
    // The window moved or the display changed: wait for frames that show the new place, and send
    // the first ring there even if it happens to match the last one.
    settleUntil = performance.now() + next.settleMs;
    lastCode = null;
    lastBand = null;
  }
  if (next.sourceId !== activeSourceId) {
    void startStream(next);
  }
});
