import {
  BBox,
  BoardElement,
  ImageItem,
  PaperTemplate,
  Point,
  ShapeItem,
  StrokeItem,
} from '../types/inkboard';
import type { PptxSlide } from '../types/pptx';
import { bboxesIntersect, getElementBBox, translateElement, uid } from './geometry';
import { renderPptxSlideToDataUrl } from './pptxImport';
import {
  drawRealisticBoardSurface,
  drawTemplatePattern,
  getTemplateColors,
  renderElement,
} from './renderer';

export interface RegionClipboardData {
  dataUrl: string;
  pngDataUrl: string;
  width: number;
  height: number;
  blobSize?: number;
  createdAt: number;
}

let regionClipboard: RegionClipboardData | null = null;
let vectorClipboard: BoardElement[] | null = null;
const clipboardListeners = new Set<() => void>();

export function getRegionClipboard(): RegionClipboardData | null {
  return regionClipboard;
}

export function setRegionClipboard(data: RegionClipboardData | null): void {
  regionClipboard = data;
  if (data) {
    vectorClipboard = null;
  }
  clipboardListeners.forEach((fn) => fn());
}

export function getVectorClipboard(): BoardElement[] | null {
  return vectorClipboard;
}

export function setVectorClipboard(items: BoardElement[] | null): void {
  vectorClipboard = items && items.length > 0 ? items : null;
  clipboardListeners.forEach((fn) => fn());
}

export function cloneVectorElementsForPaste(
  items: BoardElement[],
  dx = 24,
  dy = 24
): BoardElement[] {
  return items.map((el) => ({
    ...translateElement(JSON.parse(JSON.stringify(el)) as BoardElement, dx, dy),
    id: uid(el.type),
  }));
}

export function subscribeRegionClipboard(listener: () => void): () => void {
  clipboardListeners.add(listener);
  return () => {
    clipboardListeners.delete(listener);
  };
}

