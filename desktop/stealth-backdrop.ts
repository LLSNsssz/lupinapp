// Rebuilds what sits behind the memo window from the ring of screen pixels just outside it.
// Camouflage uses this to continue the backdrop's colour bands (a header strip, a white page,
// a grey sidebar) through the window instead of painting one flat colour.
//
// The window hides whatever is directly behind it, so this can only extend the flat colours that
// cross its edges. Text and icons that touch the ring are treated as noise and skipped.
//
// Two layers do the work:
// - Exact continuation: where the strip just outside the window is one flat colour on both sides of
//   a row (or column) and the two sides agree, that row is carried straight through. This keeps
//   1px table rules, faint grey header bands and gradients exactly as the screen has them.
// - Dominant colours: everywhere else (a side covered by text or a picture) the edges are snapped
//   to the few colours the ring is mostly made of and extended as bands.

export type BackdropRgb = { r: number; g: number; b: number };

export interface BackdropRing {
  width: number;
  height: number;
  // One sample per DIP row (left/right) or column (top/bottom); null where the ring is off screen.
  left: Array<BackdropRgb | null>;
  right: Array<BackdropRgb | null>;
  top: Array<BackdropRgb | null>;
  bottom: Array<BackdropRgb | null>;
  // The same positions, read further outward: the colour when that whole strip is one flat colour,
  // null when it is not (text, a picture) or off screen. Optional so older callers still work.
  flatLeft?: Array<BackdropRgb | null>;
  flatRight?: Array<BackdropRgb | null>;
  flatTop?: Array<BackdropRgb | null>;
  flatBottom?: Array<BackdropRgb | null>;
}

export interface BackdropEstimate {
  width: number;
  height: number;
  // Changes whenever the rebuilt backdrop would look different.
  signature: string;
  colorAt(x: number, y: number): BackdropRgb;
  // BGRA pixels, the layout nativeImage.createFromBitmap expects on Windows.
  toBgra(): Buffer;
}

const BUCKET = 12;
const MIN_SHARE = 0.06;
// Close enough to be one colour. Form label cells (244,246,248) and white differ by 11, and the
// difference matters, so this stays small.
const MERGE_DISTANCE = 6;
const SNAP_DISTANCE = 22;
const MIN_RUN = 24;
const STRIPE_DISTANCE = 24;
// Exact continuation: both sides must agree this closely, runs this close count as one colour,
// a gap (text on one side) this long is bridged when the rows around it match, and a run this
// thin between different colours is a rule line that also crosses the other direction's bands.
const AGREE_DISTANCE = 6;
const SAME_DISTANCE = 3;
const GAP_BRIDGE = 48;
const LINE_MAX = 3;
// A row layout from just outside the window (label | value | label) must have a run this wide
// that differs from its ends before it is carried into the window.
const PROFILE_MIN_FEATURE = 16;

function distance(left: BackdropRgb, right: BackdropRgb): number {
  return Math.max(Math.abs(left.r - right.r), Math.abs(left.g - right.g), Math.abs(left.b - right.b));
}

function rgbKey(color: BackdropRgb): number {
  return (color.r << 16) | (color.g << 8) | color.b;
}

