// The only file (with tools.ts) that imports Cornerstone: swap the render engine here without touching the UI.
import { cache, Enums, eventTarget, imageLoader, imageLoadPoolManager, init as csInit, metaData, RenderingEngine, utilities as csUtils, type Types } from "@cornerstonejs/core";
import dicomImageLoader from "@cornerstonejs/dicom-image-loader";
import { init as toolsInit } from "@cornerstonejs/tools";
import { utilities as metadataUtils } from "@cornerstonejs/metadata";
import { getSeriesFrames, type FrameRef } from "@view/dicom-client";
import { orientation, type Orient } from "./orientation";
import type { SeriesGeometry } from "./sync";
import { CT_PRESETS, fromWindow, toWindow } from "./presets";
import { describeLoadError } from "./load-error";
import { spacingOf, type PixelSpacing } from "./scale";

let ready: Promise<void> | null = null;

const MiB = 1024 * 1024;
/** Decoded-image LRU ceiling (Cornerstone evicts least-recently-used beyond it): ~20% of the device RAM, between 256 MiB and 1 GiB. */
export function cacheBytes(deviceMemoryGb: number | undefined = (navigator as Navigator & { deviceMemory?: number }).deviceMemory): number {
  if (!deviceMemoryGb) return 768 * MiB; // API missing (Firefox/Safari): keep a middle ground
  return Math.max(256 * MiB, Math.min(1024 * MiB, Math.round(deviceMemoryGb * 1024 * 0.2) * MiB));
}
const PREFETCH_AHEAD = 8;
const PREFETCH_BEHIND = 2;
const MAX_SERIES_CACHED = 40; // series whose frame lists/instance JSON are kept (oldest dropped first)

function assertWebGL2() {
  if (!document.createElement("canvas").getContext("webgl2"))
    throw new Error("Este navegador/GPU não suporta WebGL2, necessário para exibir imagens.");
}

/** Idempotent engine bootstrap. */
export function initRender(): Promise<void> {
  ready ??= (async () => {
    assertWebGL2();
    await csInit();
    toolsInit();
    // decode in parallel on the cores we have, leaving one for the UI thread
    dicomImageLoader.init({ maxWebWorkers: Math.max(2, Math.min((navigator.hardwareConcurrency || 4) - 1, 6)) });
    // slices the reader is waiting for come first; prefetch and thumbnails must never starve them
    imageLoadPoolManager.setMaxSimultaneousRequests(Enums.RequestType.Interaction, 8);
    imageLoadPoolManager.setMaxSimultaneousRequests(Enums.RequestType.Prefetch, 6);
    imageLoadPoolManager.setMaxSimultaneousRequests(Enums.RequestType.Thumbnail, 2);
    cache.setMaxCacheSize(cacheBytes());
  })().catch((e) => {
    ready = null; // allow retry after a failed init
    throw e;
  });
  return ready;
}

// Raw DICOM-JSON per imageId: source of PixelSpacing/ImagerPixelSpacing (read directly so we never guess a default).
const instanceOf = new Map<string, FrameRef["instance"]>();

// Series metadata is needed by both the viewport and its sidebar thumbnail: fetch it once per series.
const framesCache = new Map<string, Promise<FrameRef[]>>();
const seriesIds = new Map<string, string[]>(); // series key -> its imageIds (to drop instanceOf entries on eviction)

function seriesFrames(base: string, studyUid: string, seriesUid: string): Promise<FrameRef[]> {
  const key = `${studyUid}/${seriesUid}`;
  let p = framesCache.get(key);
  if (p) {
    framesCache.delete(key); // re-insert: Map order = recency, so the oldest series is the one evicted
    framesCache.set(key, p);
    return p;
  }
  p = getSeriesFrames(base, studyUid, seriesUid).then(async (all) => {
    // drop non-image instances (SR, PR, KO...): no Rows/Columns means nothing to draw
    const frames = all.filter((f) => f.instance["00280010"] && f.instance["00280011"]);
    frames.forEach((f) => instanceOf.set(f.imageId, f.instance));
    // register in slices so a 1000-instance series does not freeze the main thread in one long task
    for (let i = 0; i < frames.length; i += 100) {
      await Promise.all(frames.slice(i, i + 100).map((f) => metadataUtils.addDicomWebInstance(f.imageId, f.instance as Record<string, unknown>)));
      if (i + 100 < frames.length) await new Promise((r) => setTimeout(r, 0));
    }
    seriesIds.set(key, frames.map((f) => f.imageId));
    return frames;
  });
  p.catch(() => framesCache.delete(key)); // do not cache failures
  framesCache.set(key, p);
  while (framesCache.size > MAX_SERIES_CACHED) {
    const oldest = framesCache.keys().next().value as string;
    framesCache.delete(oldest);
    for (const id of seriesIds.get(oldest) ?? []) instanceOf.delete(id); // raw instance JSON is the heavy part
    seriesIds.delete(oldest);
  }
  return p;
}

