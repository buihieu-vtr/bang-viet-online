import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Check,
  ClipboardPaste,
  Copy,
  Download,
  Magnet,
  Minus,
  Plus,
  RotateCw,
  Scissors,
  Trash2,
  X,
} from 'lucide-react';
import {
  BBox,
  BoardElement,
  BoardPage,
  EraserMode,
  HighlightMode,
  ImageItem,
  OsnapSettings,
  PAGE_DIMENSIONS,
  PenSlot,
  Point,
  RulerState,
  SelectMode,
  ShapeItem,
  ShapeSubpartSelection,
  ShapeType,
  SnapType,
  StickyItem,
  StrokeItem,
  StrokeStyle,
  StylusSettings,
  TextItem,
  ToolType,
  ViewportState,
} from '../types/inkboard';
import { ColorPalettePicker } from './ColorPalettePicker';
import {
  bboxesIntersect,
  dist,
  eraseStrokePartial,
  getCombinedBBox,
  getElementBBox,
  hitTestElement,
  pointInPolygon,
  recognizeInkShape,
  rotateElementAround,
  scaleElementInBox,
  snapPointToRuler,
  translateElement,
  uid,
} from '../utils/geometry';
import {
  addVertexToPolygonShape,
  canEditShapeSubparts,
  ensureShapeEditableGeometry,
  hasEditableVertices,
  hitTestShapeSubpart,
  initSpatialShapeData,
  isSpatialShapeType,
  moveSpatialVertex,
  removeVertexFromPolygonShape,
  withRecomputedSpatialBBox,
} from '../utils/geometry3d';
import {
  EllipseSnapInfo,
  findBestOsnap,
  findMagneticLineSnap,
  findMagneticVertexSnap,
  isLinearShapeType,
  MagneticGuide,
  OSNAP_META,
  renderAngleHud,
  renderMagneticGuide,
  renderOsnapMarker,
  resolveDeferredTangentStart,
  SnapCandidate,
  solveCommonTangent,
} from '../utils/osnap';
import {
  drawAluminumBoardFrame,
  drawRealisticBoardSurface,
  drawTemplatePattern,
  getTemplateColors,
  isDarkBoardTemplate,
  LaserPoint,
  renderElement,
  renderLaserTrail,
  renderPaperBackground,
  renderShape,
  renderStroke,
} from '../utils/renderer';
import {
  captureBoardPageRegion,
  cloneVectorElementsForPaste,
  copyDataUrlToSystemClipboard,
  cutRegionFromElements,
  downloadRegionDataUrl,
  getRegionClipboard,
  getVectorClipboard,
  setRegionClipboard,
  setVectorClipboard,
  subscribeRegionClipboard,
} from '../utils/regionCapture';

interface WhiteboardCanvasProps {
  page: BoardPage;
  pages: BoardPage[];
  viewport: ViewportState;
  onViewportChange: React.Dispatch<React.SetStateAction<ViewportState>>;
  activeTool: ToolType;
  activePenSlot: PenSlot;
  selectMode: SelectMode;
  eraserMode: EraserMode;
  eraserSize: number;
  activeShape: ShapeType;
  shapeStrokeColor: string;
  shapeFillColor: string;
  shapeLineStyle: StrokeStyle;
  shapeStrokeWidth: number;
  inkToShape: boolean;
  stylusSettings: StylusSettings;
  darkMode: boolean;
  ruler: RulerState;
  onRulerChange: React.Dispatch<React.SetStateAction<RulerState>>;
  selectedIds: string[];
  onSelectedIdsChange: (ids: string[]) => void;
  onCommitPageElements: (pageId: string, nextElements: BoardElement[]) => void;
  onSelectPage: (pageId: string) => void;
  scrollToPageRequest: { pageId: string; seq: number } | null;
  onSelectTool: (tool: ToolType) => void;
  onSelectShape?: (shape: ShapeType) => void;
  customColors: string[];
  onAddCustomColor: (hex: string) => void;
  onRemoveCustomColor: (hex: string) => void;
  isCompact?: boolean;
  osnap: OsnapSettings;
  onOsnapChange: React.Dispatch<React.SetStateAction<OsnapSettings>>;
  onSelectModeChange?: (mode: SelectMode) => void;
  onNotify?: (msg: string) => void;
}

interface PageLayout {
  page: BoardPage;
  index: number;
  x: number;
  topY: number;
  width: number;
  height: number;
}

const PAGE_GAP = 48;

const PEN_CURSOR_SVG = encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 18 18"><path d="M2 16 L4.0 11.4 L12.6 2.8 C13.2 2.2 14.1 2.2 14.7 2.8 L15.2 3.3 C15.8 3.9 15.8 4.8 15.2 5.4 L6.6 14.0 Z" fill="#1E293B" stroke="#FFFFFF" stroke-width="1.6" stroke-linejoin="round"/><path d="M4.0 11.4 L6.6 14.0 L4.3 15.1 L2.9 13.7 Z" fill="#F8FAFC" stroke="#1E293B" stroke-width="0.7" stroke-linejoin="round"/><path d="M2 16 L2.9 13.7 L4.3 15.1 Z" fill="#0F172A"/><path d="M11.1 4.3 L13.7 6.9" stroke="#38BDF8" stroke-width="1.4" stroke-linecap="round"/></svg>`
);
const PEN_SVG_CURSOR = `url("data:image/svg+xml,${PEN_CURSOR_SVG}") 2 16, crosshair`;

type InteractionMode =
  | { type: 'none' }
  | {
      type: 'penPending';
      kind: 'draw' | 'shape' | 'eraseStroke' | 'erasePartial';
      pageId: string;
      offsetX: number;
      offsetY: number;
      startClientX: number;
      startClientY: number;
      startLocal: { x: number; y: number };
      startSnapped: boolean;
      maxPressure: number;
      downTime: number;
    }
  | { type: 'pan'; startScreenX: number; startScreenY: number; origOffsetX: number; origOffsetY: number }
  | {
      type: 'draw';
      pageId: string;
      offsetX: number;
      offsetY: number;
      stroke: StrokeItem;
      rulerSnapped: boolean;
      lastRaw: { x: number; y: number };
      lastRawTime: number;
      lastPressure: number;
    }
  | {
      type: 'shape';
      pageId: string;
      offsetX: number;
      offsetY: number;
      shape: ShapeItem;
      startX: number;
      startY: number;
      deferredEllipse?: EllipseSnapInfo;
      deferredAnchor?: { x: number; y: number };
    }
  | { type: 'eraseStroke'; pageId: string; offsetX: number; offsetY: number }
  | { type: 'erasePartial'; pageId: string; offsetX: number; offsetY: number }
  | { type: 'lasso'; pageId: string; offsetX: number; offsetY: number; points: { x: number; y: number }[] }
  | {
      type: 'boxSelect';
      pageId: string;
      offsetX: number;
      offsetY: number;
      startX: number;
      startY: number;
      curX: number;
      curY: number;
      isCrop?: boolean;
    }
  | {
      type: 'moveSelected';
      pageId: string;
      offsetX: number;
      offsetY: number;
      lastX: number;
      lastY: number;
      snapshot: BoardElement[];
    }
  | {
      type: 'resizeSelected';
      pageId: string;
      offsetX: number;
      offsetY: number;
      handle: 'nw' | 'ne' | 'sw' | 'se';
      origBox: BBox;
      snapshot: BoardElement[];
    }
  | {
      type: 'rotateSelected';
      pageId: string;
      offsetX: number;
      offsetY: number;
      center: { x: number; y: number };
      startAngle: number;
      lastDelta: number;
      snapshot: BoardElement[];
    }
  | {
      type: 'dragVertex';
      pageId: string;
      offsetX: number;
      offsetY: number;
      shapeId: string;
      vertexIdx: number;
      origVertex: { x: number; y: number };
      origGroupVertices?: { idx: number; x: number; y: number }[];
      snapshot: BoardElement[];
    };