// The flat colours the backdrop is made of: buckets that cover a fair share of the ring,
// each represented by its most common exact colour so the result matches the screen exactly.
function findDominantColors(samples: BackdropRgb[]): BackdropRgb[] {
  if (samples.length < 24) {
    return [];
  }

  const buckets = new Map<number, { count: number; exact: Map<number, number> }>();
  for (const sample of samples) {
    const key = (Math.floor(sample.r / BUCKET) << 16) | (Math.floor(sample.g / BUCKET) << 8) | Math.floor(sample.b / BUCKET);
    const bucket = buckets.get(key) ?? { count: 0, exact: new Map<number, number>() };
    bucket.count += 1;
    const exactKey = rgbKey(sample);
    bucket.exact.set(exactKey, (bucket.exact.get(exactKey) ?? 0) + 1);
    buckets.set(key, bucket);
  }

  const threshold = Math.max(12, samples.length * MIN_SHARE);
  const centers: BackdropRgb[] = [];
  [...buckets.values()]
    .filter((bucket) => bucket.count >= threshold)
    .sort((left, right) => right.count - left.count)
    .forEach((bucket) => {
      let bestKey = 0;
      let bestCount = -1;
      bucket.exact.forEach((count, key) => {
        if (count > bestCount) {
          bestKey = key;
          bestCount = count;
        }
      });
      const center = { r: (bestKey >> 16) & 255, g: (bestKey >> 8) & 255, b: bestKey & 255 };
      if (centers.every((existing) => distance(existing, center) > MERGE_DISTANCE)) {
        centers.push(center);
      }
    });
  return centers;
}

// Maps one edge onto the dominant colours. Short runs (an icon highlight, a line of text) and
// colours that match nothing are dropped and filled from the nearest good sample along the edge.
function snapEdge(edge: Array<BackdropRgb | null>, centers: BackdropRgb[]): BackdropRgb[] | null {
  const length = edge.length;
  if (length === 0) {
    return null;
  }

  const index = new Int16Array(length).fill(-1);
  for (let i = 0; i < length; i += 1) {
    const sample = edge[i];
    if (!sample) {
      continue;
    }

    let best = -1;
    let bestDistance = Infinity;
    centers.forEach((center, centerIndex) => {
      const value = distance(sample, center);
      if (value < bestDistance) {
        best = centerIndex;
        bestDistance = value;
      }
    });
    if (bestDistance <= SNAP_DISTANCE) {
      index[i] = best;
    }
  }

  const minRun = Math.max(2, Math.min(MIN_RUN, Math.floor(length / 3)));
  // A run is measured from its first to its last sample, across unmatched samples in between, so a
  // label cell interrupted by its own text still counts as one long run.
  let runValue = -1;
  let runStart = 0;
  let runEnd = 0;
  const closeRun = () => {
    if (runValue >= 0 && runEnd - runStart + 1 < minRun) {
      for (let j = runStart; j <= runEnd; j += 1) {
        if (index[j] === runValue) {
          index[j] = -1;
        }
      }
    }
  };
  for (let i = 0; i < length; i += 1) {
    const value = index[i];
    if (value < 0) {
      continue;
    }
    if (value !== runValue) {
      closeRun();
      runValue = value;
      runStart = i;
    }
    runEnd = i;
  }
  closeRun();

  let firstGood = -1;
  for (let i = 0; i < length; i += 1) {
    if (index[i] >= 0) {
      firstGood = i;
      break;
    }
  }
  if (firstGood < 0) {
    return null;
  }

  // Fill gaps from whichever side has the nearer good sample.
  const filled = Int16Array.from(index);
  let previous = -1;
  for (let i = 0; i < length; i += 1) {
    if (index[i] >= 0) {
      previous = i;
      continue;
    }

    let next = i + 1;
    while (next < length && index[next] < 0) {
      next += 1;
    }
    const usePrevious = previous >= 0 && (next >= length || i - previous <= next - i);
    filled[i] = usePrevious ? index[previous] : index[next];
  }

  return Array.from(filled, (value) => centers[value]);
}

function lerp(from: BackdropRgb, to: BackdropRgb, amount: number): BackdropRgb {
  return {
    r: Math.round(from.r + ((to.r - from.r) * amount)),
    g: Math.round(from.g + ((to.g - from.g) * amount)),
    b: Math.round(from.b + ((to.b - from.b) * amount))
  };
}

type Span = [BackdropRgb, BackdropRgb];

function spanMid(span: Span): BackdropRgb {
  return span[0] === span[1] ? span[0] : lerp(span[0], span[1], 0.5);
}