export const clearSeriesCache = () => { framesCache.clear(); seriesIds.clear(); instanceOf.clear(); };

/** Registers metadata for the series and returns its ordered imageIds. */
export async function loadSeries(base: string, studyUid: string, seriesUid: string, signal?: AbortSignal): Promise<string[]> {
  await initRender();
  const frames = await seriesFrames(base, studyUid, seriesUid);
  signal?.throwIfAborted();
  if (frames.length === 0) throw new Error("A série não contém imagens exibíveis (pode ser relatório, apresentação ou outro objeto não-imagem).");
  return frames.map((f) => f.imageId);
}

/** Grayscale thumbnail pixels: window = 1st..99th percentile, so it works whatever window the DICOM carries. */
export function windowToBytes(values: ArrayLike<number>, invert: boolean, win?: { lo: number; hi: number }): Uint8ClampedArray {
  if (win) {
    const out = new Uint8ClampedArray(values.length);
    const span = win.hi - win.lo || 1;
    for (let i = 0; i < values.length; i++) { const g = ((values[i]! - win.lo) / span) * 255; out[i] = invert ? 255 - g : g; }
    return out;
  }
  const n = values.length;
  const step = Math.max(1, Math.floor(n / 4096));
  const sample: number[] = [];
  for (let i = 0; i < n; i += step) { const v = values[i]!; if (Number.isFinite(v)) sample.push(v); }
  sample.sort((x, y) => x - y);
  const lo = sample[Math.floor(sample.length * 0.01)] ?? 0;
  let hi = sample[Math.floor(sample.length * 0.99)] ?? lo + 1;
  if (hi <= lo) hi = lo + 1;
  const out = new Uint8ClampedArray(n);
  for (let i = 0; i < n; i++) {
    const g = ((values[i]! - lo) / (hi - lo)) * 255;
    out[i] = invert ? 255 - g : g;
  }
  return out;
}

/** DICOMweb "rendered" JPEG of one single-frame instance, letterboxed into the canvas. False = unsupported/failed: use the decode path. */
async function paintRendered(base: string, studyUid: string, seriesUid: string, f: FrameRef, ctx: CanvasRenderingContext2D, W: number, H: number): Promise<boolean> {
  const sop = f.instance["00080018"]?.Value?.[0];
  const frames = f.instance["00280008"]?.Value?.[0];
  if (typeof sop !== "string" || (frames != null && Number(frames) > 1)) return false; // multiframe: the per-frame URL differs
  try {
    const enc = encodeURIComponent;
    const r = await fetch(`${base}/studies/${enc(studyUid)}/series/${enc(seriesUid)}/instances/${enc(sop)}/rendered?viewport=${W},${H}`, {
      credentials: "include", headers: { Accept: "image/jpeg" },
    });
    if (!r.ok || !(r.headers.get("content-type") ?? "").startsWith("image/")) return false;
    const bmp = await createImageBitmap(await r.blob());
    try {
      const s = Math.min(W / bmp.width, H / bmp.height);
      const dw = Math.max(1, Math.round(bmp.width * s)), dh = Math.max(1, Math.round(bmp.height * s));
      ctx.fillStyle = "#000";
      ctx.fillRect(0, 0, W, H);
      ctx.drawImage(bmp, Math.round((W - dw) / 2), Math.round((H - dh) / 2), dw, dh);
    } finally {
      bmp.close();
    }
    return true;
  } catch {
    return false;
  }
}