export const WhiteboardCanvas: React.FC<WhiteboardCanvasProps> = ({
  page,
  pages,
  viewport,
  onViewportChange,
  activeTool,
  activePenSlot,
  selectMode,
  eraserMode,
  eraserSize,
  activeShape,
  shapeStrokeColor,
  shapeFillColor,
  shapeLineStyle,
  shapeStrokeWidth,
  inkToShape,
  stylusSettings,
  darkMode,
  ruler,
  onRulerChange,
  selectedIds,
  onSelectedIdsChange,
  onCommitPageElements,
  onSelectPage,
  scrollToPageRequest,
  onSelectTool,
  onSelectShape,
  customColors,
  onAddCustomColor,
  onRemoveCustomColor,
  isCompact = false,
  osnap,
  onOsnapChange,
  onSelectModeChange,
  onNotify,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement>(null);
  const imageCacheRef = useRef<Map<string, HTMLImageElement>>(new Map());
  const laserPointsRef = useRef<LaserPoint[]>([]);
  const laserRafRef = useRef<number>(0);
  const interactionRef = useRef<InteractionMode>({ type: 'none' });
  const liveDrawStrokeRef = useRef<{ pageId: string; stroke: StrokeItem } | null>(null);
  const liveShapeRef = useRef<{ pageId: string; shape: ShapeItem } | null>(null);
  const osnapCandidateRef = useRef<{
    pageId: string;
    offsetX: number;
    offsetY: number;
    snap: SnapCandidate;
  } | null>(null);
  const magneticGuideRef = useRef<{
    pageId: string;
    offsetX: number;
    offsetY: number;
    guide: MagneticGuide;
  } | null>(null);
  const shiftAngleLineRef = useRef<boolean>(false);
  const lassoPointsRef = useRef<{ offsetX: number; offsetY: number; points: { x: number; y: number }[] } | null>(null);
  const boxSelectRectRef = useRef<{ offsetX: number; offsetY: number; box: BBox; isCrop?: boolean } | null>(null);
  const [cropRegion, setCropRegion] = useState<{
    pageId: string;
    offsetX: number;
    offsetY: number;
    box: BBox;
  } | null>(null);
  const cropRegionRef = useRef<typeof cropRegion>(null);
  const [cropBusy, setCropBusy] = useState(false);
  const [hasAppClipboard, setHasAppClipboard] = useState(
    () => Boolean(getRegionClipboard() || getVectorClipboard())
  );
  const cursorWorldRef = useRef<{ x: number; y: number } | null>(null);
  const cursorPointerTypeRef = useRef<string>('mouse');
  const [liveElements, setLiveElements] = useState<{ pageId: string; items: BoardElement[] } | null>(null);
  const [spacePressed, setSpacePressed] = useState(false);
  const [editingText, setEditingText] = useState<{ pageId: string; elementId: string } | null>(null);
  const [editingDraft, setEditingDraft] = useState('');
  const [canvasSize, setCanvasSize] = useState({ width: 1200, height: 800 });
  const [renderTick, setRenderTick] = useState(0);
  const [selMenu, setSelMenu] = useState<
    null | 'strokeColor' | 'fillColor' | 'size' | 'subpartColor'
  >(null);
  const [subpartSel, setSubpartSel] = useState<ShapeSubpartSelection | null>(null);
  const subpartSelRef = useRef<ShapeSubpartSelection | null>(null);
  const [osnapMenu, setOsnapMenu] = useState<{ x: number; y: number } | null>(null);
  const osnapMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    subpartSelRef.current = subpartSel;
  }, [subpartSel]);

  useEffect(() => {
    if (
      activeTool !== 'select' ||
      !subpartSel ||
      selectedIds.length !== 1 ||
      selectedIds[0] !== subpartSel.shapeId
    ) {
      if (subpartSel) setSubpartSel(null);
    }
  }, [activeTool, selectedIds, subpartSel]);

  useEffect(() => {
    cropRegionRef.current = cropRegion;
  }, [cropRegion]);

  useEffect(() => {
    return subscribeRegionClipboard(() => {
      setHasAppClipboard(Boolean(getRegionClipboard() || getVectorClipboard()));
    });
  }, []);

  useEffect(() => {
    if (activeTool !== 'select' || selectMode !== 'crop') {
      setCropRegion(null);
    }
  }, [activeTool, selectMode]);

  useEffect(() => {
    if (!osnapMenu) return;
    const onDown = (ev: MouseEvent) => {
      if (osnapMenuRef.current && !osnapMenuRef.current.contains(ev.target as Node)) {
        setOsnapMenu(null);
      }
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [osnapMenu]);

  useEffect(() => {
    if (selectedIds.length === 0 || activeTool !== 'select') {
      setSelMenu(null);
    }
  }, [selectedIds.length, activeTool]);

  const rulerDragRef = useRef<
    | null
    | { mode: 'move'; startX: number; startY: number; origX: number; origY: number }
    | { mode: 'rotate'; origAngle: number; startPointerAngle: number }
  >(null);

  const scrollbarDragRef = useRef<{ startY: number; origOffsetY: number } | null>(null);
  const wasPagedRef = useRef<boolean>(false);
  const lastHandledScrollSeqRef = useRef<number>(0);
  const activeTouchPointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pinchStateRef = useRef<{ lastDist: number; lastMidX: number; lastMidY: number } | null>(null);

  const isPagedMode = page.pageSize !== 'infinite';

  // Compute stacked page layouts when in Paged / A4 / Slide mode
  const { pageLayouts, totalStackHeight } = useMemo(() => {
    if (!isPagedMode) {
      return { pageLayouts: [] as PageLayout[], totalStackHeight: 0 };
    }
    const layouts: PageLayout[] = [];
    let curY = 0;
    pages.forEach((p, idx) => {
      const dims =
        p.pageSize === 'infinite'
          ? { width: 1120, height: 1584 }
          : PAGE_DIMENSIONS[p.pageSize];
      layouts.push({
        page: p,
        index: idx,
        x: -dims.width / 2,
        topY: curY,
        width: dims.width,
        height: dims.height,
      });
      curY += dims.height + PAGE_GAP;
    });
    return {
      pageLayouts: layouts,
      totalStackHeight: Math.max(0, curY - PAGE_GAP),
    };
  }, [isPagedMode, pages]);

  const activeLayout = useMemo(() => {
    if (!isPagedMode) return null;
    return pageLayouts.find((l) => l.page.id === page.id) || pageLayouts[0] || null;
  }, [isPagedMode, pageLayouts, page.id]);

  // Center & fit A4 page when entering Paged Mode
  useEffect(() => {
    if (isPagedMode && !wasPagedRef.current && activeLayout && canvasSize.width > 100) {
      const padX = canvasSize.width < 640 ? 24 : 140;
      const padY = canvasSize.height < 520 ? 36 : 64;
      const availW = Math.max(180, canvasSize.width - padX);
      const availH = Math.max(180, canvasSize.height - padY);
      const fitZ = Math.min(availW / activeLayout.width, availH / activeLayout.height, 0.95);
      const z = Math.max(0.2, Math.round(fitZ * 100) / 100);
      onViewportChange({
        zoom: z,
        offsetX: canvasSize.width / 2,
        offsetY: 28 - activeLayout.topY * z,
      });
    }
    wasPagedRef.current = isPagedMode;
  }, [isPagedMode, activeLayout, canvasSize.width, canvasSize.height, onViewportChange]);

  // Scroll to requested page when user clicks a thumbnail in Mục lục or Prev/Next buttons
  useEffect(() => {
    if (!scrollToPageRequest || scrollToPageRequest.seq === lastHandledScrollSeqRef.current) {
      return;
    }
    lastHandledScrollSeqRef.current = scrollToPageRequest.seq;
    if (!isPagedMode) return;
    const target = pageLayouts.find((l) => l.page.id === scrollToPageRequest.pageId);
    if (!target) return;
    onViewportChange((prev) => ({
      ...prev,
      offsetX: canvasSize.width / 2,
      offsetY: 28 - target.topY * prev.zoom,
    }));
  }, [scrollToPageRequest, isPagedMode, pageLayouts, canvasSize.width, onViewportChange]);

  const getScrollBounds = useCallback(
    (zoom: number) => {
      const maxOffsetY = Math.max(48, canvasSize.height * 0.2);
      const minOffsetY = Math.min(
        maxOffsetY,
        canvasSize.height - 72 - totalStackHeight * zoom
      );
      return { minOffsetY, maxOffsetY };
    },
    [canvasSize.height, totalStackHeight]
  );

  const syncActivePageFromOffsetY = useCallback(
    (nextOffsetY: number, zoom: number) => {
      if (!isPagedMode || pageLayouts.length <= 1) return;
      const worldCenterY = (canvasSize.height / 2 - nextOffsetY) / zoom;
      let matched = pageLayouts[0];
      let bestDist = Infinity;
      for (const L of pageLayouts) {
        if (worldCenterY >= L.topY - PAGE_GAP / 2 && worldCenterY <= L.topY + L.height + PAGE_GAP / 2) {
          matched = L;
          break;
        }
        const center = L.topY + L.height / 2;
        const d = Math.abs(worldCenterY - center);
        if (d < bestDist) {
          bestDist = d;
          matched = L;
        }
      }
      if (matched && matched.page.id !== page.id) {
        onSelectPage(matched.page.id);
      }
    },
    [isPagedMode, pageLayouts, canvasSize.height, page.id, onSelectPage]
  );

  const findPageTargetAtWorld = useCallback(
    (pt: { x: number; y: number }): { page: BoardPage; offsetX: number; offsetY: number } => {
      if (!isPagedMode || pageLayouts.length === 0) {
        return { page, offsetX: 0, offsetY: 0 };
      }
      const exact = pageLayouts.find(
        (L) =>
          pt.x >= L.x &&
          pt.x <= L.x + L.width &&
          pt.y >= L.topY &&
          pt.y <= L.topY + L.height
      );
      if (exact) {
        return { page: exact.page, offsetX: exact.x, offsetY: exact.topY };
      }
      const band = pageLayouts.find(
        (L) =>
          pt.y >= L.topY - PAGE_GAP / 2 && pt.y <= L.topY + L.height + PAGE_GAP / 2
      );
      if (band) {
        return { page: band.page, offsetX: band.x, offsetY: band.topY };
      }
      const fallback =
        pt.y < pageLayouts[0].topY
          ? pageLayouts[0]
          : pageLayouts[pageLayouts.length - 1];
      return { page: fallback.page, offsetX: fallback.x, offsetY: fallback.topY };
    },
    [isPagedMode, pageLayouts, page]
  );

  const displayedActiveElements = useMemo(() => {
    if (liveElements && liveElements.pageId === page.id) {
      return liveElements.items;
    }
    return page.elements;
  }, [liveElements, page.id, page.elements]);

  const selectedElements = useMemo(
    () => displayedActiveElements.filter((el) => selectedIds.includes(el.id)),
    [displayedActiveElements, selectedIds]
  );

  const selectionBBox = useMemo(
    () => getCombinedBBox(selectedElements),
    [selectedElements]
  );

  const activeOffsetX = activeLayout ? activeLayout.x : 0;
  const activeOffsetY = activeLayout ? activeLayout.topY : 0;

  const screenToWorld = useCallback(
    (clientX: number, clientY: number) => {
      const rect = canvasRef.current?.getBoundingClientRect();
      if (!rect) return { x: 0, y: 0 };
      const sx = clientX - rect.left;
      const sy = clientY - rect.top;
      return {
        x: (sx - viewport.offsetX) / viewport.zoom,
        y: (sy - viewport.offsetY) / viewport.zoom,
      };
    },
    [viewport]
  );

  // Resize observer
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        if (width > 0 && height > 0) {
          setCanvasSize({ width, height });
        }
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Spacebar pan & Delete key
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;

      if (e.code === 'Space') {
        e.preventDefault();
        setSpacePressed(true);
      }
      if ((e.key === 'Delete' || e.key === 'Backspace') && selectedIds.length > 0) {
        if (subpartSelRef.current && subpartSelRef.current.edges.length > 0) {
          e.preventDefault();
          const sp = subpartSelRef.current;
          const next = page.elements.map((el) => {
            if (el.id !== sp.shapeId || el.type !== 'shape' || !el.edges) return el;
            const remaining = el.edges.filter((_, idx) => !sp.edges.includes(idx));
            return { ...el, edges: remaining };
          });
          onCommitPageElements(page.id, next);
          setSubpartSel(sp.vertices.length > 0 ? { ...sp, edges: [] } : null);
          return;
        }
        e.preventDefault();
        const next = page.elements.filter((el) => !selectedIds.includes(el.id));
        onCommitPageElements(page.id, next);
        onSelectedIdsChange([]);
      }
      if (e.key === 'F3') {
        e.preventDefault();
        onOsnapChange((prev) => ({ ...prev, enabled: !prev.enabled, oneShot: null }));
      }
      if (e.key === 'Escape') {
        if (subpartSelRef.current) {
          setSubpartSel(null);
          setSelMenu(null);
          return;
        }
        onSelectedIdsChange([]);
        setEditingText(null);
        setOsnapMenu(null);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') {
        setSpacePressed(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [page.id, page.elements, selectedIds, onCommitPageElements, onSelectedIdsChange, onOsnapChange]);

  // Main static high-DPI Canvas render pass (background + committed elements only)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const targetW = Math.round(canvasSize.width * dpr);
    const targetH = Math.round(canvasSize.height * dpr);

    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.save();
    ctx.scale(dpr, dpr);

    if (!isPagedMode) {
      // Single Infinite Board Mode
      renderPaperBackground(
        ctx,
        page,
        viewport,
        canvasSize.width,
        canvasSize.height,
        darkMode
      );

      ctx.save();
      ctx.translate(viewport.offsetX, viewport.offsetY);
      ctx.scale(viewport.zoom, viewport.zoom);

      for (const el of displayedActiveElements) {
        if (editingText && editingText.pageId === page.id && editingText.elementId === el.id) {
          continue;
        }
        renderElement(ctx, el, imageCacheRef.current, () => {
          setRenderTick((t) => t + 1);
        });
      }
      ctx.restore();
    } else {
      // Multi-Page Vertical Scroll Mode (A4 Portrait / A4 Landscape / 16:9 Slide)
      ctx.fillStyle = darkMode ? '#0F1115' : '#E5EAEF';
      ctx.fillRect(0, 0, canvasSize.width, canvasSize.height);

      ctx.save();
      ctx.translate(viewport.offsetX, viewport.offsetY);
      ctx.scale(viewport.zoom, viewport.zoom);

      const viewTop = -viewport.offsetY / viewport.zoom;
      const viewBottom = (canvasSize.height - viewport.offsetY) / viewport.zoom;

      for (const L of pageLayouts) {
        if (L.topY + L.height < viewTop - 250 || L.topY > viewBottom + 250) {
          continue;
        }

        const tpl = getTemplateColors(L.page.template);

        ctx.save();
        ctx.translate(L.x, L.topY);

        // Page card drop shadow
        ctx.save();
        ctx.shadowColor = 'rgba(15, 23, 42, 0.22)';
        ctx.shadowBlur = 28 / viewport.zoom;
        ctx.shadowOffsetY = 8 / viewport.zoom;
        ctx.fillStyle = tpl.bg;
        ctx.fillRect(0, 0, L.width, L.height);
        ctx.restore();

        // Realistic board/paper surface
        drawRealisticBoardSurface(ctx, L.page.template, 0, 0, L.width, L.height);

        // Clipped template pattern + committed elements
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, 0, L.width, L.height);
        ctx.clip();

        drawTemplatePattern(
          ctx,
          L.page.template,
          tpl.line,
          L.page.gridSize || 32,
          0,
          0,
          L.width,
          L.height
        );

        const pageElements =
          liveElements && liveElements.pageId === L.page.id
            ? liveElements.items
            : L.page.elements;

        for (const el of pageElements) {
          if (
            editingText &&
            editingText.pageId === L.page.id &&
            editingText.elementId === el.id
          ) {
            continue;
          }
          renderElement(ctx, el, imageCacheRef.current, () => {
            setRenderTick((t) => t + 1);
          });
        }
        ctx.restore();

        // Page frame / active highlight border
        if (L.page.pageSize === 'slide16x9') {
          drawAluminumBoardFrame(
            ctx,
            0,
            0,
            L.width,
            L.height,
            isDarkBoardTemplate(L.page.template),
            viewport.zoom
          );
        } else {
          const isActivePage = L.page.id === page.id;
          ctx.strokeStyle = isActivePage
            ? 'rgba(37, 99, 235, 0.55)'
            : 'rgba(15, 23, 42, 0.14)';
          ctx.lineWidth = (isActivePage ? 2 : 1) / viewport.zoom;
          ctx.strokeRect(0, 0, L.width, L.height);
        }

        // Subtle Page Number Label above top-left
        ctx.fillStyle = darkMode ? 'rgba(226, 232, 240, 0.7)' : 'rgba(71, 85, 105, 0.75)';
        ctx.font = `600 ${Math.max(11, Math.round(13 / viewport.zoom))}px "DM Sans", sans-serif`;
        ctx.textBaseline = 'bottom';
        ctx.fillText(`Trang ${L.index + 1}`, 4, -8 / viewport.zoom);

        ctx.restore();
      }
      ctx.restore();
    }

    ctx.restore();
  }, [
    isPagedMode,
    page,
    pageLayouts,
    viewport,
    canvasSize,
    darkMode,
    displayedActiveElements,
    liveElements,
    editingText,
    renderTick,
  ]);

  // Imperative zero-latency overlay canvas render pass (active stroke, shape, lasso, box select, eraser ring, stylus nib, laser trail)
  const drawOverlay = useCallback(() => {
    const overlay = overlayCanvasRef.current;
    if (!overlay) return;
    const dpr = window.devicePixelRatio || 1;
    const targetW = Math.round(canvasSize.width * dpr);
    const targetH = Math.round(canvasSize.height * dpr);

    if (overlay.width !== targetW || overlay.height !== targetH) {
      overlay.width = targetW;
      overlay.height = targetH;
    }

    const ctx = overlay.getContext('2d');
    if (!ctx) return;

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, overlay.width, overlay.height);

    const liveDraw = liveDrawStrokeRef.current;
    const liveSh = liveShapeRef.current;
    const osnapHit = osnapCandidateRef.current;
    const magGuide = magneticGuideRef.current;
    const lasso = lassoPointsRef.current;
    const boxRect = boxSelectRectRef.current;
    const activeCrop = cropRegionRef.current;
    const curWorld = cursorWorldRef.current;
    const isPenHover =
      cursorPointerTypeRef.current === 'pen' &&
      (activeTool === 'pen' || activeTool === 'pencil' || activeTool === 'highlighter');
    const hasLaser = laserPointsRef.current.length > 0;

    const activeSubpart = subpartSelRef.current;
    const hasSubpart = Boolean(
      activeSubpart && (activeSubpart.vertices.length > 0 || activeSubpart.edges.length > 0)
    );

    if (!liveDraw && !liveSh && !osnapHit && !magGuide && !lasso && !boxRect && !activeCrop && !hasSubpart && !(activeTool === 'eraser' && curWorld) && !(isPenHover && curWorld) && !hasLaser) {
      return;
    }

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.translate(viewport.offsetX, viewport.offsetY);
    ctx.scale(viewport.zoom, viewport.zoom);

    if (liveDraw) {
      if (isPagedMode) {
        const L = pageLayouts.find((pl) => pl.page.id === liveDraw.pageId);
        if (L) {
          ctx.save();
          ctx.translate(L.x, L.topY);
          ctx.beginPath();
          ctx.rect(0, 0, L.width, L.height);
          ctx.clip();
          renderStroke(ctx, liveDraw.stroke, true);
          ctx.restore();
        }
      } else {
        renderStroke(ctx, liveDraw.stroke, true);
      }
    }

    if (liveSh) {
      const sh = liveSh.shape;
      const isLinear =
        sh.shapeType === 'line' ||
        sh.shapeType === 'arrow' ||
        sh.shapeType === 'doubleArrow';
      if (isPagedMode) {
        const L = pageLayouts.find((pl) => pl.page.id === liveSh.pageId);
        if (L) {
          ctx.save();
          ctx.translate(L.x, L.topY);
          ctx.beginPath();
          ctx.rect(0, 0, L.width, L.height);
          ctx.clip();
          renderShape(ctx, sh);
          ctx.restore();
          if (isLinear) {
            ctx.save();
            ctx.translate(L.x, L.topY);
            renderAngleHud(
              ctx,
              sh.x,
              sh.y,
              sh.x + sh.width,
              sh.y + sh.height,
              viewport.zoom,
              shiftAngleLineRef.current
            );
            ctx.restore();
          }
        }
      } else {
        renderShape(ctx, sh);
        if (isLinear) {
          renderAngleHud(
            ctx,
            sh.x,
            sh.y,
            sh.x + sh.width,
            sh.y + sh.height,
            viewport.zoom,
            shiftAngleLineRef.current
          );
        }
      }
    }

    if (magGuide) {
      ctx.save();
      ctx.translate(magGuide.offsetX, magGuide.offsetY);
      renderMagneticGuide(ctx, magGuide.guide, viewport.zoom);
      ctx.restore();
    }

    if (osnapHit) {
      ctx.save();
      ctx.translate(osnapHit.offsetX, osnapHit.offsetY);
      renderOsnapMarker(ctx, osnapHit.snap, viewport.zoom);
      ctx.restore();
    }

    if (lasso && lasso.points.length > 1) {
      ctx.save();
      ctx.translate(lasso.offsetX, lasso.offsetY);
      ctx.strokeStyle = '#2563EB';
      ctx.fillStyle = 'rgba(37, 99, 235, 0.08)';
      ctx.lineWidth = 1.5 / viewport.zoom;
      ctx.setLineDash([6 / viewport.zoom, 4 / viewport.zoom]);
      ctx.beginPath();
      ctx.moveTo(lasso.points[0].x, lasso.points[0].y);
      for (let i = 1; i < lasso.points.length; i++) {
        ctx.lineTo(lasso.points[i].x, lasso.points[i].y);
      }
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    const cropVisual =
      boxRect && boxRect.isCrop
        ? { offsetX: boxRect.offsetX, offsetY: boxRect.offsetY, box: boxRect.box }
        : activeCrop
          ? { offsetX: activeCrop.offsetX, offsetY: activeCrop.offsetY, box: activeCrop.box }
          : null;

    if (boxRect && !boxRect.isCrop) {
      ctx.save();
      ctx.translate(boxRect.offsetX, boxRect.offsetY);
      ctx.strokeStyle = '#2563EB';
      ctx.fillStyle = 'rgba(37, 99, 235, 0.08)';
      ctx.lineWidth = 1.5 / viewport.zoom;
      ctx.strokeRect(boxRect.box.x, boxRect.box.y, boxRect.box.width, boxRect.box.height);
      ctx.fillRect(boxRect.box.x, boxRect.box.y, boxRect.box.width, boxRect.box.height);
      ctx.restore();
    }

    if (cropVisual) {
      const { offsetX: cOffX, offsetY: cOffY, box: cb } = cropVisual;
      const worldLeft = -viewport.offsetX / viewport.zoom - cOffX - 4000;
      const worldTop = -viewport.offsetY / viewport.zoom - cOffY - 4000;
      const worldW = canvasSize.width / viewport.zoom + 8000;
      const worldH = canvasSize.height / viewport.zoom + 8000;

      ctx.save();
      ctx.translate(cOffX, cOffY);
      // Dim surrounding region outside crop rectangle
      ctx.fillStyle = 'rgba(15, 23, 42, 0.34)';
      ctx.beginPath();
      ctx.rect(worldLeft, worldTop, worldW, worldH);
      ctx.rect(cb.x, cb.y, cb.width, cb.height);
      ctx.fill('evenodd');

      // Crisp emerald dashed border + corner ticks
      ctx.strokeStyle = '#10B981';
      ctx.lineWidth = 2 / viewport.zoom;
      ctx.setLineDash([6 / viewport.zoom, 4 / viewport.zoom]);
      ctx.strokeRect(cb.x, cb.y, cb.width, cb.height);
      ctx.setLineDash([]);

      const tick = Math.min(12 / viewport.zoom, cb.width / 3, cb.height / 3);
      if (tick > 2 / viewport.zoom) {
        ctx.strokeStyle = '#FFFFFF';
        ctx.lineWidth = 3 / viewport.zoom;
        ctx.beginPath();
        // NW
        ctx.moveTo(cb.x, cb.y + tick);
        ctx.lineTo(cb.x, cb.y);
        ctx.lineTo(cb.x + tick, cb.y);
        // NE
        ctx.moveTo(cb.x + cb.width - tick, cb.y);
        ctx.lineTo(cb.x + cb.width, cb.y);
        ctx.lineTo(cb.x + cb.width, cb.y + tick);
        // SE
        ctx.moveTo(cb.x + cb.width - tick, cb.y + cb.height);
        ctx.lineTo(cb.x + cb.width, cb.y + cb.height);
        ctx.lineTo(cb.x + cb.width, cb.y + cb.height - tick);
        // SW
        ctx.moveTo(cb.x, cb.y + cb.height - tick);
        ctx.lineTo(cb.x, cb.y + cb.height);
        ctx.lineTo(cb.x + tick, cb.y + cb.height);
        ctx.stroke();
      }

      if (cb.width >= 20 && cb.height >= 12) {
        const badgeText = `${Math.round(cb.width)} × ${Math.round(cb.height)} px`;
        ctx.font = `600 ${Math.round(11 / viewport.zoom)}px "DM Sans", sans-serif`;
        const tw = ctx.measureText(badgeText).width;
        const padX = 7 / viewport.zoom;
        const bh = 20 / viewport.zoom;
        const bx = cb.x;
        const by = Math.max(4 / viewport.zoom - cOffY, cb.y - bh - 6 / viewport.zoom);
        ctx.fillStyle = '#0F172A';
        ctx.beginPath();
        ctx.roundRect(bx, by, tw + padX * 2, bh, 5 / viewport.zoom);
        ctx.fill();
        ctx.fillStyle = '#FFFFFF';
        ctx.textBaseline = 'middle';
        ctx.fillText(badgeText, bx + padX, by + bh / 2);
      }
      ctx.restore();
    }

    if (activeTool === 'eraser' && curWorld) {
      ctx.save();
      ctx.strokeStyle = eraserMode === 'stroke' ? '#EF4444' : '#3B82F6';
      ctx.fillStyle =
        eraserMode === 'stroke' ? 'rgba(239, 68, 68, 0.08)' : 'rgba(59, 130, 246, 0.08)';
      ctx.lineWidth = 1.5 / viewport.zoom;
      const r = eraserMode === 'stroke' ? 12 / viewport.zoom : eraserSize / 2;
      ctx.beginPath();
      ctx.arc(curWorld.x, curWorld.y, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    } else if (isPenHover && curWorld) {
      ctx.save();
      const nibR = Math.max(2.2 / viewport.zoom, activePenSlot.width * 0.45);
      ctx.beginPath();
      ctx.arc(curWorld.x, curWorld.y, nibR, 0, Math.PI * 2);
      ctx.fillStyle = activePenSlot.color;
      ctx.fill();
      ctx.lineWidth = 1.2 / viewport.zoom;
      ctx.strokeStyle = '#FFFFFF';
      ctx.stroke();
      ctx.restore();
    }

    if (activeTool === 'select' && activeSubpart && (activeSubpart.vertices.length > 0 || activeSubpart.edges.length > 0)) {
      const targetShape = displayedActiveElements.find(
        (el): el is ShapeItem => el.id === activeSubpart.shapeId && el.type === 'shape'
      );
      if (targetShape && targetShape.vertices && targetShape.vertices.length > 0) {
        ctx.save();
        ctx.translate(activeOffsetX, activeOffsetY);
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';

        // Highlight selected edges
        if (targetShape.edges) {
          for (const eIdx of activeSubpart.edges) {
            const edge = targetShape.edges[eIdx];
            if (!edge) continue;
            const a = targetShape.vertices[edge.a];
            const b = targetShape.vertices[edge.b];
            if (!a || !b) continue;
            ctx.beginPath();
            ctx.moveTo(a.x, a.y);
            ctx.lineTo(b.x, b.y);
            ctx.strokeStyle = 'rgba(245, 158, 11, 0.45)';
            ctx.lineWidth = Math.max(10 / viewport.zoom, (edge.width ?? targetShape.strokeWidth) + 8 / viewport.zoom);
            ctx.stroke();

            ctx.beginPath();
            ctx.moveTo(a.x, a.y);
            ctx.lineTo(b.x, b.y);
            ctx.strokeStyle = '#F59E0B';
            ctx.lineWidth = Math.max(2.5 / viewport.zoom, (edge.width ?? targetShape.strokeWidth) * 0.9);
            ctx.stroke();
          }
        }

        // Highlight selected vertices
        for (const vIdx of activeSubpart.vertices) {
          const v = targetShape.vertices[vIdx];
          if (!v) continue;
          ctx.beginPath();
          ctx.arc(v.x, v.y, 11 / viewport.zoom, 0, Math.PI * 2);
          ctx.fillStyle = 'rgba(245, 158, 11, 0.25)';
          ctx.fill();
          ctx.lineWidth = 2.2 / viewport.zoom;
          ctx.strokeStyle = '#F59E0B';
          ctx.stroke();
        }
        ctx.restore();
      }
    }

    if (hasLaser) {
      renderLaserTrail(ctx, laserPointsRef.current, performance.now());
    }

    ctx.restore();
  }, [
    canvasSize,
    viewport,
    isPagedMode,
    pageLayouts,
    activeTool,
    eraserMode,
    eraserSize,
    activePenSlot,
    cropRegion,
    subpartSel,
    displayedActiveElements,
    activeOffsetX,
    activeOffsetY,
  ]);

  const drawOverlayRef = useRef(drawOverlay);
  useEffect(() => {
    drawOverlayRef.current = drawOverlay;
    drawOverlay();
  }, [drawOverlay]);

  const startLaserLoop = useCallback(() => {
    if (laserRafRef.current) return;
    const tick = () => {
      const now = performance.now();
      laserPointsRef.current = laserPointsRef.current.filter((p) => now - p.t < 1150);
      drawOverlayRef.current();
      if (laserPointsRef.current.length > 0) {
        laserRafRef.current = requestAnimationFrame(tick);
      } else {
        laserRafRef.current = 0;
      }
    };
    laserRafRef.current = requestAnimationFrame(tick);
  }, []);

  useEffect(() => {
    return () => {
      if (laserRafRef.current) {
        cancelAnimationFrame(laserRafRef.current);
      }
    };
  }, []);

  // Wheel zoom / vertical scroll in Paged Mode
  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    e.preventDefault();
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect) return;
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;

    if (isPagedMode && !e.ctrlKey && !e.metaKey) {
      onViewportChange((prev) => {
        const { minOffsetY, maxOffsetY } = getScrollBounds(prev.zoom);
        const nextOffsetY = Math.min(maxOffsetY, Math.max(minOffsetY, prev.offsetY - e.deltaY));
        const nextOffsetX = prev.offsetX - e.deltaX;
        syncActivePageFromOffsetY(nextOffsetY, prev.zoom);
        return {
          ...prev,
          offsetX: nextOffsetX,
          offsetY: nextOffsetY,
        };
      });
      return;
    }

    if (e.ctrlKey || e.metaKey || Math.abs(e.deltaY) > 0) {
      const factor = e.deltaY < 0 ? 1.09 : 0.91;
      onViewportChange((prev) => {
        const nextZoom = Math.min(4, Math.max(0.2, prev.zoom * factor));
        const worldX = (sx - prev.offsetX) / prev.zoom;
        const worldY = (sy - prev.offsetY) / prev.zoom;
        return {
          zoom: nextZoom,
          offsetX: sx - worldX * nextZoom,
          offsetY: sy - worldY * nextZoom,
        };
      });
    }
  };

  const commitInlineText = () => {
    if (!editingText) return;
    const targetPage = pages.find((p) => p.id === editingText.pageId) || page;
    const target = targetPage.elements.find((e) => e.id === editingText.elementId);
    if (target && (target.type === 'text' || target.type === 'sticky')) {
      const trimmed = editingDraft.trim();
      if (target.type === 'text' && !trimmed) {
        onCommitPageElements(
          targetPage.id,
          targetPage.elements.filter((e) => e.id !== editingText.elementId)
        );
      } else {
        onCommitPageElements(
          targetPage.id,
          targetPage.elements.map((e) =>
            e.id === editingText.elementId ? { ...e, text: editingDraft } : e
          )
        );
      }
    }
    setEditingText(null);
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (editingText) {
      commitInlineText();
    }

    const canvas = canvasRef.current;
    if (canvas) {
      try {
        canvas.setPointerCapture(e.pointerId);
      } catch {
        // Ignore if pointer already released
      }
    }

    if (e.pointerType === 'touch') {
      activeTouchPointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (activeTouchPointersRef.current.size >= 2) {
        const pts = Array.from(activeTouchPointersRef.current.values());
        const p1 = pts[0];
        const p2 = pts[1];
        const d = Math.hypot(p2.x - p1.x, p2.y - p1.y);
        pinchStateRef.current = {
          lastDist: Math.max(1, d),
          lastMidX: (p1.x + p2.x) / 2,
          lastMidY: (p1.y + p2.y) / 2,
        };
        if (interactionRef.current.type === 'draw') liveDrawStrokeRef.current = null;
        if (interactionRef.current.type === 'shape') liveShapeRef.current = null;
        setLiveElements(null);
        lassoPointsRef.current = null;
        boxSelectRectRef.current = null;
        interactionRef.current = { type: 'none' };
        drawOverlay();
        return;
      }
    }

    const isPalmTouch = stylusSettings.stylusOnly && e.pointerType === 'touch';

    const pt = screenToWorld(e.clientX, e.clientY);
    cursorWorldRef.current = pt;
    cursorPointerTypeRef.current = e.pointerType;

    if (e.button === 1 || spacePressed || activeTool === 'pan' || isPalmTouch) {
      interactionRef.current = {
        type: 'pan',
        startScreenX: e.clientX,
        startScreenY: e.clientY,
        origOffsetX: viewport.offsetX,
        origOffsetY: viewport.offsetY,
      };
      return;
    }

    if (e.button !== 0) return;

    if (activeTool === 'laser') {
      laserPointsRef.current.push({ x: pt.x, y: pt.y, t: performance.now() });
      drawOverlay();
      startLaserLoop();
      return;
    }

    const target = findPageTargetAtWorld(pt);
    const targetPage = target.page;
    const offX = target.offsetX;
    const offY = target.offsetY;
    const localPt = { x: pt.x - offX, y: pt.y - offY };

    if (targetPage.id !== page.id) {
      onSelectPage(targetPage.id);
    }

    // Gaomon / Stylus pre-contact hover guard for drawing tools
    const isDrawingTool =
      activeTool === 'pen' ||
      activeTool === 'pencil' ||
      activeTool === 'highlighter' ||
      activeTool === 'shape' ||
      activeTool === 'eraser';

    if (e.pointerType === 'pen' && isDrawingTool) {
      if ((e.buttons & 1) === 0) return;
      const needThreshold =
        stylusSettings.activationThreshold > 0 &&
        e.pressure < stylusSettings.activationThreshold;
      const needMove = stylusSettings.minMovePx > 0;
      if (needThreshold || needMove) {
        const snap =
          activeTool === 'pen' || activeTool === 'pencil' || activeTool === 'highlighter'
            ? snapPointToRuler(pt.x, pt.y, ruler)
            : { x: pt.x, y: pt.y, snapped: false };
        const kind =
          activeTool === 'shape'
            ? 'shape'
            : activeTool === 'eraser'
              ? eraserMode === 'stroke'
                ? 'eraseStroke'
                : 'erasePartial'
              : 'draw';
        interactionRef.current = {
          type: 'penPending',
          kind,
          pageId: targetPage.id,
          offsetX: offX,
          offsetY: offY,
          startClientX: e.clientX,
          startClientY: e.clientY,
          startLocal: { x: snap.x - offX, y: snap.y - offY },
          startSnapped: snap.snapped,
          maxPressure: e.pressure || 0,
          downTime: e.nativeEvent.timeStamp || performance.now(),
        };
        drawOverlay();
        return;
      }
    }

    // Pen / Pencil / Highlighter
    if (activeTool === 'pen' || activeTool === 'pencil' || activeTool === 'highlighter') {
      const snap = snapPointToRuler(pt.x, pt.y, ruler);
      const localX = snap.x - offX;
      const localY = snap.y - offY;
      const pressure = e.pointerType === 'pen' && e.pressure > 0 ? e.pressure : 0.52;
      const nowTs = e.nativeEvent.timeStamp || performance.now();
      const highlightMode =
        activeTool === 'highlighter' ? activePenSlot.highlightMode || 'pdf' : undefined;
      const startPt: Point = { x: localX, y: localY, pressure, t: Date.now() };
      const stroke: StrokeItem = {
        id: uid('stroke'),
        type: 'stroke',
        tool: activeTool,
        color: activePenSlot.color,
        width: activePenSlot.width,
        opacity: activePenSlot.opacity,
        lineStyle: activePenSlot.lineStyle || 'solid',
        highlightMode,
        points: highlightMode === 'block' ? [startPt, { ...startPt }] : [startPt],
      };
      interactionRef.current = {
        type: 'draw',
        pageId: targetPage.id,
        offsetX: offX,
        offsetY: offY,
        stroke,
        rulerSnapped: snap.snapped,
        lastRaw: { x: localX, y: localY },
        lastRawTime: nowTs,
        lastPressure: pressure,
      };
      liveDrawStrokeRef.current = { pageId: targetPage.id, stroke };
      drawOverlay();
      if (selectedIds.length > 0) {
        onSelectedIdsChange([]);
      }
      return;
    }

    // Eraser
    if (activeTool === 'eraser') {
      onSelectedIdsChange([]);
      if (eraserMode === 'stroke') {
        interactionRef.current = {
          type: 'eraseStroke',
          pageId: targetPage.id,
          offsetX: offX,
          offsetY: offY,
        };
        const filtered = targetPage.elements.filter(
          (el) => (el.type === 'image' && el.locked) || !hitTestElement(el, localPt, 10)
        );
        setLiveElements({
          pageId: targetPage.id,
          items: filtered.length !== targetPage.elements.length ? filtered : [...targetPage.elements],
        });
      } else {
        interactionRef.current = {
          type: 'erasePartial',
          pageId: targetPage.id,
          offsetX: offX,
          offsetY: offY,
        };
        const next: BoardElement[] = [];
        for (const el of targetPage.elements) {
          if (el.type === 'stroke') {
            next.push(...eraseStrokePartial(el, localPt, eraserSize / 2));
          } else {
            next.push(el);
          }
        }
        setLiveElements({ pageId: targetPage.id, items: next });
      }
      return;
    }

    // Shapes (with CAD OSNAP start point)
    if (activeTool === 'shape') {
      const startSnap = findBestOsnap(
        targetPage.elements,
        localPt,
        null,
        osnap,
        10 / viewport.zoom,
        { drawingShapeType: activeShape }
      );
      const sx = startSnap ? startSnap.x : localPt.x;
      const sy = startSnap ? startSnap.y : localPt.y;
      osnapCandidateRef.current = startSnap
        ? { pageId: targetPage.id, offsetX: offX, offsetY: offY, snap: startSnap }
        : null;
      shiftAngleLineRef.current = false;

      const shape: ShapeItem = {
        id: uid('shape'),
        type: 'shape',
        shapeType: activeShape,
        x: sx,
        y: sy,
        width: 1,
        height: 1,
        rotation: 0,
        strokeColor: shapeStrokeColor,
        fillColor: shapeFillColor,
        fillOpacity: shapeFillColor === 'transparent' ? 0 : 0.25,
        strokeWidth: shapeStrokeWidth,
        lineStyle: shapeLineStyle,
        dashed: shapeLineStyle !== 'solid',
        rows: 3,
        cols: 3,
        ...(isSpatialShapeType(activeShape)
          ? initSpatialShapeData(activeShape, sx, sy, 1, 1)
          : {}),
      };
      interactionRef.current = {
        type: 'shape',
        pageId: targetPage.id,
        offsetX: offX,
        offsetY: offY,
        shape,
        startX: sx,
        startY: sy,
        deferredEllipse:
          isLinearShapeType(activeShape) ? startSnap?.deferredEllipse : undefined,
        deferredAnchor:
          isLinearShapeType(activeShape) && startSnap?.deferredEllipse
            ? { x: sx, y: sy }
            : undefined,
      };
      liveShapeRef.current = { pageId: targetPage.id, shape };
      drawOverlay();
      if (selectedIds.length > 0) {
        onSelectedIdsChange([]);
      }
      return;
    }

    // Text tool
    if (activeTool === 'text') {
      const hitText = [...targetPage.elements]
        .reverse()
        .find((el) => (el.type === 'text' || el.type === 'sticky') && hitTestElement(el, localPt, 4));
      if (hitText && (hitText.type === 'text' || hitText.type === 'sticky')) {
        setEditingText({ pageId: targetPage.id, elementId: hitText.id });
        setEditingDraft(hitText.text);
        return;
      }

      const isDarkPaper = isDarkBoardTemplate(targetPage.template);
      const newText: TextItem = {
        id: uid('text'),
        type: 'text',
        x: localPt.x,
        y: localPt.y,
        width: 260,
        height: 80,
        rotation: 0,
        text: '',
        fontSize: 20,
        fontFamily: '"DM Sans", sans-serif',
        color: isDarkPaper ? '#F8FAFC' : '#0F172A',
        bold: false,
        italic: false,
        align: 'left',
        bgColor: 'transparent',
      };
      onCommitPageElements(targetPage.id, [...targetPage.elements, newText]);
      setEditingText({ pageId: targetPage.id, elementId: newText.id });
      setEditingDraft('');
      onSelectTool('select');
      onSelectedIdsChange([newText.id]);
      return;
    }

    // Select tool
    if (activeTool === 'select') {
      if (selectMode === 'crop') {
        if (selectedIds.length > 0) {
          onSelectedIdsChange([]);
        }
        setCropRegion(null);
        interactionRef.current = {
          type: 'boxSelect',
          pageId: targetPage.id,
          offsetX: offX,
          offsetY: offY,
          startX: localPt.x,
          startY: localPt.y,
          curX: localPt.x,
          curY: localPt.y,
          isCrop: true,
        };
        boxSelectRectRef.current = {
          offsetX: offX,
          offsetY: offY,
          box: { x: localPt.x, y: localPt.y, width: 0, height: 0 },
          isCrop: true,
        };
        drawOverlay();
        return;
      }

      // Shift + Left-Click: Select / multi-select sub-parts (edges & vertices) of a shape
      if (e.shiftKey && e.button === 0) {
        const candidates: ShapeItem[] = [];
        if (subpartSelRef.current) {
          const spEl = targetPage.elements.find(
            (el): el is ShapeItem =>
              el.id === subpartSelRef.current?.shapeId && el.type === 'shape'
          );
          if (spEl) candidates.push(spEl);
        }
        if (selectedIds.length === 1 && targetPage.id === page.id) {
          const selEl = targetPage.elements.find(
            (el): el is ShapeItem =>
              el.id === selectedIds[0] &&
              el.type === 'shape' &&
              !candidates.some((c) => c.id === el.id)
          );
          if (selEl) candidates.push(selEl);
        }
        for (const el of [...targetPage.elements].reverse()) {
          if (
            el.type === 'shape' &&
            canEditShapeSubparts(el) &&
            !candidates.some((c) => c.id === el.id)
          ) {
            candidates.push(el);
          }
        }

        for (const cand of candidates) {
          const subpart = hitTestShapeSubpart(cand, localPt, viewport.zoom);
          if (subpart) {
            if (targetPage.id !== page.id) onSelectPage(targetPage.id);
            let nextShape = cand;
            if (!hasEditableVertices(cand)) {
              nextShape = ensureShapeEditableGeometry(cand);
              onCommitPageElements(
                targetPage.id,
                targetPage.elements.map((el) => (el.id === cand.id ? nextShape : el))
              );
            }
            onSelectedIdsChange([cand.id]);
            setSubpartSel((prev) => {
              const base: ShapeSubpartSelection =
                prev && prev.shapeId === cand.id
                  ? prev
                  : { shapeId: cand.id, vertices: [], edges: [] };
              if (subpart.kind === 'vertex') {
                const exists = base.vertices.includes(subpart.index);
                const vertices = exists
                  ? base.vertices.filter((i) => i !== subpart.index)
                  : [...base.vertices, subpart.index];
                return vertices.length === 0 && base.edges.length === 0
                  ? null
                  : { ...base, vertices };
              } else {
                const exists = base.edges.includes(subpart.index);
                const edges = exists
                  ? base.edges.filter((i) => i !== subpart.index)
                  : [...base.edges, subpart.index];
                return edges.length === 0 && base.vertices.length === 0
                  ? null
                  : { ...base, edges };
              }
            });
            setSelMenu(null);
            return;
          }
        }
      }

      if (targetPage.id === page.id && selectionBBox && selectedIds.length > 0 && !e.shiftKey) {
        if (
          localPt.x >= selectionBBox.x &&
          localPt.x <= selectionBBox.x + selectionBBox.width &&
          localPt.y >= selectionBBox.y &&
          localPt.y <= selectionBBox.y + selectionBBox.height
        ) {
          interactionRef.current = {
            type: 'moveSelected',
            pageId: targetPage.id,
            offsetX: offX,
            offsetY: offY,
            lastX: localPt.x,
            lastY: localPt.y,
            snapshot: targetPage.elements,
          };
          setLiveElements({ pageId: targetPage.id, items: targetPage.elements });
          return;
        }
      }

      const hit = [...targetPage.elements]
        .reverse()
        .find((el) => !(el.type === 'image' && el.locked) && hitTestElement(el, localPt, 8 / viewport.zoom));

      if (hit) {
        if (e.shiftKey && targetPage.id === page.id) {
          setSubpartSel(null);
          const exists = selectedIds.includes(hit.id);
          onSelectedIdsChange(
            exists ? selectedIds.filter((id) => id !== hit.id) : [...selectedIds, hit.id]
          );
        } else {
          if (subpartSelRef.current && subpartSelRef.current.shapeId !== hit.id) {
            setSubpartSel(null);
          }
          onSelectedIdsChange([hit.id]);
        }
        interactionRef.current = {
          type: 'moveSelected',
          pageId: targetPage.id,
          offsetX: offX,
          offsetY: offY,
          lastX: localPt.x,
          lastY: localPt.y,
          snapshot: targetPage.elements,
        };
        setLiveElements({ pageId: targetPage.id, items: targetPage.elements });
        return;
      }

      setSubpartSel(null);
      if (selectedIds.length > 0) {
        onSelectedIdsChange([]);
      }
      if (selectMode === 'lasso') {
        interactionRef.current = {
          type: 'lasso',
          pageId: targetPage.id,
          offsetX: offX,
          offsetY: offY,
          points: [localPt],
        };
        lassoPointsRef.current = { offsetX: offX, offsetY: offY, points: [localPt] };
        drawOverlay();
      } else {
        interactionRef.current = {
          type: 'boxSelect',
          pageId: targetPage.id,
          offsetX: offX,
          offsetY: offY,
          startX: localPt.x,
          startY: localPt.y,
          curX: localPt.x,
          curY: localPt.y,
        };
        boxSelectRectRef.current = {
          offsetX: offX,
          offsetY: offY,
          box: { x: localPt.x, y: localPt.y, width: 0, height: 0 },
        };
        drawOverlay();
      }
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.pointerType === 'touch' && activeTouchPointersRef.current.has(e.pointerId)) {
      activeTouchPointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pinchStateRef.current && activeTouchPointersRef.current.size >= 2) {
        const pts = Array.from(activeTouchPointersRef.current.values());
        const p1 = pts[0];
        const p2 = pts[1];
        const newDist = Math.max(1, Math.hypot(p2.x - p1.x, p2.y - p1.y));
        const newMidX = (p1.x + p2.x) / 2;
        const newMidY = (p1.y + p2.y) / 2;

        const prevPinch = pinchStateRef.current;
        const scaleFactor = newDist / prevPinch.lastDist;
        const dx = newMidX - prevPinch.lastMidX;
        const dy = newMidY - prevPinch.lastMidY;

        const rect = canvasRef.current?.getBoundingClientRect();
        const anchorX = newMidX - (rect?.left ?? 0);
        const anchorY = newMidY - (rect?.top ?? 0);

        onViewportChange((prev) => {
          const nextZoom = Math.min(4, Math.max(0.2, prev.zoom * scaleFactor));
          const ratio = nextZoom / prev.zoom;
          const nextOffsetX = anchorX - (anchorX - (prev.offsetX + dx)) * ratio;
          const nextOffsetY = anchorY - (anchorY - (prev.offsetY + dy)) * ratio;
          if (isPagedMode) {
            syncActivePageFromOffsetY(nextOffsetY, nextZoom);
          }
          return {
            zoom: nextZoom,
            offsetX: nextOffsetX,
            offsetY: nextOffsetY,
          };
        });

        pinchStateRef.current = {
          lastDist: newDist,
          lastMidX: newMidX,
          lastMidY: newMidY,
        };
        return;
      }
    }

    const pt = screenToWorld(e.clientX, e.clientY);
    cursorWorldRef.current = pt;
    cursorPointerTypeRef.current = e.pointerType;

    if (activeTool === 'laser' && e.buttons > 0) {
      laserPointsRef.current.push({ x: pt.x, y: pt.y, t: performance.now() });
      drawOverlay();
      startLaserLoop();
      return;
    }

    let mode = interactionRef.current;
    if (mode.type === 'none') {
      if (activeTool === 'shape' && (osnap.enabled || osnap.oneShot)) {
        const target = findPageTargetAtWorld(pt);
        const hLocal = { x: pt.x - target.offsetX, y: pt.y - target.offsetY };
        const snap = findBestOsnap(
          target.page.elements,
          hLocal,
          null,
          osnap,
          10 / viewport.zoom,
          { drawingShapeType: activeShape }
        );
        osnapCandidateRef.current = snap
          ? { pageId: target.page.id, offsetX: target.offsetX, offsetY: target.offsetY, snap }
          : null;
        drawOverlay();
        return;
      }
      if (osnapCandidateRef.current) {
        osnapCandidateRef.current = null;
        drawOverlay();
      }
      if (
        activeTool === 'eraser' ||
        (e.pointerType === 'pen' &&
          (activeTool === 'pen' || activeTool === 'pencil' || activeTool === 'highlighter'))
      ) {
        drawOverlay();
      }
      return;
    }

    if (mode.type === 'penPending') {
      const pending = mode;
      const nativeEv = e.nativeEvent as PointerEvent;
      const coalesced =
        typeof nativeEv.getCoalescedEvents === 'function'
          ? nativeEv.getCoalescedEvents()
          : [];
      const evList = coalesced.length > 0 ? coalesced : [nativeEv];
      const rect = canvasRef.current?.getBoundingClientRect();

      let activatedCe: PointerEvent | null = null;
      let movedPx = 0;

      for (const ce of evList) {
        if ((ce.buttons & 1) === 0) continue;
        pending.maxPressure = Math.max(pending.maxPressure, ce.pressure || 0);
        const dPx = Math.hypot(ce.clientX - pending.startClientX, ce.clientY - pending.startClientY);
        if (
          (ce.pressure || 0) >= stylusSettings.activationThreshold &&
          dPx >= stylusSettings.minMovePx
        ) {
          activatedCe = ce;
          movedPx = dPx;
          break;
        }
      }

      if (!activatedCe) {
        drawOverlay();
        return;
      }

      const sx = activatedCe.clientX - (rect?.left ?? 0);
      const sy = activatedCe.clientY - (rect?.top ?? 0);
      const wx = rect ? (sx - viewport.offsetX) / viewport.zoom : pt.x;
      const wy = rect ? (sy - viewport.offsetY) / viewport.zoom : pt.y;
      const targetPage = pages.find((p) => p.id === pending.pageId) || page;

      if (pending.kind === 'draw') {
        const snap = snapPointToRuler(wx, wy, ruler);
        const startPtCoords =
          movedPx > 3
            ? { x: snap.x - pending.offsetX, y: snap.y - pending.offsetY }
            : pending.startLocal;
        const pressure = activatedCe.pressure > 0 ? activatedCe.pressure : 0.52;
        const highlightMode =
          activeTool === 'highlighter' ? activePenSlot.highlightMode || 'pdf' : undefined;
        const firstPt: Point = {
          x: startPtCoords.x,
          y: startPtCoords.y,
          pressure,
          t: Date.now(),
        };
        const stroke: StrokeItem = {
          id: uid('stroke'),
          type: 'stroke',
          tool: activeTool === 'pencil' || activeTool === 'highlighter' ? activeTool : 'pen',
          color: activePenSlot.color,
          width: activePenSlot.width,
          opacity: activePenSlot.opacity,
          lineStyle: activePenSlot.lineStyle || 'solid',
          highlightMode,
          points: highlightMode === 'block' ? [firstPt, { ...firstPt }] : [firstPt],
        };
        const promoted: Extract<InteractionMode, { type: 'draw' }> = {
          type: 'draw',
          pageId: pending.pageId,
          offsetX: pending.offsetX,
          offsetY: pending.offsetY,
          stroke,
          rulerSnapped: snap.snapped,
          lastRaw: startPtCoords,
          lastRawTime: activatedCe.timeStamp || performance.now(),
          lastPressure: pressure,
        };
        interactionRef.current = promoted;
        mode = promoted;
        liveDrawStrokeRef.current = { pageId: pending.pageId, stroke };
        if (selectedIds.length > 0) onSelectedIdsChange([]);
      } else if (pending.kind === 'shape') {
        const startCoords =
          movedPx > 4
            ? { x: wx - pending.offsetX, y: wy - pending.offsetY }
            : pending.startLocal;
        const startSnap = findBestOsnap(
          targetPage.elements,
          startCoords,
          null,
          osnap,
          10 / viewport.zoom,
          { drawingShapeType: activeShape }
        );
        const sx = startSnap ? startSnap.x : startCoords.x;
        const sy = startSnap ? startSnap.y : startCoords.y;
        const shape: ShapeItem = {
          id: uid('shape'),
          type: 'shape',
          shapeType: activeShape,
          x: sx,
          y: sy,
          width: 1,
          height: 1,
          rotation: 0,
          strokeColor: shapeStrokeColor,
          fillColor: shapeFillColor,
          fillOpacity: shapeFillColor === 'transparent' ? 0 : 0.25,
          strokeWidth: shapeStrokeWidth,
          lineStyle: shapeLineStyle,
          dashed: shapeLineStyle !== 'solid',
          rows: 3,
          cols: 3,
          ...(isSpatialShapeType(activeShape)
            ? initSpatialShapeData(activeShape, sx, sy, 1, 1)
            : {}),
        };
        interactionRef.current = {
          type: 'shape',
          pageId: pending.pageId,
          offsetX: pending.offsetX,
          offsetY: pending.offsetY,
          shape,
          startX: sx,
          startY: sy,
          deferredEllipse:
            isLinearShapeType(activeShape) ? startSnap?.deferredEllipse : undefined,
          deferredAnchor:
            isLinearShapeType(activeShape) && startSnap?.deferredEllipse
              ? { x: sx, y: sy }
              : undefined,
        };
        liveShapeRef.current = { pageId: pending.pageId, shape };
        if (selectedIds.length > 0) onSelectedIdsChange([]);
        drawOverlay();
        return;
      } else if (pending.kind === 'eraseStroke') {
        onSelectedIdsChange([]);
        const actLocal = { x: wx - pending.offsetX, y: wy - pending.offsetY };
        interactionRef.current = {
          type: 'eraseStroke',
          pageId: pending.pageId,
          offsetX: pending.offsetX,
          offsetY: pending.offsetY,
        };
        const filtered = targetPage.elements.filter(
          (el) => (el.type === 'image' && el.locked) || !hitTestElement(el, actLocal, 10)
        );
        setLiveElements({
          pageId: pending.pageId,
          items: filtered.length !== targetPage.elements.length ? filtered : [...targetPage.elements],
        });
        drawOverlay();
        return;
      } else if (pending.kind === 'erasePartial') {
        onSelectedIdsChange([]);
        const actLocal = { x: wx - pending.offsetX, y: wy - pending.offsetY };
        interactionRef.current = {
          type: 'erasePartial',
          pageId: pending.pageId,
          offsetX: pending.offsetX,
          offsetY: pending.offsetY,
        };
        const next: BoardElement[] = [];
        for (const el of targetPage.elements) {
          if (el.type === 'stroke') {
            next.push(...eraseStrokePartial(el, actLocal, eraserSize / 2));
          } else {
            next.push(el);
          }
        }
        setLiveElements({ pageId: pending.pageId, items: next });
        drawOverlay();
        return;
      }
    }

    if (mode.type === 'pan') {
      const dx = e.clientX - mode.startScreenX;
      const dy = e.clientY - mode.startScreenY;
      onViewportChange((prev) => {
        const nextOffsetY = mode.origOffsetY + dy;
        if (isPagedMode) {
          syncActivePageFromOffsetY(nextOffsetY, prev.zoom);
        }
        return {
          ...prev,
          offsetX: mode.origOffsetX + dx,
          offsetY: nextOffsetY,
        };
      });
      return;
    }

    const localPt = { x: pt.x - mode.offsetX, y: pt.y - mode.offsetY };

    if (mode.type === 'draw') {
      const nativeEv = e.nativeEvent as PointerEvent;
      const coalesced =
        typeof nativeEv.getCoalescedEvents === 'function'
          ? nativeEv.getCoalescedEvents()
          : [];
      const evList = coalesced.length > 0 ? coalesced : [nativeEv];
      const rect = canvasRef.current?.getBoundingClientRect();
      const minStepWorld = Math.max(0.85, 1.4 / viewport.zoom);
      let addedAny = false;

      const isBlockHighlight =
        mode.stroke.tool === 'highlighter' && mode.stroke.highlightMode === 'block';
      const isStraightHighlight =
        mode.stroke.tool === 'highlighter' &&
        !isBlockHighlight &&
        Boolean(activePenSlot.highlightStraight || e.shiftKey);

      for (const ce of evList) {
        if (ce.pointerType === 'pen' && (ce.buttons & 1) === 0) continue;
        if (
          ce.pointerType === 'pen' &&
          stylusSettings.activationThreshold > 0 &&
          ce.pressure > 0 &&
          ce.pressure < stylusSettings.activationThreshold * 0.45 &&
          mode.stroke.points.length >= 2
        ) {
          continue;
        }

        const sx = ce.clientX - (rect?.left ?? 0);
        const sy = ce.clientY - (rect?.top ?? 0);
        const wx = (sx - viewport.offsetX) / viewport.zoom;
        const wy = (sy - viewport.offsetY) / viewport.zoom;
        const snap = snapPointToRuler(wx, wy, ruler);
        const rawX = snap.x - mode.offsetX;
        const rawY = snap.y - mode.offsetY;

        if (isBlockHighlight) {
          const origin = mode.stroke.points[0];
          mode.stroke.points = [
            origin,
            { x: rawX, y: rawY, pressure: 0.5, t: Date.now() },
          ];
          mode.lastRaw = { x: rawX, y: rawY };
          cursorWorldRef.current = { x: wx, y: wy };
          addedAny = true;
          continue;
        }

        if (isStraightHighlight) {
          const origin = mode.stroke.points[0];
          const horiz = Math.abs(rawX - origin.x) >= Math.abs(rawY - origin.y);
          const endX = horiz ? rawX : origin.x;
          const endY = horiz ? origin.y : rawY;
          mode.stroke.points = [
            origin,
            { x: endX, y: endY, pressure: 0.55, t: Date.now() },
          ];
          mode.lastRaw = { x: endX, y: endY };
          cursorWorldRef.current = { x: wx, y: wy };
          addedAny = true;
          continue;
        }

        const stepDist = Math.hypot(rawX - mode.lastRaw.x, rawY - mode.lastRaw.y);
        if (stepDist < minStepWorld) continue;

        const ts = ce.timeStamp || performance.now();
        const dt = Math.max(1, ts - mode.lastRawTime);
        const speed = stepDist / dt;

        let p: number;
        if (ce.pointerType === 'pen' && ce.pressure > 0) {
          p = mode.lastPressure * 0.5 + ce.pressure * 0.5;
        } else {
          const targetP = 0.58 - Math.min(1, speed / 2.2) * 0.18;
          p = mode.lastPressure * 0.65 + targetP * 0.35;
        }

        const pts = mode.stroke.points;
        const last = pts[pts.length - 1];
        const smoothX = !snap.snapped && last ? last.x * 0.36 + rawX * 0.64 : rawX;
        const smoothY = !snap.snapped && last ? last.y * 0.36 + rawY * 0.64 : rawY;

        pts.push({
          x: smoothX,
          y: smoothY,
          pressure: p,
          t: Date.now(),
        });

        mode.lastRaw = { x: rawX, y: rawY };
        mode.lastRawTime = ts;
        mode.lastPressure = p;
        cursorWorldRef.current = { x: wx, y: wy };
        addedAny = true;
      }

      if (addedAny) {
        liveDrawStrokeRef.current = { pageId: mode.pageId, stroke: mode.stroke };
        drawOverlay();
      }
      return;
    }

    if (mode.type === 'shape') {
      const targetPage = pages.find((p) => p.id === mode.pageId) || page;
      const isLinear = isLinearShapeType(mode.shape.shapeType);
      const baseStartX = mode.deferredAnchor ? mode.deferredAnchor.x : mode.startX;
      const baseStartY = mode.deferredAnchor ? mode.deferredAnchor.y : mode.startY;
      const fromPt = { x: baseStartX, y: baseStartY };
      const snap = findBestOsnap(
        targetPage.elements,
        localPt,
        fromPt,
        osnap,
        10 / viewport.zoom,
        { drawingShapeType: mode.shape.shapeType }
      );

      let activeStartX = baseStartX;
      let activeStartY = baseStartY;
      let endPt = { x: localPt.x, y: localPt.y };

      if (snap) {
        if (
          isLinear &&
          mode.deferredEllipse &&
          mode.deferredAnchor &&
          snap.type === 'tangent' &&
          snap.deferredEllipse
        ) {
          const common = solveCommonTangent(
            mode.deferredEllipse,
            mode.deferredAnchor,
            snap.deferredEllipse,
            snap
          );
          if (common) {
            activeStartX = common.p1.x;
            activeStartY = common.p1.y;
            endPt = common.p2;
            osnapCandidateRef.current = {
              pageId: mode.pageId,
              offsetX: mode.offsetX,
              offsetY: mode.offsetY,
              snap: { ...snap, x: common.p2.x, y: common.p2.y },
            };
          } else {
            endPt = { x: snap.x, y: snap.y };
            osnapCandidateRef.current = {
              pageId: mode.pageId,
              offsetX: mode.offsetX,
              offsetY: mode.offsetY,
              snap,
            };
          }
        } else {
          endPt = { x: snap.x, y: snap.y };
          if (isLinear && mode.deferredEllipse && mode.deferredAnchor) {
            const tangentStart = resolveDeferredTangentStart(
              mode.deferredEllipse,
              endPt,
              mode.deferredAnchor
            );
            if (tangentStart) {
              activeStartX = tangentStart.x;
              activeStartY = tangentStart.y;
            }
          }
          osnapCandidateRef.current = {
            pageId: mode.pageId,
            offsetX: mode.offsetX,
            offsetY: mode.offsetY,
            snap,
          };
        }
        shiftAngleLineRef.current = false;
        magneticGuideRef.current = null;
      } else {
        osnapCandidateRef.current = null;
        if (e.shiftKey) {
          magneticGuideRef.current = null;
          if (isLinear) {
            const rawW = localPt.x - baseStartX;
            const rawH = localPt.y - baseStartY;
            const len = Math.hypot(rawW, rawH);
            if (len > 1) {
              const rawAngle = Math.atan2(rawH, rawW);
              const step = Math.PI / 4; // 8 CAD directions: 0°, 45°, 90°, 135°, 180°, 225°, 270°, 315°
              const snappedAngle = Math.round(rawAngle / step) * step;
              let sw = Math.cos(snappedAngle) * len;
              let sh = Math.sin(snappedAngle) * len;
              if (Math.abs(sw) < 1e-6) sw = 0;
              if (Math.abs(sh) < 1e-6) sh = 0;
              endPt = { x: baseStartX + sw, y: baseStartY + sh };
            }
            shiftAngleLineRef.current = true;
          } else {
            const rawW = localPt.x - baseStartX;
            const rawH = localPt.y - baseStartY;
            const s = Math.max(Math.abs(rawW), Math.abs(rawH));
            endPt = {
              x: baseStartX + (rawW < 0 ? -s : s),
              y: baseStartY + (rawH < 0 ? -s : s),
            };
            shiftAngleLineRef.current = false;
          }
        } else {
          shiftAngleLineRef.current = false;
          if (isLinear) {
            const mag = findMagneticLineSnap(
              targetPage.elements,
              { x: baseStartX, y: baseStartY },
              localPt,
              viewport.zoom
            );
            if (mag) {
              endPt = mag.point;
              magneticGuideRef.current = {
                pageId: mode.pageId,
                offsetX: mode.offsetX,
                offsetY: mode.offsetY,
                guide: mag.guide,
              };
            } else {
              magneticGuideRef.current = null;
            }
          } else {
            magneticGuideRef.current = null;
          }
        }

        if (isLinear && mode.deferredEllipse && mode.deferredAnchor) {
          const tangentStart = resolveDeferredTangentStart(
            mode.deferredEllipse,
            endPt,
            mode.deferredAnchor
          );
          if (tangentStart) {
            activeStartX = tangentStart.x;
            activeStartY = tangentStart.y;
          }
        }
      }

      mode.startX = activeStartX;
      mode.startY = activeStartY;
      const nextW = endPt.x - activeStartX;
      const nextH = endPt.y - activeStartY;
      const spatialPatch = isSpatialShapeType(mode.shape.shapeType)
        ? initSpatialShapeData(mode.shape.shapeType, activeStartX, activeStartY, nextW, nextH)
        : undefined;
      mode.shape = {
        ...mode.shape,
        x: activeStartX,
        y: activeStartY,
        width: nextW,
        height: nextH,
        ...(spatialPatch || {}),
      };
      liveShapeRef.current = { pageId: mode.pageId, shape: mode.shape };
      drawOverlay();
      return;
    }

    if (mode.type === 'eraseStroke') {
      const targetPage = pages.find((p) => p.id === mode.pageId) || page;
      setLiveElements((prev) => ({
        pageId: mode.pageId,
        items: (prev?.pageId === mode.pageId ? prev.items : targetPage.elements).filter(
          (el) => (el.type === 'image' && el.locked) || !hitTestElement(el, localPt, 10)
        ),
      }));
      drawOverlay();
      return;
    }

    if (mode.type === 'erasePartial') {
      const targetPage = pages.find((p) => p.id === mode.pageId) || page;
      setLiveElements((prev) => {
        const source = prev?.pageId === mode.pageId ? prev.items : targetPage.elements;
        const next: BoardElement[] = [];
        for (const el of source) {
          if (el.type === 'stroke') {
            next.push(...eraseStrokePartial(el, localPt, eraserSize / 2));
          } else {
            next.push(el);
          }
        }
        return { pageId: mode.pageId, items: next };
      });
      drawOverlay();
      return;
    }

    if (mode.type === 'lasso') {
      const last = mode.points[mode.points.length - 1];
      if (!last || dist(last, localPt) >= 5) {
        mode.points.push(localPt);
        lassoPointsRef.current = { offsetX: mode.offsetX, offsetY: mode.offsetY, points: mode.points };
        drawOverlay();
      }
      return;
    }

    if (mode.type === 'boxSelect') {
      mode.curX = localPt.x;
      mode.curY = localPt.y;
      const x = Math.min(mode.startX, localPt.x);
      const y = Math.min(mode.startY, localPt.y);
      const width = Math.abs(localPt.x - mode.startX);
      const height = Math.abs(localPt.y - mode.startY);
      boxSelectRectRef.current = {
        offsetX: mode.offsetX,
        offsetY: mode.offsetY,
        box: { x, y, width, height },
        isCrop: mode.isCrop,
      };
      drawOverlay();
      return;
    }

    if (mode.type === 'moveSelected') {
      const dx = localPt.x - mode.lastX;
      const dy = localPt.y - mode.lastY;
      mode.lastX = localPt.x;
      mode.lastY = localPt.y;
      const targetPage = pages.find((p) => p.id === mode.pageId) || page;
      setLiveElements((prev) => ({
        pageId: mode.pageId,
        items: (prev?.pageId === mode.pageId ? prev.items : targetPage.elements).map((el) =>
          selectedIds.includes(el.id) ? translateElement(el, dx, dy) : el
        ),
      }));
      return;
    }

    if (mode.type === 'resizeSelected') {
      const { origBox, handle, snapshot } = mode;
      let nx = origBox.x;
      let ny = origBox.y;
      let nw = origBox.width;
      let nh = origBox.height;

      if (handle === 'se') {
        nw = Math.max(16, localPt.x - origBox.x);
        nh = Math.max(16, localPt.y - origBox.y);
      } else if (handle === 'nw') {
        nw = Math.max(16, origBox.x + origBox.width - localPt.x);
        nh = Math.max(16, origBox.y + origBox.height - localPt.y);
        nx = origBox.x + origBox.width - nw;
        ny = origBox.y + origBox.height - nh;
      } else if (handle === 'ne') {
        nw = Math.max(16, localPt.x - origBox.x);
        nh = Math.max(16, origBox.y + origBox.height - localPt.y);
        ny = origBox.y + origBox.height - nh;
      } else if (handle === 'sw') {
        nw = Math.max(16, origBox.x + origBox.width - localPt.x);
        nh = Math.max(16, localPt.y - origBox.y);
        nx = origBox.x + origBox.width - nw;
      }

      const newBox: BBox = { x: nx, y: ny, width: nw, height: nh };
      setLiveElements({
        pageId: mode.pageId,
        items: snapshot.map((el) =>
          selectedIds.includes(el.id) ? scaleElementInBox(el, origBox, newBox) : el
        ),
      });
      return;
    }

    if (mode.type === 'rotateSelected') {
      const curAngle =
        (Math.atan2(localPt.y - mode.center.y, localPt.x - mode.center.x) * 180) / Math.PI;
      const delta = curAngle - mode.startAngle;
      mode.lastDelta = delta;
      setLiveElements({
        pageId: mode.pageId,
        items: mode.snapshot.map((el) =>
          selectedIds.includes(el.id)
            ? rotateElementAround(el, mode.center, delta)
            : el
        ),
      });
      return;
    }

    if (mode.type === 'dragVertex') {
      const otherEls = mode.snapshot.filter((el) => el.id !== mode.shapeId);
      const snap = findBestOsnap(
        otherEls,
        localPt,
        mode.origVertex,
        osnap,
        10 / viewport.zoom
      );
      let targetPt = localPt;
      if (snap) {
        targetPt = { x: snap.x, y: snap.y };
        osnapCandidateRef.current = {
          pageId: mode.pageId,
          offsetX: mode.offsetX,
          offsetY: mode.offsetY,
          snap,
        };
        magneticGuideRef.current = null;
      } else {
        osnapCandidateRef.current = null;
        if (e.shiftKey) {
          magneticGuideRef.current = null;
          const dx = localPt.x - mode.origVertex.x;
          const dy = localPt.y - mode.origVertex.y;
          const len = Math.hypot(dx, dy);
          if (len > 1) {
            const step = Math.PI / 4;
            const ang = Math.round(Math.atan2(dy, dx) / step) * step;
            targetPt = {
              x: mode.origVertex.x + Math.cos(ang) * len,
              y: mode.origVertex.y + Math.sin(ang) * len,
            };
          }
        } else {
          const activeShapeEl = mode.snapshot.find(
            (el): el is ShapeItem => el.id === mode.shapeId && el.type === 'shape'
          );
          const mag = activeShapeEl
            ? findMagneticVertexSnap(
                activeShapeEl,
                mode.vertexIdx,
                otherEls,
                localPt,
                viewport.zoom
              )
            : null;
          if (mag) {
            targetPt = mag.point;
            magneticGuideRef.current = {
              pageId: mode.pageId,
              offsetX: mode.offsetX,
              offsetY: mode.offsetY,
              guide: mag.guide,
            };
          } else {
            magneticGuideRef.current = null;
          }
        }
      }
      const groupDx = targetPt.x - mode.origVertex.x;
      const groupDy = targetPt.y - mode.origVertex.y;
      setLiveElements({
        pageId: mode.pageId,
        items: mode.snapshot.map((el) => {
          if (el.id !== mode.shapeId || el.type !== 'shape') return el;
          if (mode.origGroupVertices && mode.origGroupVertices.length > 1 && el.vertices) {
            const nextVerts = [...el.vertices];
            for (const gv of mode.origGroupVertices) {
              if (nextVerts[gv.idx]) {
                nextVerts[gv.idx] = {
                  ...nextVerts[gv.idx],
                  x: gv.x + groupDx,
                  y: gv.y + groupDy,
                };
              }
            }
            return withRecomputedSpatialBBox({ ...el, vertices: nextVerts });
          }
          return moveSpatialVertex(el, mode.vertexIdx, targetPt);
        }),
      });
      drawOverlay();
    }
  };

  const handlePointerUp = (e?: React.PointerEvent<HTMLCanvasElement>) => {
    if (e && e.pointerType === 'touch') {
      activeTouchPointersRef.current.delete(e.pointerId);
      if (pinchStateRef.current) {
        if (activeTouchPointersRef.current.size < 2) {
          pinchStateRef.current = null;
          interactionRef.current = { type: 'none' };
        }
        return;
      }
    }

    const mode = interactionRef.current;
    interactionRef.current = { type: 'none' };

    if (mode.type === 'penPending') {
      drawOverlay();
      return;
    }

    if (mode.type === 'draw') {
      const targetPage = pages.find((p) => p.id === mode.pageId) || page;
      const pts = mode.stroke.points;
      const lastPt = pts[pts.length - 1];
      const keepFixedEndpoint =
        mode.stroke.tool === 'highlighter' &&
        (mode.stroke.highlightMode === 'block' || Boolean(activePenSlot.highlightStraight));
      if (
        !keepFixedEndpoint &&
        lastPt &&
        Math.hypot(mode.lastRaw.x - lastPt.x, mode.lastRaw.y - lastPt.y) >= 0.5
      ) {
        pts.push({
          x: mode.lastRaw.x,
          y: mode.lastRaw.y,
          pressure: mode.lastPressure,
          t: Date.now(),
        });
      }
      let added: BoardElement = mode.stroke;
      if (
        inkToShape &&
        !mode.rulerSnapped &&
        (mode.stroke.tool === 'pen' || mode.stroke.tool === 'pencil')
      ) {
        const recognized = recognizeInkShape(mode.stroke);
        if (recognized) {
          added = recognized;
        }
      }
      liveDrawStrokeRef.current = null;
      drawOverlay();
      onCommitPageElements(targetPage.id, [...targetPage.elements, added]);
      return;
    }

    if (mode.type === 'shape') {
      const targetPage = pages.find((p) => p.id === mode.pageId) || page;
      liveShapeRef.current = null;
      osnapCandidateRef.current = null;
      magneticGuideRef.current = null;
      shiftAngleLineRef.current = false;
      drawOverlay();
      if (osnap.oneShot) {
        onOsnapChange((prev) => ({ ...prev, oneShot: null }));
      }
      if (Math.hypot(mode.shape.width, mode.shape.height) >= 8) {
        const finalShape = isSpatialShapeType(mode.shape.shapeType)
          ? withRecomputedSpatialBBox(mode.shape)
          : mode.shape;
        onCommitPageElements(targetPage.id, [...targetPage.elements, finalShape]);
      }
      return;
    }

    if (mode.type === 'eraseStroke' || mode.type === 'erasePartial') {
      if (liveElements && liveElements.pageId === mode.pageId) {
        onCommitPageElements(mode.pageId, liveElements.items);
      }
      setLiveElements(null);
      return;
    }

    if (mode.type === 'lasso') {
      const targetPage = pages.find((p) => p.id === mode.pageId) || page;
      const poly = mode.points;
      lassoPointsRef.current = null;
      drawOverlay();
      if (poly.length >= 3) {
        const matched = targetPage.elements
          .filter((el) => {
            if (el.type === 'image' && el.locked) return false;
            if (el.type === 'stroke') {
              return el.points.some((p) => pointInPolygon(p, poly));
            }
            const b = getElementBBox(el);
            const cx = b.x + b.width / 2;
            const cy = b.y + b.height / 2;
            return pointInPolygon({ x: cx, y: cy }, poly);
          })
          .map((e) => e.id);
        onSelectedIdsChange(matched);
      }
      return;
    }

    if (mode.type === 'boxSelect') {
      const targetPage = pages.find((p) => p.id === mode.pageId) || page;
      const x = Math.min(mode.startX, mode.curX);
      const y = Math.min(mode.startY, mode.curY);
      const width = Math.abs(mode.curX - mode.startX);
      const height = Math.abs(mode.curY - mode.startY);
      boxSelectRectRef.current = null;
      if (mode.isCrop) {
        if (width >= 10 && height >= 10) {
          setCropRegion({
            pageId: targetPage.id,
            offsetX: mode.offsetX,
            offsetY: mode.offsetY,
            box: { x, y, width, height },
          });
        } else {
          setCropRegion(null);
        }
        drawOverlay();
        return;
      }
      drawOverlay();
      if (width > 4 || height > 4) {
        const box = { x, y, width, height };
        const matched = targetPage.elements
          .filter((el) => !(el.type === 'image' && el.locked) && bboxesIntersect(getElementBBox(el), box))
          .map((e) => e.id);
        onSelectedIdsChange(matched);
      }
      return;
    }

    if (
      mode.type === 'moveSelected' ||
      mode.type === 'resizeSelected' ||
      mode.type === 'rotateSelected' ||
      mode.type === 'dragVertex'
    ) {
      if (mode.type === 'dragVertex') {
        osnapCandidateRef.current = null;
        magneticGuideRef.current = null;
        drawOverlay();
      }
      if (liveElements && liveElements.pageId === mode.pageId) {
        onCommitPageElements(mode.pageId, liveElements.items);
      }
      setLiveElements(null);
    }
  };

  // Double click to edit Text or Sticky note
  const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const pt = screenToWorld(e.clientX, e.clientY);
    const target = findPageTargetAtWorld(pt);
    const localPt = { x: pt.x - target.offsetX, y: pt.y - target.offsetY };
    const hit = [...target.page.elements]
      .reverse()
      .find((el) => (el.type === 'text' || el.type === 'sticky') && hitTestElement(el, localPt, 6));
    if (hit && (hit.type === 'text' || hit.type === 'sticky')) {
      if (target.page.id !== page.id) onSelectPage(target.page.id);
      setEditingText({ pageId: target.page.id, elementId: hit.id });
      setEditingDraft(hit.text);
      onSelectedIdsChange([hit.id]);
    }
  };

  const captureCurrentCrop = useCallback(async () => {
    if (!cropRegion) return null;
    const targetPage = pages.find((p) => p.id === cropRegion.pageId) || page;
    return captureBoardPageRegion({
      elements: targetPage.elements,
      template: targetPage.template,
      gridSize: targetPage.gridSize || 32,
      box: cropRegion.box,
    });
  }, [cropRegion, pages, page]);

  const handleCropCopy = useCallback(async () => {
    if (!cropRegion || cropBusy) return;
    setCropBusy(true);
    try {
      const captured = await captureCurrentCrop();
      if (!captured) return;
      const sys = await copyDataUrlToSystemClipboard(captured.pngDataUrl);
      setRegionClipboard({ ...captured, blobSize: sys.blobSize });
      onNotify?.('Đã sao chép vùng ảnh (nhấn Ctrl+V để dán)');
    } finally {
      setCropBusy(false);
    }
  }, [cropRegion, cropBusy, captureCurrentCrop, onNotify]);

  const handleCropCut = useCallback(async () => {
    if (!cropRegion || cropBusy) return;
    setCropBusy(true);
    try {
      const targetPage = pages.find((p) => p.id === cropRegion.pageId) || page;
      const captured = await captureCurrentCrop();
      if (!captured) return;
      const sys = await copyDataUrlToSystemClipboard(captured.pngDataUrl);
      setRegionClipboard({ ...captured, blobSize: sys.blobSize });

      const nextElements = await cutRegionFromElements(targetPage.elements, cropRegion.box, {
        backgroundFillColor: getTemplateColors(targetPage.template).bg,
      });
      onCommitPageElements(targetPage.id, nextElements);
      setCropRegion(null);
      onNotify?.('Đã cắt vùng ảnh (nhấn Ctrl+V để dán)');
    } finally {
      setCropBusy(false);
    }
  }, [cropRegion, cropBusy, pages, page, captureCurrentCrop, onCommitPageElements, onNotify]);

  const handleCropExtractImage = useCallback(async () => {
    if (!cropRegion || cropBusy) return;
    setCropBusy(true);
    try {
      const targetPage = pages.find((p) => p.id === cropRegion.pageId) || page;
      const captured = await captureCurrentCrop();
      if (!captured) return;
      const newImg: ImageItem = {
        id: uid('img'),
        type: 'image',
        x: cropRegion.box.x + 24,
        y: cropRegion.box.y + 24,
        width: cropRegion.box.width,
        height: cropRegion.box.height,
        rotation: 0,
        src: captured.dataUrl,
        opacity: 1,
      };
      onCommitPageElements(targetPage.id, [...targetPage.elements, newImg]);
      setCropRegion(null);
      onSelectPage(targetPage.id);
      onSelectTool('select');
      onSelectModeChange?.('box');
      onSelectedIdsChange([newImg.id]);
      onNotify?.('Đã tách vùng thành ảnh di chuyển được');
    } finally {
      setCropBusy(false);
    }
  }, [
    cropRegion,
    cropBusy,
    pages,
    page,
    captureCurrentCrop,
    onCommitPageElements,
    onSelectPage,
    onSelectTool,
    onSelectModeChange,
    onSelectedIdsChange,
    onNotify,
  ]);

  const handleCropDownload = useCallback(async () => {
    if (!cropRegion || cropBusy) return;
    setCropBusy(true);
    try {
      const captured = await captureCurrentCrop();
      if (!captured) return;
      downloadRegionDataUrl(captured.pngDataUrl, `vung-cat-${Date.now()}.png`);
      onNotify?.('Đã tải ảnh vùng đã chọn');
    } finally {
      setCropBusy(false);
    }
  }, [cropRegion, cropBusy, captureCurrentCrop, onNotify]);

  const pasteAppClipboardToPage = useCallback(() => {
    const centerW = (canvasSize.width / 2 - viewport.offsetX) / viewport.zoom - activeOffsetX;
    const centerH = (canvasSize.height / 2 - viewport.offsetY) / viewport.zoom - activeOffsetY;

    const vecClip = getVectorClipboard();
    if (vecClip && vecClip.length > 0) {
      const clones = cloneVectorElementsForPaste(vecClip, 28, 28);
      onCommitPageElements(page.id, [...page.elements, ...clones]);
      onSelectedIdsChange(clones.map((c) => c.id));
      onSelectTool('select');
      if (selectMode === 'crop') onSelectModeChange?.('box');
      setCropRegion(null);
      onNotify?.(`Đã dán ${clones.length} đối tượng`);
      return true;
    }

    const regClip = getRegionClipboard();
    if (regClip) {
      const newImg: ImageItem = {
        id: uid('img'),
        type: 'image',
        x: centerW - regClip.width / 2,
        y: centerH - regClip.height / 2,
        width: regClip.width,
        height: regClip.height,
        rotation: 0,
        src: regClip.dataUrl,
        opacity: 1,
      };
      onCommitPageElements(page.id, [...page.elements, newImg]);
      onSelectedIdsChange([newImg.id]);
      onSelectTool('select');
      if (selectMode === 'crop') onSelectModeChange?.('box');
      setCropRegion(null);
      onNotify?.('Đã dán ảnh vào trang hiện tại');
      return true;
    }

    return false;
  }, [
    canvasSize,
    viewport,
    activeOffsetX,
    activeOffsetY,
    page.id,
    page.elements,
    selectMode,
    onCommitPageElements,
    onSelectedIdsChange,
    onSelectTool,
    onSelectModeChange,
    onNotify,
  ]);

  // Keyboard shortcuts for Crop & Selection Copy/Cut (Ctrl+C, Ctrl+X, Esc)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (editingText) return;
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;

      if (e.key === 'Escape' && cropRegion) {
        e.preventDefault();
        setCropRegion(null);
        return;
      }

      const mod = e.ctrlKey || e.metaKey;
      if (!mod) return;
      const k = e.key.toLowerCase();

      if (k === 'c') {
        if (cropRegion) {
          e.preventDefault();
          void handleCropCopy();
        } else if (activeTool === 'select' && selectedIds.length > 0) {
          e.preventDefault();
          const sel = page.elements.filter((el) => selectedIds.includes(el.id));
          if (sel.length === 1 && sel[0].type === 'image') {
            const imgEl = sel[0];
            void copyDataUrlToSystemClipboard(imgEl.src).then((sys) => {
              setRegionClipboard({
                dataUrl: imgEl.src,
                pngDataUrl: imgEl.src,
                width: Math.round(Math.abs(imgEl.width)),
                height: Math.round(Math.abs(imgEl.height)),
                blobSize: sys.blobSize,
                createdAt: Date.now(),
              });
            });
          } else {
            setVectorClipboard(sel);
          }
          onNotify?.(`Đã sao chép ${sel.length} mục`);
        }
      } else if (k === 'x') {
        if (cropRegion) {
          e.preventDefault();
          void handleCropCut();
        } else if (activeTool === 'select' && selectedIds.length > 0) {
          e.preventDefault();
          const sel = page.elements.filter((el) => selectedIds.includes(el.id));
          setVectorClipboard(sel);
          onCommitPageElements(
            page.id,
            page.elements.filter((el) => !selectedIds.includes(el.id))
          );
          onSelectedIdsChange([]);
          onNotify?.(`Đã cắt ${sel.length} mục`);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    editingText,
    cropRegion,
    activeTool,
    selectedIds,
    page.id,
    page.elements,
    handleCropCopy,
    handleCropCut,
    onCommitPageElements,
    onSelectedIdsChange,
    onNotify,
  ]);

  // Paste image / cropped region / copied vector items from clipboard onto active page
  useEffect(() => {
    const handlePaste = (e: ClipboardEvent) => {
      if (editingText) return;
      const tag = (document.activeElement as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;

      const items = e.clipboardData?.items;
      if (items) {
        for (const item of items) {
          if (item.type.startsWith('image/')) {
            const file = item.getAsFile();
            if (!file) continue;
            const regClip = getRegionClipboard();
            if (regClip && regClip.blobSize && file.size === regClip.blobSize) {
              pasteAppClipboardToPage();
              return;
            }
            const reader = new FileReader();
            reader.onload = () => {
              const src = reader.result as string;
              const img = new Image();
              img.onload = () => {
                const maxW = 480;
                const scale = img.width > maxW ? maxW / img.width : 1;
                const w = img.width * scale;
                const h = img.height * scale;
                const centerW = (canvasSize.width / 2 - viewport.offsetX) / viewport.zoom - activeOffsetX;
                const centerH = (canvasSize.height / 2 - viewport.offsetY) / viewport.zoom - activeOffsetY;
                const newImg: ImageItem = {
                  id: uid('img'),
                  type: 'image',
                  x: centerW - w / 2,
                  y: centerH - h / 2,
                  width: w,
                  height: h,
                  rotation: 0,
                  src,
                  opacity: 1,
                };
                onCommitPageElements(page.id, [...page.elements, newImg]);
                onSelectedIdsChange([newImg.id]);
                onSelectTool('select');
                if (selectMode === 'crop') onSelectModeChange?.('box');
                setCropRegion(null);
              };
              img.src = src;
            };
            reader.readAsDataURL(file);
            return;
          }
        }
      }

      if (pasteAppClipboardToPage()) {
        e.preventDefault();
      }
    };
    window.addEventListener('paste', handlePaste);
    return () => window.removeEventListener('paste', handlePaste);
  }, [
    editingText,
    page.id,
    page.elements,
    canvasSize,
    viewport,
    activeOffsetX,
    activeOffsetY,
    selectMode,
    pasteAppClipboardToPage,
    onCommitPageElements,
    onSelectedIdsChange,
    onSelectTool,
    onSelectModeChange,
  ]);

  // Ruler screen transform & interaction
  const rulerScreenX = ruler.x * viewport.zoom + viewport.offsetX;
  const rulerScreenY = ruler.y * viewport.zoom + viewport.offsetY;
  const rulerScreenLen = ruler.length * viewport.zoom;

  const startRulerMove = (e: React.PointerEvent) => {
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    rulerDragRef.current = {
      mode: 'move',
      startX: e.clientX,
      startY: e.clientY,
      origX: ruler.x,
      origY: ruler.y,
    };
  };

  const startRulerRotate = (e: React.PointerEvent) => {
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    const rect = canvasRef.current?.getBoundingClientRect();
    const sx = e.clientX - (rect?.left ?? 0);
    const sy = e.clientY - (rect?.top ?? 0);
    const startAngle =
      (Math.atan2(sy - rulerScreenY, sx - rulerScreenX) * 180) / Math.PI;
    rulerDragRef.current = {
      mode: 'rotate',
      origAngle: ruler.angleDeg,
      startPointerAngle: startAngle,
    };
  };

  const handleRulerPointerMove = (e: React.PointerEvent) => {
    const drag = rulerDragRef.current;
    if (!drag) return;
    e.stopPropagation();
    if (drag.mode === 'move') {
      const dx = (e.clientX - drag.startX) / viewport.zoom;
      const dy = (e.clientY - drag.startY) / viewport.zoom;
      onRulerChange((prev) => ({
        ...prev,
        x: drag.origX + dx,
        y: drag.origY + dy,
      }));
    } else if (drag.mode === 'rotate') {
      const rect = canvasRef.current?.getBoundingClientRect();
      const sx = e.clientX - (rect?.left ?? 0);
      const sy = e.clientY - (rect?.top ?? 0);
      const curAngle =
        (Math.atan2(sy - rulerScreenY, sx - rulerScreenX) * 180) / Math.PI;
      let nextAngle = drag.origAngle + (curAngle - drag.startPointerAngle);
      nextAngle = ((nextAngle + 180) % 360) - 180;
      if (nextAngle < -180) nextAngle += 360;
      if (!e.shiftKey) {
        const nearest15 = Math.round(nextAngle / 15) * 15;
        if (Math.abs(nextAngle - nearest15) < 2.8) {
          nextAngle = nearest15;
        }
      }
      onRulerChange((prev) => ({ ...prev, angleDeg: nextAngle }));
    }
  };

  const endRulerDrag = (e: React.PointerEvent) => {
    e.stopPropagation();
    rulerDragRef.current = null;
  };

  // Selection action & style update handlers (on active page)
  const updateSelectedElements = (updater: (el: BoardElement) => BoardElement) => {
    if (selectedIds.length === 0) return;
    const next = page.elements.map((el) =>
      selectedIds.includes(el.id) ? updater(el) : el
    );
    onCommitPageElements(page.id, next);
  };

  const applySelectionColor = (hex: string) => {
    updateSelectedElements((el) => {
      if (el.type === 'stroke') return { ...el, color: hex };
      if (el.type === 'shape') return { ...el, strokeColor: hex };
      if (el.type === 'text') return { ...el, color: hex };
      if (el.type === 'sticky') return { ...el, textColor: hex };
      return el;
    });
  };

  const applySelectionFillColor = (hex: string) => {
    updateSelectedElements((el) => {
      if (el.type === 'shape') {
        return {
          ...el,
          fillColor: hex,
          fillOpacity: hex === 'transparent' ? 0 : Math.max(0.25, el.fillOpacity || 0.25),
        };
      }
      if (el.type === 'text') return { ...el, bgColor: hex };
      if (el.type === 'sticky' && hex !== 'transparent') return { ...el, noteColor: hex };
      return el;
    });
  };

  const applySelectionLineStyle = (style: StrokeStyle) => {
    updateSelectedElements((el) => {
      if (el.type === 'stroke') return { ...el, lineStyle: style };
      if (el.type === 'shape') {
        return { ...el, lineStyle: style, dashed: style !== 'solid' };
      }
      return el;
    });
  };

  const applySelectionSize = (nextVal: number) => {
    updateSelectedElements((el) => {
      if (el.type === 'stroke') {
        return { ...el, width: Math.max(1, Math.min(60, nextVal)) };
      }
      if (el.type === 'shape') {
        return { ...el, strokeWidth: Math.max(1, Math.min(24, nextVal)) };
      }
      if (el.type === 'text' || el.type === 'sticky') {
        return { ...el, fontSize: Math.max(10, Math.min(72, nextVal)) };
      }
      return el;
    });
  };

  const applySelectionHighlightMode = (mode: HighlightMode) => {
    updateSelectedElements((el) => {
      if (el.type === 'stroke' && el.tool === 'highlighter') {
        return { ...el, highlightMode: mode };
      }
      return el;
    });
  };

  const applySelectionHighlightOpacity = (opacity: number) => {
    updateSelectedElements((el) => {
      if (el.type === 'stroke' && el.tool === 'highlighter') {
        return { ...el, opacity: Math.max(0.15, Math.min(0.95, opacity)) };
      }
      return el;
    });
  };

  const selectionSummary = useMemo(() => {
    let hasColor = false;
    let hasFill = false;
    let hasLineStyle = false;
    let hasSize = false;
    let hasHighlighter = false;
    let strokeColor = '#2563EB';
    let fillColor = 'transparent';
    let lineStyle: StrokeStyle = 'solid';
    let size = 3;
    let highlightMode: HighlightMode = 'pdf';
    let highlightOpacity = 0.45;

    for (const el of selectedElements) {
      if (el.type === 'stroke') {
        if (!hasColor) strokeColor = el.color;
        if (!hasLineStyle) lineStyle = el.lineStyle || 'solid';
        if (!hasSize) size = el.width;
        hasColor = true;
        hasLineStyle = true;
        hasSize = true;
        if (el.tool === 'highlighter') {
          if (!hasHighlighter) {
            highlightMode = el.highlightMode || 'pdf';
            highlightOpacity = el.opacity;
          }
          hasHighlighter = true;
        }
      } else if (el.type === 'shape') {
        if (!hasColor) strokeColor = el.strokeColor;
        if (!hasFill) fillColor = el.fillColor;
        if (!hasLineStyle) lineStyle = el.lineStyle || (el.dashed ? 'dashed' : 'solid');
        if (!hasSize) size = el.strokeWidth;
        hasColor = true;
        hasFill = true;
        hasLineStyle = true;
        hasSize = true;
      } else if (el.type === 'text') {
        if (!hasColor) strokeColor = el.color;
        if (!hasFill) fillColor = el.bgColor;
        if (!hasSize) size = el.fontSize;
        hasColor = true;
        hasFill = true;
        hasSize = true;
      } else if (el.type === 'sticky') {
        if (!hasColor) strokeColor = el.textColor;
        if (!hasFill) fillColor = el.noteColor;
        if (!hasSize) size = el.fontSize;
        hasColor = true;
        hasFill = true;
        hasSize = true;
      }
    }

    return {
      hasColor,
      hasFill,
      hasLineStyle,
      hasSize,
      hasHighlighter,
      strokeColor,
      fillColor,
      lineStyle,
      size,
      highlightMode,
      highlightOpacity,
    };
  }, [selectedElements]);

  const duplicateSelected = () => {
    const clones = selectedElements.map((el) => ({
      ...translateElement(el, 28, 28),
      id: uid(el.type),
    }));
    onCommitPageElements(page.id, [...page.elements, ...clones]);
    onSelectedIdsChange(clones.map((c) => c.id));
  };

  const deleteSelected = () => {
    onCommitPageElements(
      page.id,
      page.elements.filter((el) => !selectedIds.includes(el.id))
    );
    onSelectedIdsChange([]);
  };

  const reorderSelected = (dir: 'front' | 'back') => {
    const selected = page.elements.filter((el) => selectedIds.includes(el.id));
    const others = page.elements.filter((el) => !selectedIds.includes(el.id));
    const next = dir === 'front' ? [...others, ...selected] : [...selected, ...others];
    onCommitPageElements(page.id, next);
  };

  // Inline text element being edited
  const editingPage = editingText ? pages.find((p) => p.id === editingText.pageId) || page : null;
  const editingEl =
    editingText && editingPage
      ? editingPage.elements.find((e) => e.id === editingText.elementId) || null
      : null;
  const editingLayout =
    isPagedMode && editingPage
      ? pageLayouts.find((l) => l.page.id === editingPage.id) || null
      : null;
  const editingOffX = editingLayout ? editingLayout.x : 0;
  const editingOffY = editingLayout ? editingLayout.topY : 0;

  // Vertical scrollbar calculations for Paged Mode
  const scrollBounds = isPagedMode ? getScrollBounds(viewport.zoom) : null;
  const scrollRange = scrollBounds ? Math.max(1, scrollBounds.maxOffsetY - scrollBounds.minOffsetY) : 1;
  const scrollProgress = scrollBounds
    ? Math.min(1, Math.max(0, (scrollBounds.maxOffsetY - viewport.offsetY) / scrollRange))
    : 0;
  const thumbRatio =
    isPagedMode && totalStackHeight > 0
      ? Math.min(0.85, Math.max(0.08, canvasSize.height / (totalStackHeight * viewport.zoom + 120)))
      : 0.2;
  const trackH = Math.max(100, canvasSize.height - 24);
  const thumbH = Math.max(36, trackH * thumbRatio);
  const thumbTop = scrollProgress * (trackH - thumbH);

  let cursorClass = 'cursor-crosshair';
  let customCursorStyle: React.CSSProperties | undefined;
  if (spacePressed || activeTool === 'pan') {
    cursorClass = 'cursor-grab active:cursor-grabbing';
  } else if (activeTool === 'select') {
    cursorClass = selectMode === 'crop' ? 'cursor-crosshair' : 'cursor-default';
  } else if (activeTool === 'text') {
    cursorClass = 'cursor-text';
  } else if (activeTool === 'eraser') {
    cursorClass = 'cursor-none';
  } else if (
    activeTool === 'pen' ||
    activeTool === 'pencil' ||
    activeTool === 'highlighter'
  ) {
    cursorClass = '';
    customCursorStyle = { cursor: PEN_SVG_CURSOR };
  }

  return (
    <div
      ref={containerRef}
      onWheel={handleWheel}
      className="relative flex-1 w-full h-full overflow-hidden touch-none-canvas"
    >
      <canvas
        ref={canvasRef}
        onPointerDown={(e) => {
          if (osnapMenu && e.button === 0) {
            setOsnapMenu(null);
          }
          handlePointerDown(e);
        }}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onPointerLeave={() => {
          cursorWorldRef.current = null;
          osnapCandidateRef.current = null;
          drawOverlay();
        }}
        onDoubleClick={handleDoubleClick}
        onContextMenu={(e) => {
          if (e.shiftKey) {
            e.preventDefault();
            e.stopPropagation();
            const menuW = 264;
            const menuH = 400;
            setOsnapMenu({
              x: Math.min(window.innerWidth - menuW - 8, Math.max(8, e.clientX)),
              y: Math.min(window.innerHeight - menuH - 8, Math.max(8, e.clientY)),
            });
          }
        }}
        style={customCursorStyle}
        className={`block w-full h-full touch-none-canvas ${cursorClass}`}
      />

      <canvas
        ref={overlayCanvasRef}
        className="pointer-events-none absolute inset-0 block w-full h-full"
      />

      {/* Right-Edge Interactive Scrollbar for Multi-Page A4 / Slide Mode */}
      {isPagedMode && pages.length >= 1 && (
        <div
          className="absolute right-1.5 top-3 bottom-3 w-2.5 z-20 rounded-full bg-black/5 dark:bg-white/5 hover:bg-black/10 dark:hover:bg-white/10 transition-colors cursor-pointer"
          onPointerDown={(e) => {
            e.stopPropagation();
            (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
            scrollbarDragRef.current = {
              startY: e.clientY,
              origOffsetY: viewport.offsetY,
            };
          }}
          onPointerMove={(e) => {
            const drag = scrollbarDragRef.current;
            if (!drag || !scrollBounds) return;
            e.stopPropagation();
            const dy = e.clientY - drag.startY;
            const scrollableTrack = Math.max(1, trackH - thumbH);
            const deltaOffset = -(dy / scrollableTrack) * scrollRange;
            const nextY = Math.min(
              scrollBounds.maxOffsetY,
              Math.max(scrollBounds.minOffsetY, drag.origOffsetY + deltaOffset)
            );
            onViewportChange((prev) => ({ ...prev, offsetY: nextY }));
            syncActivePageFromOffsetY(nextY, viewport.zoom);
          }}
          onPointerUp={(e) => {
            e.stopPropagation();
            scrollbarDragRef.current = null;
          }}
          onPointerCancel={() => {
            scrollbarDragRef.current = null;
          }}
        >
          <div
            style={{ height: thumbH, transform: `translateY(${thumbTop}px)` }}
            className="w-full rounded-full bg-slate-400/75 dark:bg-slate-500/75 hover:bg-slate-500 dark:hover:bg-slate-400 transition-colors"
          />
        </div>
      )}

      {/* Quick Paste Floating Action when Region / Elements are in Clipboard */}
      {activeTool === 'select' &&
        hasAppClipboard &&
        !cropRegion &&
        selectedElements.length === 0 &&
        !editingText && (
          <div
            onPointerDown={(e) => e.stopPropagation()}
            className={`absolute ${
              isCompact ? 'top-11' : 'top-3'
            } left-1/2 -translate-x-1/2 z-30 flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-white/95 dark:bg-[#1B1F27]/95 backdrop-blur-md border border-emerald-300 dark:border-emerald-700 shadow-lg select-none`}
          >
            <button
              type="button"
              onClick={pasteAppClipboardToPage}
              className="h-7 px-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
            >
              <ClipboardPaste className="w-3.5 h-3.5" />
              <span>Dán vùng đã cắt (Ctrl+V)</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setRegionClipboard(null);
                setVectorClipboard(null);
              }}
              title="Xóa bộ nhớ tạm"
              className="w-7 h-7 rounded-lg flex items-center justify-center text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

      {/* Region Crop Floating Action Bar */}
      {activeTool === 'select' &&
        selectMode === 'crop' &&
        cropRegion &&
        !editingText && (() => {
          const sx = (cropRegion.box.x + cropRegion.offsetX) * viewport.zoom + viewport.offsetX;
          const sy = (cropRegion.box.y + cropRegion.offsetY) * viewport.zoom + viewport.offsetY;
          const sw = cropRegion.box.width * viewport.zoom;
          const sh = cropRegion.box.height * viewport.zoom;
          const barLeft = Math.max(
            12,
            Math.min(canvasSize.width - 330, sx + sw / 2 - 160)
          );
          const preferBelow = sy + sh + 56 <= canvasSize.height;
          const barTop = preferBelow
            ? sy + sh + 10
            : Math.max(12, sy - 50);
          return (
            <div
              onPointerDown={(e) => e.stopPropagation()}
              style={{ left: barLeft, top: barTop }}
              className="absolute z-40 flex flex-wrap items-center gap-1 p-1.5 rounded-xl bg-slate-900/95 backdrop-blur-md border border-emerald-500/50 text-white shadow-2xl select-none"
            >
              <button
                type="button"
                disabled={cropBusy}
                onClick={() => void handleCropCopy()}
                title="Sao chép vùng ảnh (Ctrl+C)"
                className="h-7 px-2.5 rounded-lg bg-white/10 hover:bg-blue-600 text-[11px] font-semibold flex items-center gap-1 cursor-pointer disabled:opacity-50 transition-colors"
              >
                <Copy className="w-3.5 h-3.5" />
                <span>Sao chép</span>
              </button>
              <button
                type="button"
                disabled={cropBusy}
                onClick={() => void handleCropCut()}
                title="Cắt vùng ảnh khỏi trang (Ctrl+X)"
                className="h-7 px-2.5 rounded-lg bg-white/10 hover:bg-amber-600 text-[11px] font-semibold flex items-center gap-1 cursor-pointer disabled:opacity-50 transition-colors"
              >
                <Scissors className="w-3.5 h-3.5" />
                <span>Cắt</span>
              </button>
              <button
                type="button"
                disabled={cropBusy}
                onClick={() => void handleCropExtractImage()}
                title="Tách ngay thành ảnh có thể kéo & chỉnh kích thước"
                className="h-7 px-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-[11px] font-semibold flex items-center gap-1 cursor-pointer disabled:opacity-50 transition-colors"
              >
                <ClipboardPaste className="w-3.5 h-3.5" />
                <span>Tách ảnh</span>
              </button>
              <button
                type="button"
                disabled={cropBusy}
                onClick={() => void handleCropDownload()}
                title="Tải xuống vùng ảnh PNG"
                className="w-7 h-7 rounded-lg bg-white/10 hover:bg-white/20 flex items-center justify-center cursor-pointer disabled:opacity-50"
              >
                <Download className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setCropRegion(null)}
                title="Hủy chọn vùng (Esc)"
                className="w-7 h-7 rounded-lg hover:bg-rose-500/30 text-slate-300 hover:text-white flex items-center justify-center cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          );
        })()}

      {/* Sub-Part (Edges & Vertices) Multi-Selection Style Toolbar */}
      {activeTool === 'select' &&
        !editingText &&
        subpartSel &&
        (subpartSel.vertices.length > 0 || subpartSel.edges.length > 0) && (() => {
          const spShape = displayedActiveElements.find(
            (el): el is ShapeItem => el.id === subpartSel.shapeId && el.type === 'shape'
          );
          if (!spShape || !spShape.vertices) return null;

          const firstEdge =
            subpartSel.edges.length > 0 && spShape.edges
              ? spShape.edges[subpartSel.edges[0]]
              : undefined;
          const firstVert =
            subpartSel.vertices.length > 0
              ? spShape.vertices[subpartSel.vertices[0]]
              : undefined;
          const currentSpColor =
            firstEdge?.color ?? firstVert?.color ?? spShape.strokeColor;
          const currentSpLineStyle: StrokeStyle =
            firstEdge?.lineStyle ?? (firstEdge?.hidden ? 'dashed' : spShape.lineStyle || 'solid');
          const currentSpWidth = firstEdge?.width ?? spShape.strokeWidth;
          const currentSpVertSize = firstVert?.size ?? Math.max(4, spShape.strokeWidth * 1.25);

          const updateSubpartShape = (updater: (s: ShapeItem) => ShapeItem) => {
            onCommitPageElements(
              page.id,
              page.elements.map((el) =>
                el.id === spShape.id && el.type === 'shape' ? updater(el) : el
              )
            );
          };

          const applySubpartColor = (hex: string) => {
            updateSubpartShape((s) => ({
              ...s,
              edges: s.edges?.map((ed, idx) =>
                subpartSel.edges.includes(idx) ? { ...ed, color: hex } : ed
              ),
              vertices: s.vertices?.map((v, idx) =>
                subpartSel.vertices.includes(idx) ? { ...v, color: hex } : v
              ),
            }));
          };

          const applySubpartLineStyle = (st: StrokeStyle) => {
            updateSubpartShape((s) => ({
              ...s,
              edges: s.edges?.map((ed, idx) =>
                subpartSel.edges.includes(idx)
                  ? { ...ed, lineStyle: st, hidden: st === 'dashed' }
                  : ed
              ),
            }));
          };

          const applySubpartSizeDelta = (delta: number) => {
            updateSubpartShape((s) => ({
              ...s,
              edges: s.edges?.map((ed, idx) =>
                subpartSel.edges.includes(idx)
                  ? {
                      ...ed,
                      width: Math.max(1, Math.min(20, Number(((ed.width ?? s.strokeWidth) + delta).toFixed(1)))),
                    }
                  : ed
              ),
              vertices: s.vertices?.map((v, idx) =>
                subpartSel.vertices.includes(idx)
                  ? {
                      ...v,
                      size: Math.max(2, Math.min(18, Number(((v.size ?? Math.max(4, s.strokeWidth * 1.25)) + delta).toFixed(1)))),
                    }
                  : v
              ),
            }));
          };

          const resetSubpartStyle = () => {
            updateSubpartShape((s) => ({
              ...s,
              edges: s.edges?.map((ed, idx) =>
                subpartSel.edges.includes(idx)
                  ? { a: ed.a, b: ed.b, hidden: ed.hidden }
                  : ed
              ),
              vertices: s.vertices?.map((v, idx) =>
                subpartSel.vertices.includes(idx)
                  ? { x: v.x, y: v.y, ...(v.label ? { label: v.label } : {}) }
                  : v
              ),
            }));
          };

          const deleteSelectedEdges = () => {
            updateSubpartShape((s) => ({
              ...s,
              edges: (s.edges || []).filter((_, idx) => !subpartSel.edges.includes(idx)),
            }));
            setSubpartSel((prev) =>
              prev && prev.vertices.length > 0 ? { ...prev, edges: [] } : null
            );
          };

          const partsLabel = [
            subpartSel.edges.length > 0 ? `${subpartSel.edges.length} cạnh` : '',
            subpartSel.vertices.length > 0 ? `${subpartSel.vertices.length} đỉnh` : '',
          ]
            .filter(Boolean)
            .join(' · ');

          return (
            <div
              onPointerDown={(e) => e.stopPropagation()}
              className={`absolute ${
                isCompact ? 'top-11' : 'top-3'
              } left-1/2 -translate-x-1/2 z-30 max-w-[calc(100%-16px)] flex flex-wrap items-center justify-center gap-1 px-2.5 py-1.5 rounded-xl bg-amber-50/95 dark:bg-[#1F1B14]/95 backdrop-blur-md border border-amber-400/70 dark:border-amber-500/60 shadow-lg select-none`}
            >
              <span className="px-1.5 py-0.5 rounded-md bg-amber-500/20 text-amber-800 dark:text-amber-300 text-[11px] font-semibold">
                {partsLabel}
              </span>

              <div className="relative">
                <button
                  type="button"
                  onClick={() => setSelMenu((m) => (m === 'subpartColor' ? null : 'subpartColor'))}
                  title="Đổi màu các cạnh/đỉnh đang chọn"
                  className={`h-7 px-2 rounded-lg flex items-center gap-1.5 text-[11px] font-medium cursor-pointer border transition-colors ${
                    selMenu === 'subpartColor'
                      ? 'border-amber-500 bg-amber-500/15 text-amber-800 dark:text-amber-200'
                      : 'border-amber-300/70 dark:border-amber-700/60 text-slate-700 dark:text-slate-200 hover:bg-white/70 dark:hover:bg-slate-800'
                  }`}
                >
                  <span
                    className="w-3.5 h-3.5 rounded-full border border-black/20 shrink-0"
                    style={{ backgroundColor: currentSpColor }}
                  />
                  <span>Màu</span>
                </button>
                {selMenu === 'subpartColor' && (
                  <div className="absolute left-0 top-9 z-40 w-[264px] p-3 rounded-2xl bg-white dark:bg-[#1B1F27] border border-slate-200 dark:border-slate-700 shadow-2xl">
                    <ColorPalettePicker
                      label={`Màu (${partsLabel})`}
                      color={currentSpColor}
                      onChange={applySubpartColor}
                      customColors={customColors}
                      onAddCustomColor={onAddCustomColor}
                      onRemoveCustomColor={onRemoveCustomColor}
                    />
                  </div>
                )}
              </div>

              {subpartSel.edges.length > 0 && (
                <div className="flex items-center gap-0.5 p-0.5 rounded-lg bg-white/70 dark:bg-slate-800">
                  {(['solid', 'dashed', 'dotted'] as StrokeStyle[]).map((st) => (
                    <button
                      key={st}
                      type="button"
                      onClick={() => applySubpartLineStyle(st)}
                      className={`h-6 px-1.5 rounded-md text-[11px] font-medium cursor-pointer transition-colors ${
                        currentSpLineStyle === st
                          ? 'bg-amber-500 text-white shadow-xs'
                          : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700'
                      }`}
                    >
                      {st === 'solid' ? 'Liền' : st === 'dashed' ? 'Đứt' : 'Chấm'}
                    </button>
                  ))}
                </div>
              )}

              <div className="flex items-center gap-0.5 border border-amber-300/70 dark:border-amber-700/60 rounded-lg px-1 h-7">
                <button
                  type="button"
                  onClick={() => applySubpartSizeDelta(-1)}
                  title="Giảm cỡ"
                  className="w-5 h-5 rounded flex items-center justify-center text-slate-700 dark:text-slate-200 hover:bg-white/70 dark:hover:bg-slate-700 cursor-pointer"
                >
                  <Minus className="w-3 h-3" />
                </button>
                <span className="px-1 text-[11px] font-mono-tabular font-semibold text-slate-700 dark:text-slate-200">
                  {Math.round(subpartSel.edges.length > 0 ? currentSpWidth : currentSpVertSize)}px
                </span>
                <button
                  type="button"
                  onClick={() => applySubpartSizeDelta(1)}
                  title="Tăng cỡ"
                  className="w-5 h-5 rounded flex items-center justify-center text-slate-700 dark:text-slate-200 hover:bg-white/70 dark:hover:bg-slate-700 cursor-pointer"
                >
                  <Plus className="w-3 h-3" />
                </button>
              </div>

              {subpartSel.vertices.length === 1 && subpartSel.edges.length === 0 && (
                <div className="flex items-center gap-1 pl-1 border-l border-amber-300/70 dark:border-amber-700/60">
                  <input
                    type="text"
                    maxLength={4}
                    value={firstVert?.label || ''}
                    placeholder="Tên"
                    onChange={(e) => {
                      const val = e.target.value;
                      updateSubpartShape((s) => ({
                        ...s,
                        spatialMeta: s.spatialMeta
                          ? { ...s.spatialMeta, showLabels: true }
                          : { kind: 'tetrahedron', showLabels: true },
                        vertices: s.vertices?.map((v, idx) =>
                          idx === subpartSel.vertices[0] ? { ...v, label: val } : v
                        ),
                      }));
                    }}
                    title="Đổi tên đỉnh"
                    className="w-11 h-6 px-1.5 rounded-md border border-amber-300 dark:border-amber-700 bg-white dark:bg-slate-900 text-[11px] font-semibold text-center text-slate-800 dark:text-slate-100 outline-none focus:ring-1 focus:ring-amber-500"
                  />
                </div>
              )}

              {subpartSel.edges.length > 0 && (
                <button
                  type="button"
                  onClick={deleteSelectedEdges}
                  title="Xóa các cạnh đang chọn (Delete)"
                  className="h-7 px-2 rounded-lg text-[11px] font-medium text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/50 flex items-center gap-1 cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">Xóa cạnh</span>
                </button>
              )}

              <button
                type="button"
                onClick={resetSubpartStyle}
                title="Đặt lại về kiểu mặc định của hình"
                className="h-7 px-1.5 rounded-lg text-[11px] font-medium text-slate-600 dark:text-slate-300 hover:bg-white/70 dark:hover:bg-slate-800 cursor-pointer"
              >
                Mặc định
              </button>

              <button
                type="button"
                onClick={() => {
                  setSubpartSel(null);
                  setSelMenu(null);
                }}
                title="Thoát chọn cạnh/đỉnh (Esc)"
                className="w-7 h-7 rounded-lg flex items-center justify-center text-slate-500 hover:bg-white/70 dark:hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          );
        })()}

      {/* Selection Style & Actions Floating Toolbar (viewport-safe top center) */}
      {activeTool === 'select' &&
        selectedElements.length > 0 &&
        !editingText &&
        !(subpartSel && (subpartSel.vertices.length > 0 || subpartSel.edges.length > 0)) && (
        <div
          onPointerDown={(e) => e.stopPropagation()}
          className={`absolute ${
            isCompact ? 'top-11' : 'top-3'
          } left-1/2 -translate-x-1/2 z-30 max-w-[calc(100%-16px)] flex flex-wrap items-center justify-center gap-1 px-2 py-1.5 rounded-xl bg-white/95 dark:bg-[#1B1F27]/95 backdrop-blur-md border border-slate-200 dark:border-slate-700 shadow-lg select-none`}
        >
          <span className="px-1.5 py-0.5 rounded-md bg-blue-50 dark:bg-blue-950/50 text-blue-600 dark:text-blue-400 text-[11px] font-semibold">
            {selectedElements.length} mục
          </span>

          {/* Color picker */}
          {selectionSummary.hasColor && (
            <div className="relative">
              <button
                type="button"
                onClick={() =>
                  setSelMenu((m) => (m === 'strokeColor' ? null : 'strokeColor'))
                }
                title="Đổi màu nét / chữ"
                className={`h-7 px-2 rounded-lg flex items-center gap-1.5 text-[11px] font-medium cursor-pointer border transition-colors ${
                  selMenu === 'strokeColor'
                    ? 'border-blue-600 bg-blue-50 dark:bg-blue-950/50 text-blue-600'
                    : 'border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                <span
                  className="w-3.5 h-3.5 rounded-full border border-slate-300 dark:border-slate-600 shrink-0"
                  style={{ backgroundColor: selectionSummary.strokeColor }}
                />
                <span>Màu</span>
              </button>
              {selMenu === 'strokeColor' && (
                <div className="absolute left-0 top-9 z-40 w-[264px] p-3 rounded-2xl bg-white dark:bg-[#1B1F27] border border-slate-200 dark:border-slate-700 shadow-2xl">
                  <ColorPalettePicker
                    label="Màu nét / Chữ"
                    color={selectionSummary.strokeColor}
                    onChange={applySelectionColor}
                    customColors={customColors}
                    onAddCustomColor={onAddCustomColor}
                    onRemoveCustomColor={onRemoveCustomColor}
                  />
                </div>
              )}
            </div>
          )}

          {/* Fill / background color */}
          {selectionSummary.hasFill && (
            <div className="relative">
              <button
                type="button"
                onClick={() =>
                  setSelMenu((m) => (m === 'fillColor' ? null : 'fillColor'))
                }
                title="Đổi màu tô nền"
                className={`h-7 px-2 rounded-lg flex items-center gap-1.5 text-[11px] font-medium cursor-pointer border transition-colors ${
                  selMenu === 'fillColor'
                    ? 'border-blue-600 bg-blue-50 dark:bg-blue-950/50 text-blue-600'
                    : 'border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                <span
                  className="w-3.5 h-3.5 rounded-sm border border-slate-300 dark:border-slate-600 shrink-0 flex items-center justify-center text-[9px]"
                  style={{
                    backgroundColor:
                      selectionSummary.fillColor === 'transparent'
                        ? 'transparent'
                        : selectionSummary.fillColor,
                  }}
                >
                  {selectionSummary.fillColor === 'transparent' ? '∅' : ''}
                </span>
                <span>Tô nền</span>
              </button>
              {selMenu === 'fillColor' && (
                <div className="absolute left-0 top-9 z-40 w-[264px] p-3 rounded-2xl bg-white dark:bg-[#1B1F27] border border-slate-200 dark:border-slate-700 shadow-2xl">
                  <ColorPalettePicker
                    label="Màu tô nền"
                    allowTransparent
                    color={selectionSummary.fillColor}
                    onChange={applySelectionFillColor}
                    customColors={customColors}
                    onAddCustomColor={onAddCustomColor}
                    onRemoveCustomColor={onRemoveCustomColor}
                  />
                </div>
              )}
            </div>
          )}

          {/* Line style (solid / dashed / dotted) */}
          {selectionSummary.hasLineStyle && (
            <div className="flex items-center gap-0.5 p-0.5 rounded-lg bg-slate-100 dark:bg-slate-800">
              {(['solid', 'dashed', 'dotted'] as StrokeStyle[]).map((st) => {
                const active = selectionSummary.lineStyle === st;
                const dash =
                  st === 'dashed' ? '5 3.5' : st === 'dotted' ? '0.1 4.5' : undefined;
                const label =
                  st === 'solid' ? 'Nét liền' : st === 'dashed' ? 'Nét đứt' : 'Nét chấm';
                return (
                  <button
                    key={st}
                    type="button"
                    onClick={() => applySelectionLineStyle(st)}
                    title={label}
                    className={`h-6 px-1.5 rounded-md flex items-center gap-1 text-[11px] font-medium cursor-pointer transition-colors ${
                      active
                        ? 'bg-white dark:bg-slate-900 text-blue-600 shadow-xs'
                        : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                    }`}
                  >
                    <svg viewBox="0 0 24 8" className="w-4.5 h-2" aria-hidden="true">
                      <line
                        x1="2"
                        y1="4"
                        x2="22"
                        y2="4"
                        stroke="currentColor"
                        strokeWidth="2.4"
                        strokeLinecap="round"
                        strokeDasharray={dash}
                      />
                    </svg>
                    {!isCompact && (
                      <span>
                        {st === 'solid' ? 'Liền' : st === 'dashed' ? 'Đứt' : 'Chấm'}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}

          {/* Thickness / font size */}
          {selectionSummary.hasSize && (
            <div className="relative flex items-center gap-0.5 border border-slate-200 dark:border-slate-700 rounded-lg px-1 h-7">
              <button
                type="button"
                onClick={() => applySelectionSize(selectionSummary.size - 1)}
                title="Giảm cỡ"
                className="w-5 h-5 rounded flex items-center justify-center text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <Minus className="w-3 h-3" />
              </button>
              <button
                type="button"
                onClick={() => setSelMenu((m) => (m === 'size' ? null : 'size'))}
                title="Chỉnh cỡ nét / chữ"
                className="px-1 text-[11px] font-mono-tabular font-semibold text-slate-700 dark:text-slate-200 cursor-pointer"
              >
                {Math.round(selectionSummary.size)}px
              </button>
              <button
                type="button"
                onClick={() => applySelectionSize(selectionSummary.size + 1)}
                title="Tăng cỡ"
                className="w-5 h-5 rounded flex items-center justify-center text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <Plus className="w-3 h-3" />
              </button>
              {selMenu === 'size' && (
                <div className="absolute left-1/2 -translate-x-1/2 top-9 z-40 w-52 p-3 rounded-2xl bg-white dark:bg-[#1B1F27] border border-slate-200 dark:border-slate-700 shadow-2xl space-y-2">
                  <div className="flex justify-between text-[11px] font-semibold text-slate-500">
                    <span>Cỡ nét / Chữ</span>
                    <span className="font-mono-tabular">{Math.round(selectionSummary.size)} px</span>
                  </div>
                  <input
                    type="range"
                    min={1}
                    max={48}
                    value={Math.round(selectionSummary.size)}
                    onChange={(e) => applySelectionSize(Number(e.target.value))}
                    className="w-full accent-blue-600 cursor-pointer"
                  />
                  <div className="grid grid-cols-5 gap-1">
                    {[2, 4, 8, 14, 24].map((sz) => (
                      <button
                        key={sz}
                        type="button"
                        onClick={() => applySelectionSize(sz)}
                        className={`py-1 rounded-lg text-[11px] font-mono-tabular cursor-pointer border ${
                          Math.round(selectionSummary.size) === sz
                            ? 'border-blue-600 bg-blue-50 dark:bg-blue-950/40 text-blue-600 font-semibold'
                            : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                        }`}
                      >
                        {sz}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Highlighter mode & opacity when a highlighter stroke is selected */}
          {selectionSummary.hasHighlighter && (
            <div className="flex items-center gap-1 pl-1 border-l border-slate-200 dark:border-slate-700">
              {(['pdf', 'marker', 'block'] as HighlightMode[]).map((hm) => (
                <button
                  key={hm}
                  type="button"
                  onClick={() => applySelectionHighlightMode(hm)}
                  title={
                    hm === 'pdf'
                      ? 'Tô sáng PDF (hòa trộn rõ chữ)'
                      : hm === 'marker'
                        ? 'Bôi màu'
                        : 'Tô khung chữ nhật'
                  }
                  className={`h-6 px-1.5 rounded-md text-[10px] font-medium cursor-pointer border ${
                    selectionSummary.highlightMode === hm
                      ? 'border-amber-500 bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-300'
                      : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                >
                  {hm === 'pdf' ? 'PDF' : hm === 'marker' ? 'Bôi' : 'Khung'}
                </button>
              ))}
              <select
                value={Math.round(selectionSummary.highlightOpacity * 100)}
                onChange={(e) => applySelectionHighlightOpacity(Number(e.target.value) / 100)}
                title="Độ đậm dạ quang"
                className="h-6 px-1 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-[10px] font-mono-tabular text-slate-700 dark:text-slate-200 outline-none cursor-pointer"
              >
                <option value={25}>25%</option>
                <option value={35}>35%</option>
                <option value={45}>45%</option>
                <option value={65}>65%</option>
                <option value={80}>80%</option>
              </select>
            </div>
          )}

          {/* Spatial 3D vertex labels & cross-section vertex controls */}
          {selectedElements.length === 1 &&
            selectedElements[0].type === 'shape' &&
            isSpatialShapeType(selectedElements[0].shapeType) && (
              <div className="flex items-center gap-1 pl-1 border-l border-slate-200 dark:border-slate-700">
                <button
                  type="button"
                  onClick={() =>
                    updateSelectedElements((el) =>
                      el.type === 'shape' && el.spatialMeta
                        ? {
                            ...el,
                            spatialMeta: {
                              ...el.spatialMeta,
                              showLabels: !el.spatialMeta.showLabels,
                            },
                          }
                        : el
                    )
                  }
                  title="Hiện / Ẩn ký hiệu tên đỉnh (S, A, B, C...)"
                  className={`h-6 px-1.5 rounded-md text-[10px] font-semibold cursor-pointer border ${
                    selectedElements[0].spatialMeta?.showLabels
                      ? 'border-emerald-600 bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300'
                      : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                >
                  Tên đỉnh
                </button>
                {selectedElements[0].shapeType === 'crossSection' && (
                  <>
                    <button
                      type="button"
                      onClick={() =>
                        updateSelectedElements((el) =>
                          el.type === 'shape' ? addVertexToPolygonShape(el) : el
                        )
                      }
                      title="Thêm đỉnh thiết diện"
                      className="h-6 px-1.5 rounded-md text-[10px] font-semibold border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                    >
                      + Đỉnh
                    </button>
                    {(selectedElements[0].vertices?.length || 0) > 3 && (
                      <button
                        type="button"
                        onClick={() =>
                          updateSelectedElements((el) =>
                            el.type === 'shape' ? removeVertexFromPolygonShape(el) : el
                          )
                        }
                        title="Bớt 1 đỉnh thiết diện"
                        className="h-6 px-1.5 rounded-md text-[10px] font-semibold border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                      >
                        - Đỉnh
                      </button>
                    )}
                  </>
                )}
              </div>
            )}

          <div className="w-px h-4 bg-slate-200 dark:bg-slate-700 mx-0.5" />

          <button
            type="button"
            onClick={duplicateSelected}
            title="Nhân bản"
            className="w-7 h-7 rounded-lg flex items-center justify-center text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
          >
            <Copy className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => reorderSelected('front')}
            title="Đưa lên trên"
            className="w-7 h-7 rounded-lg flex items-center justify-center text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
          >
            <ArrowUp className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => reorderSelected('back')}
            title="Đưa xuống dưới"
            className="w-7 h-7 rounded-lg flex items-center justify-center text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
          >
            <ArrowDown className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={deleteSelected}
            title="Xóa (Delete)"
            className="w-7 h-7 rounded-lg flex items-center justify-center text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/50 cursor-pointer"
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Interactive Selection Overlay Handles */}
      {activeTool === 'select' && selectionBBox && !editingText && (
        <div
          className="pointer-events-none absolute border-[1.5px] border-blue-600"
          style={{
            left: (selectionBBox.x + activeOffsetX) * viewport.zoom + viewport.offsetX,
            top: (selectionBBox.y + activeOffsetY) * viewport.zoom + viewport.offsetY,
            width: selectionBBox.width * viewport.zoom,
            height: selectionBBox.height * viewport.zoom,
          }}
        >
          <div
            onPointerDown={(e) => {
              e.stopPropagation();
              const center = {
                x: selectionBBox.x + selectionBBox.width / 2,
                y: selectionBBox.y + selectionBBox.height / 2,
              };
              const pt = screenToWorld(e.clientX, e.clientY);
              const localPt = { x: pt.x - activeOffsetX, y: pt.y - activeOffsetY };
              const startAngle =
                (Math.atan2(localPt.y - center.y, localPt.x - center.x) * 180) / Math.PI;
              interactionRef.current = {
                type: 'rotateSelected',
                pageId: page.id,
                offsetX: activeOffsetX,
                offsetY: activeOffsetY,
                center,
                startAngle,
                lastDelta: 0,
                snapshot: page.elements,
              };
              setLiveElements({ pageId: page.id, items: page.elements });
              canvasRef.current?.setPointerCapture(e.pointerId);
            }}
            title="Xoay đối tượng"
            className="pointer-events-auto absolute -top-7 left-1/2 -translate-x-1/2 w-5 h-5 rounded-full bg-white border-2 border-blue-600 flex items-center justify-center cursor-grab shadow-xs"
          >
            <RotateCw className="w-2.5 h-2.5 text-blue-600" />
          </div>

          {(['nw', 'ne', 'sw', 'se'] as const).map((handle) => {
            const posClass =
              handle === 'nw'
                ? '-top-1.5 -left-1.5 cursor-nwse-resize'
                : handle === 'ne'
                  ? '-top-1.5 -right-1.5 cursor-nesw-resize'
                  : handle === 'sw'
                    ? '-bottom-1.5 -left-1.5 cursor-nesw-resize'
                    : '-bottom-1.5 -right-1.5 cursor-nwse-resize';

            return (
              <div
                key={handle}
                onPointerDown={(e) => {
                  e.stopPropagation();
                  interactionRef.current = {
                    type: 'resizeSelected',
                    pageId: page.id,
                    offsetX: activeOffsetX,
                    offsetY: activeOffsetY,
                    handle,
                    origBox: selectionBBox,
                    snapshot: page.elements,
                  };
                  setLiveElements({ pageId: page.id, items: page.elements });
                  canvasRef.current?.setPointerCapture(e.pointerId);
                }}
                className={`pointer-events-auto absolute w-3 h-3 rounded-xs bg-white border-2 border-blue-600 shadow-xs ${posClass}`}
              />
            );
          })}
        </div>
      )}

      {/* Draggable 3D / Spatial / Edited 2D Vertex Handles (Shift+Click to multi-select) */}
      {activeTool === 'select' &&
        !editingText &&
        selectedElements.length === 1 &&
        selectedElements[0].type === 'shape' &&
        selectedElements[0].vertices &&
        selectedElements[0].vertices.length > 0 && (
          <div className="pointer-events-none absolute inset-0 z-20">
            {selectedElements[0].vertices.map((v, idx) => {
              const sx = (v.x + activeOffsetX) * viewport.zoom + viewport.offsetX;
              const sy = (v.y + activeOffsetY) * viewport.zoom + viewport.offsetY;
              const targetShape = selectedElements[0] as ShapeItem;
              const isVertSelected = Boolean(
                subpartSel &&
                  subpartSel.shapeId === targetShape.id &&
                  subpartSel.vertices.includes(idx)
              );
              return (
                <div
                  key={`${targetShape.id}-v-${idx}`}
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    if (e.shiftKey && e.button === 0) {
                      setSubpartSel((prev) => {
                        const base: ShapeSubpartSelection =
                          prev && prev.shapeId === targetShape.id
                            ? prev
                            : { shapeId: targetShape.id, vertices: [], edges: [] };
                        const exists = base.vertices.includes(idx);
                        const vertices = exists
                          ? base.vertices.filter((i) => i !== idx)
                          : [...base.vertices, idx];
                        return vertices.length === 0 && base.edges.length === 0
                          ? null
                          : { ...base, vertices };
                      });
                      setSelMenu(null);
                      return;
                    }
                    osnapCandidateRef.current = null;
                    const activeSp = subpartSelRef.current;
                    const groupVertices =
                      activeSp &&
                      activeSp.shapeId === targetShape.id &&
                      activeSp.vertices.includes(idx) &&
                      activeSp.vertices.length > 1 &&
                      targetShape.vertices
                        ? activeSp.vertices
                            .map((vIdx) => ({
                              idx: vIdx,
                              x: targetShape.vertices![vIdx]?.x ?? 0,
                              y: targetShape.vertices![vIdx]?.y ?? 0,
                            }))
                            .filter((gv) => targetShape.vertices![gv.idx])
                        : undefined;
                    interactionRef.current = {
                      type: 'dragVertex',
                      pageId: page.id,
                      offsetX: activeOffsetX,
                      offsetY: activeOffsetY,
                      shapeId: targetShape.id,
                      vertexIdx: idx,
                      origVertex: { x: v.x, y: v.y },
                      origGroupVertices: groupVertices,
                      snapshot: page.elements,
                    };
                    setLiveElements({ pageId: page.id, items: page.elements });
                    canvasRef.current?.setPointerCapture(e.pointerId);
                  }}
                  title={`Kéo đỉnh ${v.label || idx + 1} · Giữ Shift + Nhấn để chọn nhiều đỉnh/cạnh`}
                  style={{ left: sx, top: sy }}
                  className={`pointer-events-auto absolute -translate-x-1/2 -translate-y-1/2 w-3.5 h-3.5 rounded-full border-2 border-white shadow-md cursor-move hover:scale-125 transition-transform flex items-center justify-center ${
                    isVertSelected
                      ? 'bg-amber-500 ring-2 ring-blue-600 scale-125'
                      : 'bg-emerald-500'
                  }`}
                >
                  <span className="w-1 h-1 rounded-full bg-white pointer-events-none" />
                </div>
              );
            })}
          </div>
        )}

      {/* Inline Text / Sticky Note Editor */}
      {editingEl && (editingEl.type === 'text' || editingEl.type === 'sticky') && (
        <textarea
          autoFocus
          value={editingDraft}
          onChange={(e) => setEditingDraft(e.target.value)}
          onBlur={commitInlineText}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              commitInlineText();
            }
          }}
          placeholder="Nhập nội dung..."
          style={{
            left: (editingEl.x + editingOffX) * viewport.zoom + viewport.offsetX,
            top: (editingEl.y + editingOffY) * viewport.zoom + viewport.offsetY,
            width: Math.max(160, editingEl.width * viewport.zoom),
            height: Math.max(80, editingEl.height * viewport.zoom),
            fontSize: `${editingEl.fontSize * viewport.zoom}px`,
            color: editingEl.type === 'text' ? editingEl.color : editingEl.textColor,
            backgroundColor:
              editingEl.type === 'sticky'
                ? editingEl.noteColor
                : editingEl.bgColor !== 'transparent'
                  ? editingEl.bgColor
                  : isDarkBoardTemplate(editingPage?.template || page.template)
                    ? 'rgba(20, 56, 40, 0.92)'
                    : 'rgba(255,255,255,0.9)',
          }}
          className="absolute z-20 p-2.5 rounded-lg border-2 border-blue-600 shadow-lg outline-none resize leading-snug font-sans"
        />
      )}

      {/* Interactive On-Canvas Magnetic Ruler */}
      {ruler.visible && (
        <div
          onPointerDown={startRulerMove}
          onPointerMove={handleRulerPointerMove}
          onPointerUp={endRulerDrag}
          onPointerCancel={endRulerDrag}
          onWheel={(e) => {
            e.stopPropagation();
            const step = e.shiftKey ? 1 : 5;
            onRulerChange((prev) => ({
              ...prev,
              angleDeg: Math.round(prev.angleDeg + (e.deltaY > 0 ? step : -step)),
            }));
          }}
          style={{
            left: rulerScreenX,
            top: rulerScreenY,
            width: Math.max(260, rulerScreenLen),
            height: 68 * viewport.zoom,
            transform: `translate(-50%, -50%) rotate(${ruler.angleDeg}deg)`,
          }}
          className="absolute z-20 rounded-md bg-slate-100/80 dark:bg-slate-800/80 backdrop-blur-xs border border-slate-400/70 dark:border-slate-500/70 shadow-lg cursor-move select-none flex items-center justify-center"
        >
          <div className="absolute inset-x-0 top-0 h-3 overflow-hidden flex">
            {Array.from({ length: 60 }).map((_, i) => (
              <div
                key={i}
                className="flex-1 border-l border-slate-600/60 dark:border-slate-300/60"
                style={{ height: i % 5 === 0 ? '11px' : '6px' }}
              />
            ))}
          </div>
          <div className="absolute inset-x-0 bottom-0 h-3 overflow-hidden flex items-end">
            {Array.from({ length: 60 }).map((_, i) => (
              <div
                key={i}
                className="flex-1 border-l border-slate-600/60 dark:border-slate-300/60"
                style={{ height: i % 5 === 0 ? '11px' : '6px' }}
              />
            ))}
          </div>

          <div className="px-2.5 py-0.5 rounded-md bg-white/90 dark:bg-slate-900/90 border border-slate-300 dark:border-slate-700 text-xs font-mono-tabular font-semibold text-slate-800 dark:text-slate-100 shadow-xs">
            {Math.round(ruler.angleDeg)}°
          </div>

          <div
            onPointerDown={startRulerRotate}
            title="Kéo để xoay góc thước (giữ Shift để chỉnh từng 1°)"
            className="absolute right-3 w-7 h-7 rounded-full bg-blue-600 text-white flex items-center justify-center shadow-md cursor-grab active:cursor-grabbing hover:bg-blue-700"
          >
            <RotateCw className="w-3.5 h-3.5" />
          </div>
        </div>
      )}

      {/* CAD OSNAP Context Menu (Shift + Right-Click) */}
      {osnapMenu && (
        <div
          ref={osnapMenuRef}
          onContextMenu={(e) => e.preventDefault()}
          onPointerDown={(e) => e.stopPropagation()}
          style={{ left: osnapMenu.x, top: osnapMenu.y }}
          className="fixed z-50 w-66 rounded-2xl bg-white/95 dark:bg-[#1B1F27]/95 backdrop-blur-md border border-slate-200 dark:border-slate-700 shadow-2xl p-2.5 select-none space-y-2"
        >
          <div className="flex items-center justify-between px-1">
            <div className="flex items-center gap-1.5">
              <Magnet className="w-4 h-4 text-emerald-600" />
              <span className="text-xs font-bold text-slate-900 dark:text-slate-100">
                Bắt điểm CAD (OSNAP)
              </span>
            </div>
            <button
              type="button"
              onClick={() =>
                onOsnapChange((prev) => ({
                  ...prev,
                  enabled: !prev.enabled,
                  oneShot: null,
                }))
              }
              title="Bật/Tắt nhanh bằng phím F3"
              className={`px-2 py-0.5 rounded-md text-[10px] font-semibold cursor-pointer ${
                osnap.enabled
                  ? 'bg-emerald-600 text-white'
                  : 'bg-slate-200 dark:bg-slate-700 text-slate-600 dark:text-slate-300'
              }`}
            >
              {osnap.enabled ? 'ĐANG BẬT (F3)' : 'ĐÃ TẮT (F3)'}
            </button>
          </div>

          <div className="grid grid-cols-3 gap-1 px-0.5">
            <button
              type="button"
              onClick={() =>
                onOsnapChange({
                  enabled: true,
                  oneShot: null,
                  modes: {
                    endpoint: true,
                    midpoint: true,
                    center: true,
                    quadrant: true,
                    intersection: true,
                    perpendicular: true,
                    tangent: true,
                    nearest: false,
                  },
                })
              }
              className="py-1 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-[10px] font-medium text-slate-700 dark:text-slate-200 cursor-pointer"
            >
              Chuẩn CAD
            </button>
            <button
              type="button"
              onClick={() =>
                onOsnapChange({
                  enabled: true,
                  oneShot: null,
                  modes: {
                    endpoint: true,
                    midpoint: true,
                    center: true,
                    quadrant: true,
                    intersection: true,
                    perpendicular: true,
                    tangent: true,
                    nearest: true,
                  },
                })
              }
              className="py-1 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-[10px] font-medium text-slate-700 dark:text-slate-200 cursor-pointer"
            >
              Bật tất cả
            </button>
            <button
              type="button"
              onClick={() =>
                onOsnapChange((prev) => ({
                  ...prev,
                  enabled: false,
                  oneShot: null,
                }))
              }
              className="py-1 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-rose-50 dark:hover:bg-rose-950/40 text-[10px] font-medium text-slate-600 dark:text-slate-300 hover:text-rose-600 cursor-pointer"
            >
              Tắt hết
            </button>
          </div>

          <div className="space-y-0.5 max-h-64 overflow-y-auto">
            {OSNAP_META.map((item) => {
              const checked = osnap.enabled && osnap.modes[item.type];
              const isOneShot = osnap.oneShot === item.type;
              return (
                <div
                  key={item.type}
                  className={`flex items-center justify-between gap-1 px-2 py-1.5 rounded-lg transition-colors ${
                    isOneShot
                      ? 'bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-300 dark:border-emerald-700'
                      : 'hover:bg-slate-100 dark:hover:bg-slate-800/80'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() =>
                      onOsnapChange((prev) => {
                        const nextVal = !prev.modes[item.type];
                        return {
                          enabled: nextVal ? true : prev.enabled,
                          oneShot: null,
                          modes: { ...prev.modes, [item.type]: nextVal },
                        };
                      })
                    }
                    className="flex-1 flex items-center gap-2 text-left cursor-pointer"
                  >
                    <svg viewBox="0 0 16 16" className="w-4 h-4 shrink-0" aria-hidden="true">
                      {item.type === 'endpoint' && (
                        <rect x="3" y="3" width="10" height="10" fill="none" stroke={item.color} strokeWidth="1.8" />
                      )}
                      {item.type === 'intersection' && (
                        <path d="M3 3 L13 13 M13 3 L3 13" fill="none" stroke={item.color} strokeWidth="1.8" strokeLinecap="round" />
                      )}
                      {item.type === 'midpoint' && (
                        <polygon points="8,2.5 13.5,13 2.5,13" fill="none" stroke={item.color} strokeWidth="1.8" strokeLinejoin="round" />
                      )}
                      {item.type === 'center' && (
                        <>
                          <circle cx="8" cy="8" r="5" fill="none" stroke={item.color} strokeWidth="1.6" />
                          <path d="M1.5 8 H14.5 M8 1.5 V14.5" stroke={item.color} strokeWidth="1.2" />
                        </>
                      )}
                      {item.type === 'quadrant' && (
                        <polygon points="8,2 14,8 8,14 2,8" fill="none" stroke={item.color} strokeWidth="1.8" strokeLinejoin="round" />
                      )}
                      {item.type === 'tangent' && (
                        <>
                          <circle cx="8" cy="9" r="4.5" fill="none" stroke={item.color} strokeWidth="1.7" />
                          <line x1="2.5" y1="3" x2="13.5" y2="3" stroke={item.color} strokeWidth="1.8" strokeLinecap="round" />
                        </>
                      )}
                      {item.type === 'perpendicular' && (
                        <path d="M2.5 13 H13.5 M8 13 V3 M8 8.5 H12 V13" fill="none" stroke={item.color} strokeWidth="1.7" strokeLinecap="round" />
                      )}
                      {item.type === 'nearest' && (
                        <polygon points="3,3 13,3 3,13 13,13" fill="none" stroke={item.color} strokeWidth="1.6" strokeLinejoin="round" />
                      )}
                    </svg>
                    <span className="text-[11px] font-medium text-slate-800 dark:text-slate-100">
                      {item.label}
                    </span>
                    {checked && (
                      <Check className="w-3.5 h-3.5 text-emerald-600 ml-auto shrink-0" />
                    )}
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      if (item.type === 'tangent') {
                        onSelectTool('shape');
                        if (!isLinearShapeType(activeShape)) {
                          onSelectShape?.('line');
                        }
                      }
                      onOsnapChange((prev) => ({
                        ...prev,
                        enabled: true,
                        oneShot: item.type as SnapType,
                      }));
                      setOsnapMenu(null);
                    }}
                    title="Chỉ bắt điểm này cho nét vẽ tiếp theo"
                    className="px-1.5 py-0.5 rounded bg-slate-200/70 dark:bg-slate-700/80 hover:bg-blue-600 hover:text-white text-[9px] font-semibold text-slate-600 dark:text-slate-300 cursor-pointer shrink-0"
                  >
                    Chỉ bắt
                  </button>
                </div>
              );
            })}
          </div>

          <div className="pt-1 border-t border-slate-100 dark:border-slate-800 text-[10px] text-slate-500 px-1 leading-snug space-y-0.5">
            {(!isLinearShapeType(activeShape) || activeTool !== 'shape') && (
              <div className="text-amber-600 dark:text-amber-400 font-medium">
                Lưu ý: Tiếp điểm &amp; Vuông góc chỉ hoạt động khi vẽ Đoạn thẳng / Mũi tên với Đường tròn.
              </div>
            )}
            <div>
              Giữ <strong>Shift</strong> khi vẽ đoạn thẳng để bắt đủ <strong>8 góc</strong> (0°, 45°, 90°, 135°, 180°, 225°, 270°, 315°).
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