// How many neighbours, walking from `index` in `step` direction, continue the same colour.
function runLength(spans: Array<Span | null>, index: number, step: number): number {
  const start = spans[index];
  if (!start) {
    return 0;
  }

  let count = 0;
  for (let i = index; i >= 0 && i < spans.length; i += step) {
    const span = spans[i];
    if (!span || distance(spanMid(span), spanMid(start)) > SAME_DISTANCE) {
      break;
    }
    count += 1;
  }
  return count;
}

// Rows (or columns) whose strips are flat on both sides and agree. A side that is entirely off
// screen (the window pressed against the display edge) defers to the other side.
function continueAcross(
  near: Array<BackdropRgb | null> | undefined,
  far: Array<BackdropRgb | null> | undefined,
  nearOff: boolean,
  farOff: boolean,
  length: number
): Array<Span | null> {
  const spans: Array<Span | null> = new Array(length).fill(null);
  if (!near || !far || (nearOff && farOff)) {
    return spans;
  }

  for (let i = 0; i < length; i += 1) {
    const a = nearOff ? null : near[Math.min(i, near.length - 1)];
    const b = farOff ? null : far[Math.min(i, far.length - 1)];
    if (a && b) {
      spans[i] = distance(a, b) <= AGREE_DISTANCE ? [a, b] : null;
    } else if (nearOff && b) {
      spans[i] = [b, b];
    } else if (farOff && a) {
      spans[i] = [a, a];
    }
  }

  // Text on one side breaks a band for a few rows; bridge it when the rows around it match.
  let previous = -1;
  for (let i = 0; i <= length; i += 1) {
    if (i < length && !spans[i]) {
      continue;
    }

    const gap = i - previous - 1;
    if (gap > 0) {
      const before = previous >= 0 ? spans[previous] : null;
      const after = i < length ? spans[i] : null;
      let fill: Span | null = null;
      // Only a band bridges a gap. Two rule lines around a table row match each other too, but the
      // row between them is not the line's colour.
      const beforeBand = before !== null && runLength(spans, previous, -1) > LINE_MAX;
      const afterBand = after !== null && runLength(spans, i, 1) > LINE_MAX;
      if (before && after && beforeBand && afterBand && gap <= GAP_BRIDGE && distance(spanMid(before), spanMid(after)) <= SAME_DISTANCE) {
        fill = before;
      } else if (before && !after && beforeBand && gap <= GAP_BRIDGE / 2) {
        fill = before;
      } else if (!before && after && afterBand && gap <= GAP_BRIDGE / 2) {
        fill = after;
      }
      if (fill) {
        spans.fill(fill, previous + 1, i);
        keepOneSidedLines(spans, near, far, nearOff, farOff, previous + 1, i, fill);
      }
    }
    previous = i;
  }
  return spans;
}

// Inside a bridged gap, a rule line can still show on the side the text does not touch: keep a
// thin one-sided run that differs from the band so the rule is not cut where text meets it.
function keepOneSidedLines(
  spans: Array<Span | null>,
  near: Array<BackdropRgb | null>,
  far: Array<BackdropRgb | null>,
  nearOff: boolean,
  farOff: boolean,
  from: number,
  to: number,
  fill: Span
): void {
  const fillMid = spanMid(fill);
  const oneSided = (i: number): BackdropRgb | null => {
    const a = nearOff ? null : near[Math.min(i, near.length - 1)];
    const b = farOff ? null : far[Math.min(i, far.length - 1)];
    const value = a ?? b;
    return value && distance(value, fillMid) > SAME_DISTANCE ? value : null;
  };
  let i = from;
  while (i < to) {
    const value = oneSided(i);
    if (!value) {
      i += 1;
      continue;
    }

    let end = i + 1;
    while (end < to && oneSided(end) && distance(oneSided(end) as BackdropRgb, value) <= SAME_DISTANCE) {
      end += 1;
    }
    if (end - i <= LINE_MAX) {
      spans.fill([value, value], i, end);
    }
    i = end;
  }
}