/** Paints the middle image of a series into `canvas` (sidebar preview). Rejects for non-image series. */
export async function renderThumbnail(base: string, studyUid: string, seriesUid: string, canvas: HTMLCanvasElement): Promise<void> {
  await initRender();
  const frames = await seriesFrames(base, studyUid, seriesUid);
  const f = frames[Math.floor(frames.length / 2)];
  if (!f) throw new Error("Série sem imagens.");
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas indisponível.");
  const { width: W, height: H } = canvas;
  // Fast path: the PACS renders a small JPEG (a few KB) instead of us downloading, decoding and windowing the full frame.
  // CT is the exception: the PACS normalises by min/max (padding included), which washes the thumbnail out, so we window it ourselves.
  const isCT = f.instance["00080060"]?.Value?.[0] === "CT";
  if (!isCT && await paintRendered(base, studyUid, seriesUid, f, ctx, W, H)) return;
  const img = await imageLoader.loadAndCacheImage(f.imageId);
  const scale = Math.min(W / img.columns, H / img.rows);
  const dw = Math.max(1, Math.round(img.columns * scale));
  const dh = Math.max(1, Math.round(img.rows * scale));
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, W, H);
  if (img.color) {
    ctx.drawImage(img.getCanvas(), (W - dw) / 2, (H - dh) / 2, dw, dh);
    return;
  }
  const px = img.getPixelData();
  const scaled = !!img.preScale?.scaled; // already in modality units (e.g. HU)
  // DICOM JSON carries DS values (RescaleSlope/Intercept) as strings: coerce, or "px * slope + intercept" turns into NaN (black thumbnail)
  const num = (v: unknown, fallback: number) => { const n = Number(v); return Number.isFinite(n) ? n : fallback; };
  const slope = scaled ? 1 : num(img.slope, 1);
  const intercept = scaled ? 0 : num(img.intercept, 0);
  const values = new Float32Array(px.length);
  for (let i = 0; i < px.length; i++) values[i] = px[i]! * slope + intercept;
  // the instance's own window (in modality units, like `values`); a missing or absurdly wide one falls back to percentiles
  const n0 = (v: unknown) => Number(Array.isArray(v) ? v[0] : v);
  const dww = n0(f.instance["00281051"]?.Value), dwc = n0(f.instance["00281050"]?.Value);
  const win = dww > 1 && dww <= 4000 && Number.isFinite(dwc) ? { lo: dwc - dww / 2, hi: dwc + dww / 2 } : undefined;
  const bytes = windowToBytes(values, !!img.invert, win);
  const out = ctx.createImageData(dw, dh);
  for (let y = 0; y < dh; y++) {
    const sy = Math.min(img.rows - 1, Math.floor(y / scale));
    for (let x = 0; x < dw; x++) {
      const g = bytes[sy * img.columns + Math.min(img.columns - 1, Math.floor(x / scale))]!;
      const o = (y * dw + x) * 4;
      out.data[o] = out.data[o + 1] = out.data[o + 2] = g;
      out.data[o + 3] = 255;
    }
  }
  ctx.putImageData(out, Math.round((W - dw) / 2), Math.round((H - dh) / 2));
}

export interface ViewState {
  index: number;
  count: number;
  /** window width/center; null until the first image is rendered */
  ww: number | null;
  wc: number | null;
  zoom: number;
  rotation: number;
  flipH: boolean;
  flipV: boolean;
  invert: boolean;
  orient: Orient | null;
  /** canvas-pixel pan, for synchronisation */
  pan: [number, number];
  imageId: string | null;
  /** mm per pixel of the current image; null = uncalibrated (never show mm). kind "proj" = ImagerPixelSpacing (detector plane) */
  spacing: PixelSpacing | null;
  /** on-screen pixels per mm along rows (for the scale bar); null when spacing is null or the viewport has no size */
  pxPerMm: number | null;
  /** the slice being scrolled to is still downloading/decoding (the previous one stays on screen) */
  loading: boolean;
}

const EMPTY: ViewState = { index: 0, count: 0, ww: null, wc: null, zoom: 1, rotation: 0, flipH: false, flipV: false, invert: false, orient: null, pan: [0, 0], imageId: null, spacing: null, pxPerMm: null, loading: false };

// One RenderingEngine for every viewport (what Cornerstone expects): one engine per cell breaks vtk's shared GL state
// and leaves some viewports blank. Reference-counted so it is released when the last viewport goes away.
const ENGINE_ID = "view-engine";
let sharedEngine: RenderingEngine | null = null;
let engineRefs = 0;