export function loadImageAsync(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    if (!src) {
      resolve(null);
      return;
    }
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

function encodeCanvasForBoard(
  canvas: HTMLCanvasElement,
  preferOpaque: boolean
): string {
  try {
    const png = canvas.toDataURL('image/png');
    if (png.length <= 220_000) return png;
  } catch {
    // Fallback below
  }

  let targetCanvas = canvas;
  if (!preferOpaque) {
    const whiteBg = document.createElement('canvas');
    whiteBg.width = canvas.width;
    whiteBg.height = canvas.height;
    const wctx = whiteBg.getContext('2d');
    if (wctx) {
      wctx.fillStyle = '#FFFFFF';
      wctx.fillRect(0, 0, whiteBg.width, whiteBg.height);
      wctx.drawImage(canvas, 0, 0);
      targetCanvas = whiteBg;
    }
  }

  const qualities = [0.92, 0.84, 0.75, 0.62];
  for (const q of qualities) {
    const jpg = targetCanvas.toDataURL('image/jpeg', q);
    if (jpg.length <= 240_000) return jpg;
  }
  return targetCanvas.toDataURL('image/jpeg', 0.52);
}

export async function copyDataUrlToSystemClipboard(
  dataUrl: string
): Promise<{ ok: boolean; blobSize?: number }> {
  if (
    typeof navigator === 'undefined' ||
    !navigator.clipboard ||
    typeof navigator.clipboard.write !== 'function' ||
    typeof ClipboardItem === 'undefined'
  ) {
    return { ok: false };
  }

  try {
    let pngDataUrl = dataUrl;
    if (!dataUrl.startsWith('data:image/png')) {
      const img = await loadImageAsync(dataUrl);
      if (img) {
        const c = document.createElement('canvas');
        c.width = img.naturalWidth || img.width;
        c.height = img.naturalHeight || img.height;
        const ctx = c.getContext('2d');
        if (ctx) {
          ctx.drawImage(img, 0, 0);
          pngDataUrl = c.toDataURL('image/png');
        }
      }
    }
    const res = await fetch(pngDataUrl);
    const blob = await res.blob();
    const pngBlob =
      blob.type === 'image/png' ? blob : new Blob([blob], { type: 'image/png' });
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
    return { ok: true, blobSize: pngBlob.size };
  } catch {
    return { ok: false };
  }
}

export function downloadRegionDataUrl(dataUrl: string, filename: string): void {
  const a = document.createElement('a');
  a.href = dataUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export interface CaptureBoardRegionOptions {
  elements: BoardElement[];
  template: PaperTemplate;
  gridSize?: number;
  box: BBox;
  hideLockedImages?: boolean;
  includeBackground?: boolean;
  maxDim?: number;
}

export async function captureBoardPageRegion(
  opts: CaptureBoardRegionOptions
): Promise<RegionClipboardData | null> {
  const {
    elements,
    template,
    gridSize = 32,
    box,
    hideLockedImages = false,
    includeBackground = true,
    maxDim = 1400,
  } = opts;

  if (box.width < 2 || box.height < 2) return null;

  const scale = Math.max(
    1,
    Math.min(2, maxDim / Math.max(box.width, box.height, 1))
  );
  const cw = Math.max(1, Math.round(box.width * scale));
  const ch = Math.max(1, Math.round(box.height * scale));

  const canvas = document.createElement('canvas');
  canvas.width = cw;
  canvas.height = ch;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  // Preload intersecting images so renderElement renders synchronously
  const imgCache = new Map<string, HTMLImageElement>();
  const intersectingImages = elements.filter(
    (el): el is ImageItem =>
      el.type === 'image' &&
      !(hideLockedImages && el.locked) &&
      bboxesIntersect(getElementBBox(el), box)
  );
  await Promise.all(
    intersectingImages.map(async (imgEl) => {
      if (imgCache.has(imgEl.src)) return;
      const loaded = await loadImageAsync(imgEl.src);
      if (loaded) imgCache.set(imgEl.src, loaded);
    })
  );

  ctx.save();
  ctx.scale(scale, scale);
  ctx.translate(-box.x, -box.y);

  if (includeBackground) {
    const tpl = getTemplateColors(template);
    drawRealisticBoardSurface(ctx, template, box.x, box.y, box.width, box.height);
    drawTemplatePattern(
      ctx,
      template,
      tpl.line,
      gridSize,
      box.x,
      box.y,
      box.width,
      box.height
    );
  }

  for (const el of elements) {
    if (hideLockedImages && el.type === 'image' && el.locked) continue;
    if (!bboxesIntersect(getElementBBox(el), box)) continue;
    renderElement(ctx, el, imgCache);
  }
  ctx.restore();

  const pngDataUrl = canvas.toDataURL('image/png');
  const dataUrl = encodeCanvasForBoard(canvas, includeBackground);
  return {
    dataUrl,
    pngDataUrl,
    width: Math.round(box.width),
    height: Math.round(box.height),
    createdAt: Date.now(),
  };
}

/**
 * Capture a region of a live PowerPoint slide stage (including current animations) + InkBoard annotations overlay.
 */
export async function capturePptxStageRegion(opts: {
  stageEl: HTMLElement | null;
  slide: PptxSlide;
  stepIndex: number;
  overlayElements: BoardElement[];
  box: BBox;
  slideW: number;
  slideH: number;
}): Promise<RegionClipboardData | null> {
  const { stageEl, slide, overlayElements, box, slideW, slideH } = opts;
  if (box.width < 2 || box.height < 2) return null;

  const scale = Math.max(
    1,
    Math.min(2, 1400 / Math.max(box.width, box.height, 1))
  );
  const cw = Math.max(1, Math.round(box.width * scale));
  const ch = Math.max(1, Math.round(box.height * scale));

  const canvas = document.createElement('canvas');
  canvas.width = cw;
  canvas.height = ch;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, cw, ch);

  let renderedViaDom = false;

  if (stageEl) {
    try {
      const clone = stageEl.cloneNode(true) as HTMLElement;
      clone.style.animation = 'none';
      const allNodes = clone.querySelectorAll<HTMLElement>('*');
      allNodes.forEach((node) => {
        if (node.style && node.style.animation) {
          node.style.animation = 'none';
        }
      });

      const xhtml = new XMLSerializer().serializeToString(clone);
      const svgMarkup = `<svg xmlns="http://www.w3.org/2000/svg" width="${slideW}" height="${slideH}"><foreignObject width="100%" height="100%">${xhtml}</foreignObject></svg>`;
      const svgUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgMarkup)}`;
      const svgImg = await loadImageAsync(svgUrl);
      if (svgImg && (svgImg.naturalWidth > 0 || svgImg.width > 0)) {
        ctx.save();
        ctx.scale(scale, scale);
        ctx.drawImage(svgImg, -box.x, -box.y, slideW, slideH);
        ctx.restore();
        // Verify canvas is not tainted
        canvas.toDataURL('image/png');
        renderedViaDom = true;
      }
    } catch {
      renderedViaDom = false;
    }
  }

  if (!renderedViaDom) {
    // Reliable fallback using Canvas PPTX renderer
    const fallbackUrl = await renderPptxSlideToDataUrl(slide, slideW, slideH);
    const fallbackImg = await loadImageAsync(fallbackUrl);
    if (fallbackImg) {
      ctx.save();
      ctx.scale(scale, scale);
      ctx.drawImage(fallbackImg, -box.x, -box.y, slideW, slideH);
      ctx.restore();
    }
  }

  // Layer 2: Whiteboard annotations on top of the PPTX slide
  const imgCache = new Map<string, HTMLImageElement>();
  const intersectingImages = overlayElements.filter(
    (el): el is ImageItem =>
      el.type === 'image' && !el.locked && bboxesIntersect(getElementBBox(el), box)
  );
  await Promise.all(
    intersectingImages.map(async (imgEl) => {
      if (imgCache.has(imgEl.src)) return;
      const loaded = await loadImageAsync(imgEl.src);
      if (loaded) imgCache.set(imgEl.src, loaded);
    })
  );

  ctx.save();
  ctx.scale(scale, scale);
  ctx.translate(-box.x, -box.y);
  for (const el of overlayElements) {
    if (el.type === 'image' && el.locked) continue;
    if (!bboxesIntersect(getElementBBox(el), box)) continue;
    renderElement(ctx, el, imgCache);
  }
  ctx.restore();

  const pngDataUrl = canvas.toDataURL('image/png');
  const dataUrl = encodeCanvasForBoard(canvas, true);
  return {
    dataUrl,
    pngDataUrl,
    width: Math.round(box.width),
    height: Math.round(box.height),
    createdAt: Date.now(),
  };
}

export function detectPptxSlideBgColor(slide: PptxSlide): string {
  const bg = slide.background;
  if (bg.type === 'solid') return bg.color;
  if (bg.type === 'gradient' && bg.stops.length > 0) return bg.stops[0].color;
  return '#FFFFFF';
}

function pointInBox(p: { x: number; y: number }, box: BBox): boolean {
  return (
    p.x >= box.x &&
    p.x <= box.x + box.width &&
    p.y >= box.y &&
    p.y <= box.y + box.height
  );
}

function segmentIntersectsBox(
  a: { x: number; y: number },
  b: { x: number; y: number },
  box: BBox
): boolean {
  if (pointInBox(a, box) || pointInBox(b, box)) return true;
  const minX = Math.min(a.x, b.x);
  const maxX = Math.max(a.x, b.x);
  const minY = Math.min(a.y, b.y);
  const maxY = Math.max(a.y, b.y);
  if (
    maxX < box.x ||
    minX > box.x + box.width ||
    maxY < box.y ||
    minY > box.y + box.height
  ) {
    return false;
  }
  // Sample midpoint & quarters for fast robust box crossing check
  for (const t of [0.25, 0.5, 0.75]) {
    const px = a.x + (b.x - a.x) * t;
    const py = a.y + (b.y - a.y) * t;
    if (pointInBox({ x: px, y: py }, box)) return true;
  }
  return false;
}

export function eraseStrokeInBox(
  stroke: StrokeItem,
  box: BBox
): StrokeItem[] {
  if (stroke.highlightMode === 'block') {
    return bboxesIntersect(getElementBBox(stroke), box) ? [] : [stroke];
  }
  const pad = Math.max(2, stroke.width * 0.25);
  const expanded: BBox = {
    x: box.x - pad,
    y: box.y - pad,
    width: box.width + pad * 2,
    height: box.height + pad * 2,
  };

  let anyHit = false;
  const segments: Point[][] = [];
  let cur: Point[] = [];

  for (let i = 0; i < stroke.points.length; i++) {
    const pt = stroke.points[i];
    if (pointInBox(pt, expanded)) {
      anyHit = true;
      if (cur.length >= 2) segments.push(cur);
      cur = [];
    } else {
      if (cur.length > 0) {
        const prev = cur[cur.length - 1];
        if (segmentIntersectsBox(prev, pt, expanded)) {
          anyHit = true;
          if (cur.length >= 2) segments.push(cur);
          cur = [pt];
          continue;
        }
      }
      cur.push(pt);
    }
  }
  if (cur.length >= 2) segments.push(cur);

  if (!anyHit) return [stroke];
  return segments.map((pts, idx) => ({
    ...stroke,
    id: idx === 0 ? stroke.id : uid('stroke'),
    points: pts,
  }));
}

function overlapFraction(elBox: BBox, cropBox: BBox): number {
  const x0 = Math.max(elBox.x, cropBox.x);
  const y0 = Math.max(elBox.y, cropBox.y);
  const x1 = Math.min(elBox.x + elBox.width, cropBox.x + cropBox.width);
  const y1 = Math.min(elBox.y + elBox.height, cropBox.y + cropBox.height);
  if (x1 <= x0 || y1 <= y0) return 0;
  const interArea = (x1 - x0) * (y1 - y0);
  const elArea = Math.max(1, elBox.width * elBox.height);
  return interArea / elArea;
}

async function punchHoleInImageItem(
  item: ImageItem,
  box: BBox,
  fallbackBgColor: string
): Promise<ImageItem | null> {
  const itemBox = getElementBBox(item);
  if (!bboxesIntersect(itemBox, box)) return item;

  // Check if entire image is covered by box (only when unrotated & strictly inside)
  if (
    !item.rotation &&
    itemBox.x >= box.x - 2 &&
    itemBox.y >= box.y - 2 &&
    itemBox.x + itemBox.width <= box.x + box.width + 2 &&
    itemBox.y + itemBox.height <= box.y + box.height + 2
  ) {
    return null;
  }

  const img = await loadImageAsync(item.src);
  if (!img) return item;

  const natW = Math.max(1, img.naturalWidth || img.width);
  const natH = Math.max(1, img.naturalHeight || img.height);

  const canvas = document.createElement('canvas');
  canvas.width = natW;
  canvas.height = natH;
  const ctx = canvas.getContext('2d');
  if (!ctx) return item;

  ctx.drawImage(img, 0, 0, natW, natH);

  // Map crop box corners into unrotated image local coordinates
  const cx = item.x + item.width / 2;
  const cy = item.y + item.height / 2;
  const rotRad = (-(item.rotation || 0) * Math.PI) / 180;
  const cos = Math.cos(rotRad);
  const sin = Math.sin(rotRad);
  const scaleX = natW / Math.max(1, item.width);
  const scaleY = natH / Math.max(1, item.height);

  const mapPtToNat = (wx: number, wy: number) => {
    const dx = wx - cx;
    const dy = wy - cy;
    const lx = dx * cos - dy * sin + cx - item.x;
    const ly = dx * sin + dy * cos + cy - item.y;
    return { x: lx * scaleX, y: ly * scaleY };
  };

  const c1 = mapPtToNat(box.x, box.y);
  const c2 = mapPtToNat(box.x + box.width, box.y);
  const c3 = mapPtToNat(box.x + box.width, box.y + box.height);
  const c4 = mapPtToNat(box.x, box.y + box.height);

  ctx.save();
  ctx.beginPath();
  ctx.moveTo(c1.x, c1.y);
  ctx.lineTo(c2.x, c2.y);
  ctx.lineTo(c3.x, c3.y);
  ctx.lineTo(c4.x, c4.y);
  ctx.closePath();
  ctx.clip();
  ctx.clearRect(0, 0, natW, natH);
  ctx.restore();

  // Prefer PNG if compact so transparent cutout lets paper/grid show cleanly
  let nextSrc: string | null = null;
  try {
    const png = canvas.toDataURL('image/png');
    if (png.length <= 320_000) {
      nextSrc = png;
    }
  } catch {
    nextSrc = null;
  }

  if (!nextSrc) {
    // Re-draw filling cut region with page background color so JPEG does not turn clearRect black
    const opaqueCanvas = document.createElement('canvas');
    opaqueCanvas.width = natW;
    opaqueCanvas.height = natH;
    const octx = opaqueCanvas.getContext('2d');
    if (octx) {
      octx.fillStyle = fallbackBgColor || '#FFFFFF';
      octx.fillRect(0, 0, natW, natH);
      octx.drawImage(canvas, 0, 0);
      for (const q of [0.88, 0.78, 0.66]) {
        const jpg = opaqueCanvas.toDataURL('image/jpeg', q);
        if (jpg.length <= 320_000) {
          nextSrc = jpg;
          break;
        }
      }
      if (!nextSrc) nextSrc = opaqueCanvas.toDataURL('image/jpeg', 0.56);
    }
  }

  return nextSrc ? { ...item, src: nextSrc } : item;
}

export async function cutRegionFromElements(
  elements: BoardElement[],
  box: BBox,
  options?: {
    hideLockedImages?: boolean;
    backgroundFillColor?: string;
    pptxPatchColor?: string;
  }
): Promise<BoardElement[]> {
  const hideLocked = Boolean(options?.hideLockedImages);
  const bgColor = options?.backgroundFillColor || '#FFFFFF';

  const result: BoardElement[] = [];

  for (const el of elements) {
    if (el.type === 'stroke') {
      result.push(...eraseStrokeInBox(el, box));
      continue;
    }

    if (el.type === 'image') {
      if (hideLocked && el.locked) {
        result.push(el);
        continue;
      }
      const punched = await punchHoleInImageItem(el, box, bgColor);
      if (punched) result.push(punched);
      continue;
    }

    // Shape / Text / Sticky
    const b = getElementBBox(el);
    const cx = b.x + b.width / 2;
    const cy = b.y + b.height / 2;
    const centerIn = pointInBox({ x: cx, y: cy }, box);
    const frac = overlapFraction(b, box);
    if (centerIn || frac >= 0.45) {
      continue;
    }
    result.push(el);
  }

  // On read-only live PPTX slides, add an undoable cover patch over the cut box
  if (options?.pptxPatchColor) {
    const patch: ShapeItem = {
      id: uid('shape'),
      type: 'shape',
      shapeType: 'rect',
      x: box.x,
      y: box.y,
      width: box.width,
      height: box.height,
      rotation: 0,
      strokeColor: 'transparent',
      fillColor: options.pptxPatchColor,
      fillOpacity: 1,
      strokeWidth: 0,
      lineStyle: 'solid',
    };
    result.push(patch);
  }

  return result;
}