// Thin runs that are darker (or lighter) than the colours on both sides: table rules and borders.
// These win over the other direction's bands so a vertical rule still crosses a horizontal header
// band and vice versa. A gradient changes steadily, so its short runs are not mistaken for lines.
function findLines(spans: Array<Span | null>): Array<Span | null> {
  const length = spans.length;
  const lines: Array<Span | null> = new Array(length).fill(null);
  const level = (span: Span) => {
    const mid = spanMid(span);
    return mid.r + mid.g + mid.b;
  };
  let start = 0;
  while (start < length) {
    const current = spans[start];
    let end = start + 1;
    if (current) {
      while (end < length && spans[end] && distance(spanMid(spans[end] as Span), spanMid(current)) <= SAME_DISTANCE) {
        end += 1;
      }
    } else {
      while (end < length && !spans[end]) {
        end += 1;
      }
    }

    const before = start > 0 ? spans[start - 1] : null;
    const after = end < length ? spans[end] : null;
    if (current && before && after && end - start <= LINE_MAX
      && distance(spanMid(before), spanMid(current)) > SAME_DISTANCE
      && distance(spanMid(after), spanMid(current)) > SAME_DISTANCE
      && Math.sign(level(current) - level(before)) === Math.sign(level(current) - level(after))) {
      lines.fill(current, start, end);
    }
    start = end;
  }
  return lines;
}

function mostCommon(samples: BackdropRgb[]): BackdropRgb | null {
  const counts = new Map<number, number>();
  let bestKey = -1;
  let bestCount = 0;
  for (const sample of samples) {
    const key = rgbKey(sample);
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    if (count > bestCount) {
      bestKey = key;
      bestCount = count;
    }
  }
  return bestKey < 0 ? null : { r: (bestKey >> 16) & 255, g: (bestKey >> 8) & 255, b: bestKey & 255 };
}

// A row layout worth carrying: its ends are one colour (the label cells) and the colour covering
// most of it is another (the value cells), over a run at least PROFILE_MIN_FEATURE wide. A white
// row with a grey box in it does not qualify: its ends are the colour that covers most of it.
function isLayoutProfile(profile: BackdropRgb[]): boolean {
  const first = profile[0];
  const last = profile[profile.length - 1];
  const lengths = new Map<BackdropRgb, number>();
  let longestInner = 0;
  let run = 0;
  for (let i = 0; i < profile.length; i += 1) {
    lengths.set(profile[i], (lengths.get(profile[i]) ?? 0) + 1);
    run = i > 0 && profile[i] === profile[i - 1] ? run + 1 : 1;
    if (distance(profile[i], first) > SAME_DISTANCE && distance(profile[i], last) > SAME_DISTANCE) {
      longestInner = Math.max(longestInner, run);
    }
  }

  let majority = first;
  let majorityLength = 0;
  lengths.forEach((length, color) => {
    if (length > majorityLength) {
      majority = color;
      majorityLength = length;
    }
  });
  return longestInner >= PROFILE_MIN_FEATURE
    && distance(majority, first) > SAME_DISTANCE
    && distance(majority, last) > SAME_DISTANCE;
}

function spanAt(span: Span, amount: number): BackdropRgb {
  return span[0] === span[1] || distance(span[0], span[1]) === 0 ? span[0] : lerp(span[0], span[1], amount);
}

function spanSignature(spans: Array<Span | null>): string {
  const runs: string[] = [];
  let start = 0;
  const keyOf = (span: Span | null) => (span ? `${rgbKey(span[0]).toString(16)}-${rgbKey(span[1]).toString(16)}` : "_");
  for (let i = 1; i <= spans.length; i += 1) {
    if (i === spans.length || keyOf(spans[i]) !== keyOf(spans[start])) {
      runs.push(`${keyOf(spans[start])}x${i - start}`);
      start = i;
    }
  }
  return runs.join(",");
}