function acquireEngine(): RenderingEngine {
  sharedEngine ??= new RenderingEngine(ENGINE_ID);
  engineRefs++;
  return sharedEngine;
}

function releaseEngine() {
  if (--engineRefs > 0) return;
  engineRefs = 0;
  sharedEngine?.destroy();
  sharedEngine = null;
  cache.purgeCache(); // last viewport closed: free decoded images
}

export class StackView {
  private engine: RenderingEngine;
  private viewport!: Types.IStackViewport;
  readonly viewportId = `vp-${crypto.randomUUID()}`;
  readonly engineId = ENGINE_ID;
  private listeners = new Set<(s: ViewState) => void>();
  private off: Array<() => void> = [];
  // own counter: the viewport's index lags behind while a slice is still loading
  private idx = 0;
  private lastDir = 1;
  private ids: string[] = [];
  // Scrolling onto a slice that is not decoded yet: wait for it (spinner) instead of letting further scroll steps skip it.
  private waitFor: number | null = null;
  private queued = 0; // steps asked for while waiting (capped: do not replay a long burst later)

  /** Use instead of `new`: Cornerstone must be initialised before a RenderingEngine exists. */
  static async create(element: HTMLDivElement): Promise<StackView> {
    await initRender();
    return new StackView(element);
  }

  private constructor(private element: HTMLDivElement) {
    this.engine = acquireEngine();
    this.engine.enableElement({ viewportId: this.viewportId, type: Enums.ViewportType.STACK, element });
    this.viewport = this.engine.getViewport(this.viewportId) as Types.IStackViewport;

    const onImage = (e: Event) => {
      const d = (e as CustomEvent<{ imageIdIndex?: number }>).detail;
      if (typeof d?.imageIdIndex === "number") {
        this.idx = d.imageIdIndex; this.prefetch();
        if (this.waitFor === d.imageIdIndex) this.settle();
      }
      this.emitSoon();
    };
    // a slice that fails to load must not leave the viewport waiting forever
    const onFail = (e: Event) => {
      const id = (e as CustomEvent<{ imageId?: string }>).detail?.imageId;
      if (this.waitFor !== null && id && id === this.ids[this.waitFor]) { this.queued = 0; this.waitFor = null; this.emitSoon(); }
    };
    eventTarget.addEventListener(Enums.Events.IMAGE_LOAD_FAILED, onFail);
    this.off.push(() => eventTarget.removeEventListener(Enums.Events.IMAGE_LOAD_FAILED, onFail));
    // wheel: one slice per notch, in order, waiting for slices that are still loading (replaces Cornerstone's scroll-on-wheel)
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || !this.ids.length) return;
      e.preventDefault();
      if (e.deltaY) this.scrollBy(e.deltaY > 0 ? 1 : -1);
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    this.off.push(() => element.removeEventListener("wheel", onWheel));
    const onView = () => this.emitSoon();
    const evs: Array<[string, (e: Event) => void]> = [
      [Enums.Events.STACK_NEW_IMAGE, onImage],
      [Enums.Events.VOI_MODIFIED, onView],
      [Enums.Events.CAMERA_MODIFIED, onView],
    ];
    for (const [n, f] of evs) {
      element.addEventListener(n, f);
      this.off.push(() => element.removeEventListener(n, f));
    }

    // Cornerstone does not watch the element size: without this the canvas is stretched by CSS while its drawing
    // buffer keeps the old size, which deforms the image. Resize on the next frame and keep zoom/pan so it stays proportional.
    // A hidden viewport (another one maximised, or only the active one shown on phones) has size 0: the engine resizes
    // every viewport whenever any one changes, which ruins the hidden one's zoom/pan. Remember its camera while hidden
    // and put it back when it shows again, so each image comes back exactly as the user left it.
    let frame = 0;
    let hiddenCam: { cam: Types.ICamera; zoom: number; pan: Types.Point2 } | null = null;
    const ro = new ResizeObserver(() => {
      if ((element.clientWidth === 0 || element.clientHeight === 0) && !hiddenCam && this.ids.length) {
        hiddenCam = { cam: this.viewport.getCamera(), zoom: this.viewport.getZoom(), pan: this.viewport.getPan() };
      }
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (element.clientWidth > 0 && element.clientHeight > 0) {
          this.engine.resize(true, true);
          if (hiddenCam) {
            const h = hiddenCam;
            hiddenCam = null;
            this.viewport.setCamera(h.cam);
            this.viewport.setZoom(h.zoom);
            this.viewport.setPan(h.pan);
          }
          this.engine.render(); // resizing clears the canvases of every viewport
        }
      });
    });
    ro.observe(element);
    this.off.push(() => { cancelAnimationFrame(frame); ro.disconnect(); });
  }

  subscribe(fn: (s: ViewState) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  state(): ViewState {
    if (!this.ids.length) return EMPTY;
    const imageId = this.ids[this.idx] ?? null;
    const props = this.viewport.getProperties();
    const cam = this.viewport.getCamera();
    const r = this.rescale;
    const voi = props.voiRange ? toWindow(props.voiRange.lower * r.slope + r.intercept, props.voiRange.upper * r.slope + r.intercept) : null;
    const plane = imageId ? (metaData.get("imagePlaneModule", imageId) as { rowCosines?: number[]; columnCosines?: number[] } | undefined) : undefined;
    const rotation = this.viewport.getRotation?.() ?? 0;
    const pan = this.viewport.getPan?.() ?? [0, 0];
    const flipH = !!cam.flipHorizontal;
    const flipV = !!cam.flipVertical;
    const orient = plane?.rowCosines?.length === 3 && plane.columnCosines?.length === 3
      ? orientation(plane.rowCosines as [number, number, number], plane.columnCosines as [number, number, number], rotation, flipH, flipV)
      : null;
    const spacing = imageId ? spacingOf(instanceOf.get(imageId)) : null;
    return {
      index: this.idx, count: this.ids.length, ww: voi?.ww ?? null, wc: voi?.wc ?? null,
      zoom: this.viewport.getZoom?.() ?? 1, rotation, flipH, flipV, invert: !!props.invert, orient, pan: [pan[0] ?? 0, pan[1] ?? 0], imageId,
      spacing, pxPerMm: spacing ? this.pxPerMm(cam, spacing) : null, loading: this.waitFor !== null,
    };
  }

  // Screen px per world unit = height / (2 * parallelScale); a row is imageData.spacing[1] world units, spacing.row mm.
  private pxPerMm(cam: { parallelScale?: number }, sp: PixelSpacing): number | null {
    const world = this.viewport.getImageData?.()?.spacing?.[1];
    const h = this.element.clientHeight;
    if (!cam.parallelScale || !world || !h) return null;
    return ((h / (2 * cam.parallelScale)) * world) / sp.row;
  }

  /** Subscribes to image decode/download failures of this stack, already worded in Portuguese. */
  onLoadError(fn: (message: string, imageId: string) => void): () => void {
    const h = (e: Event) => {
      const d = (e as CustomEvent<{ imageId?: string; error?: unknown }>).detail;
      if (d?.imageId && this.ids.includes(d.imageId)) fn(describeLoadError(d.error), d.imageId);
    };
    eventTarget.addEventListener(Enums.Events.IMAGE_LOAD_FAILED, h);
    return () => eventTarget.removeEventListener(Enums.Events.IMAGE_LOAD_FAILED, h);
  }

  private emit() {
    cancelAnimationFrame(this.emitFrame);
    this.emitFrame = 0;
    const s = this.state();
    this.listeners.forEach((l) => l(s));
  }

  // Cornerstone fires VOI/camera/new-image events many times per drag or scroll tick; state() reads the viewport
  // and React re-renders on every call, so coalesce the event-driven ones into one notification per frame.
  private emitFrame = 0;
  private emitSoon() {
    if (this.emitFrame) return;
    this.emitFrame = requestAnimationFrame(() => { this.emitFrame = 0; this.emit(); });
  }

  async show(imageIds: string[]) {
    this.ids = imageIds;
    this.waitFor = null;
    this.queued = 0;
    try {
      await this.viewport.setStack(imageIds, 0);
    } catch (e) {
      this.ids = [];
      throw new Error(describeLoadError(e));
    }
    this.idx = 0;
    await this.applyDefaultWindow();
    this.viewport.render();
    this.prefetch();
    this.emit();
  }

  get index() { return this.idx; }
  get count() { return this.ids.length; }
  get imageIds() { return this.ids; }
  get currentElement() { return this.element; }

  /** Jumps to a slice (clamped) and returns the index actually shown. */
  goTo(i: number): number {
    const n = Math.max(0, Math.min(this.count - 1, Math.round(i)));
    if (n !== this.idx) {
      this.lastDir = n > this.idx ? 1 : -1;
      this.idx = n;
      this.queued = 0;
      // not decoded yet: flag it so the UI shows the loader until Cornerstone reports this slice
      const id = this.ids[n];
      this.waitFor = id && !cache.getImage(id) ? n : null;
      // STACK_NEW_IMAGE alone does not always report the awaited slice: the load promise also ends the wait (spinner)
      const arrived = () => { if (this.waitFor === n && this.ids[n] === id) { this.settle(); this.emitSoon(); } };
      void Promise.resolve(this.viewport.setImageIdIndex(n)).then(arrived, arrived);
      this.prefetch();
      this.emit();
    }
    return n;
  }

  /** One step in order. While the target slice is still loading, further steps wait (at most 2) instead of skipping it. */
  scrollBy(delta: number): number {
    if (this.waitFor !== null) {
      this.queued = Math.max(-2, Math.min(2, this.queued + delta));
      return this.idx;
    }
    return this.goTo(this.idx + delta);
  }

  /** The awaited slice is on screen: replay one queued step, if any. */
  private settle() {
    this.waitFor = null;
    const q = this.queued;
    this.queued = 0;
    if (q) this.scrollBy(Math.sign(q));
  }

  /** Warm the cache a few slices ahead in the scroll direction (bounded; Cornerstone's LRU caps memory). */
  private prefetch() {
    const want = (k: number) => this.ids[this.idx + k];
    // nearest first (lower priority number = earlier), scroll direction first, a couple of slices behind for back-scrolling
    const order: number[] = [];
    for (let k = 1; k <= PREFETCH_AHEAD; k++) order.push(k * this.lastDir);
    for (let k = 1; k <= PREFETCH_BEHIND; k++) order.push(-k * this.lastDir);
    order.forEach((off, rank) => {
      const id = want(off);
      if (!id || cache.getImageLoadObject(id)) return; // already cached or loading
      imageLoadPoolManager.addRequest(
        () => imageLoader.loadAndCacheImage(id).then(() => undefined, () => undefined),
        Enums.RequestType.Prefetch, { imageId: id }, rank,
      );
    });
  }

  /** Modality units (HU) -> stored values, when the loader left the pixels unscaled (identity otherwise). */
  private rescale = { slope: 1, intercept: 0 };
  private toStored(lower: number, upper: number) {
    const { slope, intercept } = this.rescale;
    return { lower: (lower - intercept) / slope, upper: (upper - intercept) / slope };
  }

  setWindow(ww: number, wc: number) {
    const { lower, upper } = fromWindow(ww, wc);
    this.viewport.setProperties({ voiRange: this.toStored(lower, upper) });
    this.viewport.render();
    this.emit();
  }

  toggleInvert() {
    this.viewport.setProperties({ invert: !this.viewport.getProperties().invert });
    this.viewport.render();
    this.emit();
  }

  rotate(deltaDeg: number) {
    const p = this.viewport.getViewPresentation();
    this.viewport.setViewPresentation({ ...p, rotation: (((p.rotation ?? 0) + deltaDeg) % 360 + 360) % 360 });
    this.viewport.render();
    this.emit();
  }

  flip(axis: "h" | "v") {
    const c = this.viewport.getCamera();
    this.viewport.setCamera(axis === "h" ? { flipHorizontal: !c.flipHorizontal } : { flipVertical: !c.flipVertical });
    this.viewport.render();
    this.emit();
  }

  /**
   * Cornerstone falls back to the min/max of the pixels (washed out on a CT) when it does not pick up the window from the
   * metadata. Apply the DICOM window ourselves (CT soft tissue when it is missing/too wide). When the loader did not
   * rescale the pixels (preScale), the window is converted from modality units back to stored values.
   */
  private async applyDefaultWindow() {
    this.rescale = { slope: 1, intercept: 0 };
    const id = this.ids[0];
    if (!id) return;
    const inst = instanceOf.get(id);
    const modality = inst?.["00080060"]?.Value?.[0]
      ?? (metaData.get("generalSeriesModule", id) as { modality?: string } | undefined)?.modality;
    const num = (v: unknown) => { const n = Number(Array.isArray(v) ? v[0] : v); return Number.isFinite(n) ? n : NaN; };
    let ww = num(inst?.["00281051"]?.Value), wc = num(inst?.["00281050"]?.Value);
    const valid = ww > 1 && Number.isFinite(wc) && (modality !== "CT" || ww <= 4000);
    if (!valid) {
      if (modality !== "CT") return; // other modalities keep Cornerstone's default
      ww = CT_PRESETS[0]!.ww; wc = CT_PRESETS[0]!.wc;
    }
    this.rescale = { slope: 1, intercept: 0 };
    try {
      const img = cache.getImage(id) ?? await imageLoader.loadAndCacheImage(id);
      if (!img.preScale?.scaled) this.rescale = { slope: num(img.slope) || 1, intercept: num(img.intercept) || 0 };
    } catch { /* keep identity; the image failure is reported elsewhere */ }
    this.setWindow(ww, wc);
  }

  /** Back to the default window, zoom, pan, rotation and flips. */
  reset() {
    this.viewport.resetProperties();
    void this.applyDefaultWindow().then(() => { this.viewport.render(); this.emit(); });
    this.viewport.resetCamera();
    const c = this.viewport.getCamera();
    if (c.flipHorizontal || c.flipVertical) this.viewport.setCamera({ flipHorizontal: false, flipVertical: false });
    this.viewport.setViewPresentation({ ...this.viewport.getViewPresentation(), rotation: 0 });
    this.viewport.render();
    this.emit();
  }

  setZoomPan(zoom: number, pan: [number, number]) {
    this.viewport.setZoom(zoom);
    this.viewport.setPan(pan);
    this.viewport.render();
    this.emit();
  }

  private geom: { ids: string[]; g: SeriesGeometry | null } | null = null;
  /** Patient-space geometry of the shown series (cached per stack); null when the metadata lacks orientation. */
  geometry(): SeriesGeometry | null {
    if (this.geom?.ids === this.ids) return this.geom.g;
    type Plane = { rowCosines?: number[]; columnCosines?: number[]; imagePositionPatient?: number[]; frameOfReferenceUID?: string };
    const planes = this.ids.map((id) => metaData.get("imagePlaneModule", id) as Plane | undefined);
    const p0 = planes[0];
    const v3 = (a?: number[]) => (a?.length === 3 && a.every(Number.isFinite) ? ([a[0]!, a[1]!, a[2]!] as [number, number, number]) : null);
    const row = v3(p0?.rowCosines), col = v3(p0?.columnCosines);
    const g = row && col ? { frameOfReference: p0?.frameOfReferenceUID || null, row, col, positions: planes.map((p) => v3(p?.imagePositionPatient)) } : null;
    this.geom = { ids: this.ids, g };
    return g;
  }

  /** Pixel value under a canvas point (CSS px relative to the element): HU for CT; null outside the image. */
  probe(x: number, y: number): { value: number; col: number; row: number; unit: string } | null {
    const imageId = this.ids[this.idx];
    const img = this.viewport.getImageData?.();
    if (!imageId || !img?.imageData) return null;
    const [i, j] = csUtils.transformWorldToIndex(img.imageData, this.viewport.canvasToWorld([x, y]));
    const [w, h] = img.dimensions;
    if (i == null || j == null || i < 0 || j < 0 || i >= w || j >= h) return null;
    const raw = img.voxelManager ? (img.voxelManager.getAtIJK(i, j, 0) as unknown) : img.scalarData?.[j * w + i];
    if (typeof raw !== "number") return null; // colour images: no single value
    let value = raw;
    if (!img.preScale?.scaled) {
      const lut = metaData.get("modalityLutModule", imageId) as { rescaleSlope?: number; rescaleIntercept?: number } | undefined;
      value = raw * (Number(lut?.rescaleSlope) || 1) + (Number(lut?.rescaleIntercept) || 0); // DS values may arrive as strings
    }
    return { value, col: i, row: j, unit: img.metadata?.Modality === "CT" ? "HU" : "" };
  }

  /** Fit to the viewport without touching window/level. */
  fit() {
    this.viewport.resetCamera();
    this.viewport.render();
    this.emit();
  }

  render() { this.viewport.render(); }

  /** Releases GL resources and decoded images so the next study starts clean. */
  destroy() {
    cancelAnimationFrame(this.emitFrame);
    this.off.forEach((f) => f());
    this.listeners.clear();
    this.engine.disableElement(this.viewportId);
    releaseEngine();
  }
}