function edgeSignature(edge: BackdropRgb[] | null, centers: BackdropRgb[]): string {
  if (!edge) {
    return "-";
  }

  const runs: string[] = [];
  let start = 0;
  for (let i = 1; i <= edge.length; i += 1) {
    if (i === edge.length || edge[i] !== edge[start]) {
      runs.push(`${centers.indexOf(edge[start])}x${i - start}`);
      start = i;
    }
  }
  return runs.join(",");
}

export function estimateBackdrop(ring: BackdropRing): BackdropEstimate | null {
  const width = Math.round(ring.width);
  const height = Math.round(ring.height);
  if (width < 2 || height < 2) {
    return null;
  }

  const samples = [...ring.left, ...ring.right, ...ring.top, ...ring.bottom]
    .filter((sample): sample is BackdropRgb => Boolean(sample));
  const centers = findDominantColors(samples);
  if (centers.length === 0) {
    return null;
  }

  let left = snapEdge(ring.left, centers);
  let right = snapEdge(ring.right, centers);
  let top = snapEdge(ring.top, centers);
  let bottom = snapEdge(ring.bottom, centers);
  // Row layouts are only carried from an edge that was actually read.
  const readTop = top;
  const readBottom = bottom;
  // An edge pressed against the screen border has nothing to read: mirror the opposite edge.
  left ??= right;
  right ??= left;
  top ??= bottom;
  bottom ??= top;
  if (!left && !top) {
    return null;
  }

  const rowColors: Array<BackdropRgb[] | null> = [];
  for (let y = 0; y < height; y += 1) {
    if (!left || !right) {
      rowColors.push(null);
      continue;
    }

    const from = left[Math.min(y, left.length - 1)];
    const to = right[Math.min(y, right.length - 1)];
    if (distance(from, to) > STRIPE_DISTANCE) {
      rowColors.push(null);
      continue;
    }

    rowColors.push([from, to]);
  }

  const columnColors: Array<BackdropRgb[] | null> = [];
  for (let x = 0; x < width; x += 1) {
    if (!top || !bottom) {
      columnColors.push(null);
      continue;
    }

    const from = top[Math.min(x, top.length - 1)];
    const to = bottom[Math.min(x, bottom.length - 1)];
    columnColors.push(distance(from, to) > STRIPE_DISTANCE ? null : [from, to]);
  }

  // The page colour: the most common exact colour around the window.
  const background = mostCommon(samples) ?? centers[0];
  // Two near colours meeting across a row (a grey label cell on the left, the white page on the
  // right) with nothing else to go on: the page colour fills the row rather than a gradient.
  const pickEnds = (from: BackdropRgb, to: BackdropRgb, amount: number): BackdropRgb => {
    if (from === to || distance(from, to) === 0) {
      return from;
    }
    if (distance(from, background) <= SAME_DISTANCE || distance(to, background) <= SAME_DISTANCE) {
      return background;
    }
    return lerp(from, to, amount);
  };

  const offscreen = (edge: Array<BackdropRgb | null>) => edge.length > 0 && edge.every((sample) => !sample);
  const rowSpans = continueAcross(ring.flatLeft, ring.flatRight, offscreen(ring.left), offscreen(ring.right), height);
  const columnSpans = continueAcross(ring.flatTop, ring.flatBottom, offscreen(ring.top), offscreen(ring.bottom), width);
  const rowLines = findLines(rowSpans);
  const columnLines = findLines(columnSpans);

  // A form: the row just above (or below) the window reads label | value | label, and the rows
  // inside start and end with the same label colour. Those rows take that layout instead of the
  // label colour all the way across. The block ends at the first row that starts or ends
  // differently; rule lines and bands inside it keep their own colour.
  const profileRows: Array<BackdropRgb[] | null> = new Array(height).fill(null);
  const carryProfile = (profile: BackdropRgb[] | null, start: number, step: number) => {
    if (!profile || !left || !right || !isLayoutProfile(profile)) {
      return;
    }

    const first = profile[0];
    const last = profile[profile.length - 1];
    for (let y = start; y >= 0 && y < height; y += step) {
      const rowLeft = left[Math.min(y, left.length - 1)];
      const rowRight = right[Math.min(y, right.length - 1)];
      if (distance(rowLeft, first) > AGREE_DISTANCE || distance(rowRight, last) > AGREE_DISTANCE) {
        break;
      }

      const span = rowSpans[y];
      const ownBand = span && (distance(span[0], first) > AGREE_DISTANCE || distance(span[1], last) > AGREE_DISTANCE);
      if (!ownBand && !profileRows[y]) {
        profileRows[y] = profile;
      }
    }
  };
  carryProfile(readTop, 0, 1);
  carryProfile(readBottom, height - 1, -1);

  function colorAt(rawX: number, rawY: number): BackdropRgb {
    const x = Math.min(width - 1, Math.max(0, Math.floor(rawX)));
    const y = Math.min(height - 1, Math.max(0, Math.floor(rawY)));
    const across = x / Math.max(1, width - 1);
    const down = y / Math.max(1, height - 1);
    // Rule lines first so they cross the other direction's bands, then exact flat continuation.
    const rowLine = rowLines[y];
    if (rowLine) {
      return spanAt(rowLine, across);
    }
    const columnLine = columnLines[x];
    if (columnLine) {
      return spanAt(columnLine, down);
    }
    const profile = profileRows[y];
    if (profile) {
      return profile[Math.min(x, profile.length - 1)];
    }
    const rowSpan = rowSpans[y];
    if (rowSpan) {
      return spanAt(rowSpan, across);
    }
    const columnSpan = columnSpans[x];
    if (columnSpan) {
      return spanAt(columnSpan, down);
    }

    // Horizontal bands first: headers, toolbars and page bodies are the common case.
    const row = rowColors[y];
    if (row) {
      return pickEnds(row[0], row[1], across);
    }

    const column = columnColors[x];
    if (column) {
      return pickEnds(column[0], column[1], down);
    }

    // Neither band continues across: take the nearest edge.
    const candidates: Array<[number, BackdropRgb | undefined]> = [
      [x, left?.[Math.min(y, left.length - 1)]],
      [width - 1 - x, right?.[Math.min(y, right.length - 1)]],
      [y, top?.[Math.min(x, top.length - 1)]],
      [height - 1 - y, bottom?.[Math.min(x, bottom.length - 1)]]
    ];
    let best: BackdropRgb = centers[0];
    let bestDistance = Infinity;
    for (const [edgeDistance, color] of candidates) {
      if (color && edgeDistance < bestDistance) {
        best = color;
        bestDistance = edgeDistance;
      }
    }
    return best;
  }

  const signature = [
    `${width}x${height}`,
    centers.map((center) => rgbKey(center).toString(16)).join("."),
    edgeSignature(left, centers),
    edgeSignature(right, centers),
    edgeSignature(top, centers),
    edgeSignature(bottom, centers),
    spanSignature(rowSpans),
    spanSignature(columnSpans),
    profileRows.map((profile) => (profile === readTop ? "t" : profile === readBottom ? "b" : "_")).join(""),
    rgbKey(background).toString(16)
  ].join("|");

  return {
    width,
    height,
    signature,
    colorAt,
    toBgra(): Buffer {
      const buffer = Buffer.alloc(width * height * 4);
      let offset = 0;
      for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
          const color = colorAt(x, y);
          buffer[offset] = color.b;
          buffer[offset + 1] = color.g;
          buffer[offset + 2] = color.r;
          buffer[offset + 3] = 255;
          offset += 4;
        }
      }
      return buffer;
    }
  };
}

// ---------- reading the ring ----------
// Shared by the screen-capture fallback (main process) and the streaming sampler (its own view).

// The ring is read in DIP: skip the pixel touching the window, then median a few pixels outward.
const RING_OUTSET_PX = 1;
const RING_BAND_PX = 3;
// The flat-strip test reads further out: a strip this long that is one colour is background
// (a table rule, a faint band), not the edge of a letter.
const FLAT_STRIP_PX = 12;
const FLAT_STRIP_MIN_PX = 4;
const FLAT_TOLERANCE = 3;
// How far outside the window the ring reaches, in DIP: crop the capture to the window plus this.
export const RING_REACH_PX = RING_OUTSET_PX + Math.max(RING_BAND_PX, FLAT_STRIP_PX) + 1;

export type BackdropBounds = { x: number; y: number; width: number; height: number };

function median(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)];
}

// `readPixel(x, y)` takes screen DIP coordinates and returns null off screen.
export function readRing(
  bounds: BackdropBounds,
  readPixel: (x: number, y: number) => BackdropRgb | null
): { ring: BackdropRing; samples: BackdropRgb[] } {
  const samples: BackdropRgb[] = [];

  // One ring position: the median of the first few pixels outward (for the dominant colours) and,
  // read further out, the strip's colour when the whole strip is flat.
  const readStrip = (pick: (distance: number) => [number, number]): { sample: BackdropRgb | null; flat: BackdropRgb | null } => {
    const strip: BackdropRgb[] = [];
    for (let step = 0; step < FLAT_STRIP_PX; step += 1) {
      const [x, y] = pick(RING_OUTSET_PX + step);
      const pixel = readPixel(x, y);
      if (!pixel) {
        break;
      }
      strip.push(pixel);
    }
    if (strip.length === 0) {
      return { sample: null, flat: null };
    }

    const band = strip.slice(0, RING_BAND_PX);
    const sample = {
      r: median(band.map((pixel) => pixel.r)),
      g: median(band.map((pixel) => pixel.g)),
      b: median(band.map((pixel) => pixel.b))
    };
    samples.push(sample);

    let flat: BackdropRgb | null = null;
    if (strip.length >= FLAT_STRIP_MIN_PX) {
      const first = strip[0];
      const uniform = strip.every((pixel) => Math.abs(pixel.r - first.r) <= FLAT_TOLERANCE
        && Math.abs(pixel.g - first.g) <= FLAT_TOLERANCE
        && Math.abs(pixel.b - first.b) <= FLAT_TOLERANCE);
      flat = uniform
        ? { r: median(strip.map((pixel) => pixel.r)), g: median(strip.map((pixel) => pixel.g)), b: median(strip.map((pixel) => pixel.b)) }
        : null;
    }
    return { sample, flat };
  };

  const width = Math.round(bounds.width);
  const height = Math.round(bounds.height);
  const left: Array<BackdropRgb | null> = [];
  const right: Array<BackdropRgb | null> = [];
  const top: Array<BackdropRgb | null> = [];
  const bottom: Array<BackdropRgb | null> = [];
  const flatLeft: Array<BackdropRgb | null> = [];
  const flatRight: Array<BackdropRgb | null> = [];
  const flatTop: Array<BackdropRgb | null> = [];
  const flatBottom: Array<BackdropRgb | null> = [];
  const push = (strip: { sample: BackdropRgb | null; flat: BackdropRgb | null }, edge: Array<BackdropRgb | null>, flatEdge: Array<BackdropRgb | null>) => {
    edge.push(strip.sample);
    flatEdge.push(strip.flat);
  };
  for (let row = 0; row < height; row += 1) {
    const y = bounds.y + row;
    push(readStrip((distance) => [bounds.x - 1 - distance, y]), left, flatLeft);
    push(readStrip((distance) => [bounds.x + bounds.width + distance, y]), right, flatRight);
  }
  for (let column = 0; column < width; column += 1) {
    const x = bounds.x + column;
    push(readStrip((distance) => [x, bounds.y - 1 - distance]), top, flatTop);
    push(readStrip((distance) => [x, bounds.y + bounds.height + distance]), bottom, flatBottom);
  }

  return { ring: { width, height, left, right, top, bottom, flatLeft, flatRight, flatTop, flatBottom }, samples };
}
