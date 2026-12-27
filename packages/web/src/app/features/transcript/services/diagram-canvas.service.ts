import { Injectable } from '@angular/core';

type DiagramKind = 'mermaid' | 'svg';

interface DiagramBlockState {
  kind: DiagramKind;
  source: string;
  renderSeq: number;
  x: number;
  y: number;
  scale: number;
  contentWidth: number;
  contentHeight: number;
  hasFitted: boolean;
  expanded: boolean;
  showCode: boolean;
}

interface PanSession {
  block: HTMLElement;
  viewport: HTMLElement;
  pointerId: number;
  startX: number;
  startY: number;
  originX: number;
  originY: number;
}

interface MermaidApi {
  initialize(config: Record<string, unknown>): void;
  render(id: string, definition: string): Promise<{ svg: string }>;
}

const MIN_SCALE = 0.1;
const MAX_SCALE = 8;
const ZOOM_STEP = 1.25;
const FIT_PADDING = 24;

let mermaidPromise: Promise<MermaidApi> | null = null;
let mermaidCounter = 0;

function loadMermaid(): Promise<MermaidApi> {
  if (!mermaidPromise) {
    mermaidPromise = import('mermaid').then((mod) => {
      const api = (mod.default ?? mod) as MermaidApi;
      api.initialize({
        startOnLoad: false,
        theme: 'dark',
        securityLevel: 'strict',
        suppressErrorRendering: true,
        flowchart: {
          htmlLabels: true,
          curve: 'basis',
        },
        themeVariables: {
          darkMode: true,
          background: 'transparent',
          primaryColor: '#252936',
          primaryTextColor: '#e4e7f0',
          primaryBorderColor: '#4c5570',
          lineColor: '#7b87a8',
          secondaryColor: '#1f2330',
          tertiaryColor: '#191c26',
          edgeLabelBackground: '#141720',
          fontFamily:
            'ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
        },
      });
      return api;
    });
  }
  return mermaidPromise;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function parseSvgDimensions(svg: SVGElement): { width: number; height: number } {
  const viewBox = svg.getAttribute('viewBox');
  if (viewBox) {
    const parts = viewBox
      .trim()
      .split(/[\s,]+/)
      .map(Number);
    if (parts.length === 4 && parts[2]! > 0 && parts[3]! > 0) {
      return { width: parts[2]!, height: parts[3]! };
    }
  }
  const attrW = parseFloat(svg.getAttribute('width') ?? '');
  const attrH = parseFloat(svg.getAttribute('height') ?? '');
  if (Number.isFinite(attrW) && attrW > 0 && Number.isFinite(attrH) && attrH > 0) {
    return { width: attrW, height: attrH };
  }
  const rect = svg.getBoundingClientRect();
  if (rect.width > 0 && rect.height > 0) {
    return { width: rect.width, height: rect.height };
  }
  return { width: 640, height: 360 };
}

/**
 * Hydrates `.md-diagram-block` elements rendered by `renderMarkdown` into
 * interactive pan/zoom free-canvas diagrams (Mermaid & sanitized SVG).
 */
@Injectable({ providedIn: 'root' })
export class DiagramCanvasService {
  private readonly states = new WeakMap<HTMLElement, DiagramBlockState>();
  private expandedBlock: HTMLElement | null = null;
  private activePan: PanSession | null = null;

  attach(container: HTMLElement): () => void {
    const scanNode = (root: HTMLElement) => {
      if (root.matches('.md-diagram-block[data-diagram-kind]')) {
        this.hydrateBlock(root);
        return;
      }
      if (root.childElementCount === 0) {
        return;
      }
      const blocks = root.querySelectorAll<HTMLElement>(
        '.md-diagram-block[data-diagram-kind]',
      );
      blocks.forEach((block) => this.hydrateBlock(block));
    };

    scanNode(container);

    const observer =
      typeof MutationObserver !== 'undefined'
        ? new MutationObserver((mutations) => {
            for (const m of mutations) {
              if (m.type !== 'childList' || m.addedNodes.length === 0) {
                continue;
              }
              for (const node of m.addedNodes) {
                if (node instanceof HTMLElement) {
                  scanNode(node);
                }
              }
            }
          })
        : null;
    observer?.observe(container, { childList: true, subtree: true });

    const onClick = (event: MouseEvent) => this.handleClick(event);
    const onDoubleClick = (event: MouseEvent) => this.handleDoubleClick(event);
    const onWheel = (event: WheelEvent) => this.handleWheel(event);
    const onPointerDown = (event: PointerEvent) => this.handlePointerDown(event);
    const onPointerMove = (event: PointerEvent) => this.handlePointerMove(event);
    const onPointerUp = (event: PointerEvent) => this.handlePointerUp(event);
    const onKeydown = (event: KeyboardEvent) => this.handleKeydown(event);

    container.addEventListener('click', onClick);
    container.addEventListener('dblclick', onDoubleClick);
    container.addEventListener('wheel', onWheel, { passive: false });
    container.addEventListener('pointerdown', onPointerDown);
    container.addEventListener('pointermove', onPointerMove);
    container.addEventListener('pointerup', onPointerUp);
    container.addEventListener('pointercancel', onPointerUp);
    window.addEventListener('keydown', onKeydown);

    return () => {
      observer?.disconnect();
      container.removeEventListener('click', onClick);
      container.removeEventListener('dblclick', onDoubleClick);
      container.removeEventListener('wheel', onWheel);
      container.removeEventListener('pointerdown', onPointerDown);
      container.removeEventListener('pointermove', onPointerMove);
      container.removeEventListener('pointerup', onPointerUp);
      container.removeEventListener('pointercancel', onPointerUp);
      window.removeEventListener('keydown', onKeydown);
      if (this.expandedBlock && container.contains(this.expandedBlock)) {
        this.setExpanded(this.expandedBlock, false);
      }
      this.activePan = null;
    };
  }

  private hydrateBlock(block: HTMLElement): void {
    const kind = block.getAttribute('data-diagram-kind') as DiagramKind | null;
    if (kind !== 'mermaid' && kind !== 'svg') {
      return;
    }
    const source = block.querySelector('pre code')?.textContent?.trim() ?? '';
    if (!source) {
      return;
    }

    const existing = this.states.get(block);
    if (existing && existing.source === source && existing.kind === kind) {
      return;
    }

    const state: DiagramBlockState = existing ?? {
      kind,
      source,
      renderSeq: 0,
      x: 0,
      y: 0,
      scale: 1,
      contentWidth: 0,
      contentHeight: 0,
      hasFitted: false,
      expanded: false,
      showCode: false,
    };
    state.kind = kind;
    state.source = source;
    state.renderSeq += 1;
    const seq = state.renderSeq;
    this.states.set(block, state);

    const statusEl = block.querySelector<HTMLElement>('[data-diagram-status]');
    const stageEl = block.querySelector<HTMLElement>('[data-diagram-stage]');
    if (!stageEl) {
      return;
    }

    if (kind === 'svg') {
      this.renderSvgBlock(block, stageEl, statusEl, state, source);
      return;
    }

    if (statusEl) {
      statusEl.hidden = false;
      statusEl.classList.remove('is-error');
      statusEl.textContent = 'Rendering diagram…';
    }

    void this.renderMermaidBlock(block, stageEl, statusEl, state, seq, source);
  }

  private renderSvgBlock(
    block: HTMLElement,
    stageEl: HTMLElement,
    statusEl: HTMLElement | null,
    state: DiagramBlockState,
    source: string,
  ): void {
    // Render SVG inside an <img> data URL so scripts/event handlers can never execute.
    const encoded = encodeURIComponent(source)
      .replace(/'/g, '%27')
      .replace(/"/g, '%22');
    const img = document.createElement('img');
    img.className = 'md-diagram-svg-img';
    img.alt = 'SVG diagram';
    img.draggable = false;
    img.onload = () => {
      state.contentWidth = img.naturalWidth || img.width || 640;
      state.contentHeight = img.naturalHeight || img.height || 360;
      if (statusEl) {
        statusEl.hidden = true;
      }
      if (!state.hasFitted) {
        state.hasFitted = true;
        this.fitBlock(block, state);
      } else {
        this.applyTransform(block, state);
      }
    };
    img.onerror = () => {
      if (statusEl) {
        statusEl.hidden = false;
        statusEl.classList.add('is-error');
        statusEl.textContent = 'Invalid SVG markup. Toggle Code to inspect.';
      }
    };
    img.src = `data:image/svg+xml;charset=utf-8,${encoded}`;
    stageEl.replaceChildren(img);
  }

  private async renderMermaidBlock(
    block: HTMLElement,
    stageEl: HTMLElement,
    statusEl: HTMLElement | null,
    state: DiagramBlockState,
    seq: number,
    source: string,
  ): Promise<void> {
    try {
      const mermaid = await loadMermaid();
      if (state.renderSeq !== seq || !block.isConnected) {
        return;
      }
      const id = `morse-mermaid-${++mermaidCounter}`;
      const { svg } = await mermaid.render(id, source);
      if (state.renderSeq !== seq || !block.isConnected) {
        return;
      }

      const wrapper = document.createElement('div');
      wrapper.className = 'md-diagram-mermaid-wrap';
      wrapper.innerHTML = svg;
      const svgEl = wrapper.querySelector('svg');
      if (svgEl) {
        const dims = parseSvgDimensions(svgEl);
        state.contentWidth = dims.width;
        state.contentHeight = dims.height;
        svgEl.style.maxWidth = 'none';
        svgEl.style.width = `${dims.width}px`;
        svgEl.style.height = `${dims.height}px`;
        svgEl.setAttribute('preserveAspectRatio', 'xMidYMid meet');
      }
      stageEl.replaceChildren(wrapper);
      if (statusEl) {
        statusEl.hidden = true;
        statusEl.classList.remove('is-error');
      }
      if (!state.hasFitted) {
        state.hasFitted = true;
        this.fitBlock(block, state);
      } else {
        this.applyTransform(block, state);
      }
    } catch {
      if (state.renderSeq !== seq || !block.isConnected) {
        return;
      }
      if (statusEl) {
        statusEl.hidden = false;
        statusEl.classList.add('is-error');
        statusEl.textContent = 'Unable to render Mermaid diagram. Toggle Code to inspect.';
      }
    }
  }

  private handleClick(event: MouseEvent): void {
    const target = event.target as HTMLElement | null;
    const actionBtn = target?.closest<HTMLElement>('[data-diagram-action]');
    if (!actionBtn) {
      return;
    }
    const block = actionBtn.closest<HTMLElement>('.md-diagram-block');
    if (!block) {
      return;
    }
    const state = this.states.get(block);
    if (!state) {
      return;
    }
    const action = actionBtn.getAttribute('data-diagram-action');
    switch (action) {
      case 'zoom-in':
        this.zoomCentered(block, state, state.scale * ZOOM_STEP);
        break;
      case 'zoom-out':
        this.zoomCentered(block, state, state.scale / ZOOM_STEP);
        break;
      case 'fit':
        this.fitBlock(block, state);
        break;
      case 'reset':
        this.resetBlock(block, state);
        break;
      case 'toggle-code':
        this.toggleCode(block, state, actionBtn);
        break;
      case 'expand':
        this.setExpanded(block, !state.expanded);
        break;
    }
  }

  private handleDoubleClick(event: MouseEvent): void {
    const target = event.target as HTMLElement | null;
    const viewport = target?.closest<HTMLElement>('[data-diagram-viewport]');
    if (!viewport) {
      return;
    }
    const block = viewport.closest<HTMLElement>('.md-diagram-block');
    const state = block ? this.states.get(block) : undefined;
    if (block && state) {
      this.fitBlock(block, state);
    }
  }

  private handleWheel(event: WheelEvent): void {
    const target = event.target as HTMLElement | null;
    const viewport = target?.closest<HTMLElement>('[data-diagram-viewport]');
    if (!viewport) {
      return;
    }
    const block = viewport.closest<HTMLElement>('.md-diagram-block');
    const state = block ? this.states.get(block) : undefined;
    if (!block || !state) {
      return;
    }
    // Only hijack scroll when holding Ctrl/Cmd or when the canvas is expanded.
    if (!event.ctrlKey && !event.metaKey && !state.expanded) {
      return;
    }
    event.preventDefault();
    const rect = viewport.getBoundingClientRect();
    const anchorX = event.clientX - rect.left;
    const anchorY = event.clientY - rect.top;
    const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
    this.zoomAt(block, state, state.scale * factor, anchorX, anchorY);
  }

  private handlePointerDown(event: PointerEvent): void {
    if (event.button !== 0) {
      return;
    }
    const target = event.target as HTMLElement | null;
    const viewport = target?.closest<HTMLElement>('[data-diagram-viewport]');
    if (!viewport) {
      return;
    }
    const block = viewport.closest<HTMLElement>('.md-diagram-block');
    const state = block ? this.states.get(block) : undefined;
    if (!block || !state || state.showCode) {
      return;
    }
    event.preventDefault();
    viewport.setPointerCapture?.(event.pointerId);
    viewport.classList.add('is-panning');
    this.activePan = {
      block,
      viewport,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: state.x,
      originY: state.y,
    };
  }

  private handlePointerMove(event: PointerEvent): void {
    const pan = this.activePan;
    if (!pan || pan.pointerId !== event.pointerId) {
      return;
    }
    const state = this.states.get(pan.block);
    if (!state) {
      return;
    }
    state.x = pan.originX + (event.clientX - pan.startX);
    state.y = pan.originY + (event.clientY - pan.startY);
    this.applyTransform(pan.block, state);
  }

  private handlePointerUp(event: PointerEvent): void {
    const pan = this.activePan;
    if (!pan || pan.pointerId !== event.pointerId) {
      return;
    }
    pan.viewport.classList.remove('is-panning');
    pan.viewport.releasePointerCapture?.(event.pointerId);
    this.activePan = null;
  }

  private handleKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape' && this.expandedBlock) {
      this.setExpanded(this.expandedBlock, false);
    }
  }

  private toggleCode(
    block: HTMLElement,
    state: DiagramBlockState,
    button: HTMLElement,
  ): void {
    state.showCode = !state.showCode;
    const viewport = block.querySelector<HTMLElement>('[data-diagram-viewport]');
    const sourceEl = block.querySelector<HTMLElement>('.md-diagram-source');
    if (viewport) {
      viewport.hidden = state.showCode;
    }
    if (sourceEl) {
      sourceEl.hidden = !state.showCode;
    }
    button.textContent = state.showCode ? 'Canvas' : 'Code';
  }

  private setExpanded(block: HTMLElement, expanded: boolean): void {
    const state = this.states.get(block);
    if (!state) {
      return;
    }
    if (expanded && this.expandedBlock && this.expandedBlock !== block) {
      this.setExpanded(this.expandedBlock, false);
    }
    state.expanded = expanded;
    block.classList.toggle('is-expanded', expanded);
    this.expandedBlock = expanded ? block : null;
    const btn = block.querySelector<HTMLElement>('[data-diagram-action="expand"]');
    if (btn) {
      btn.textContent = expanded ? 'Close' : 'Expand';
    }
    requestAnimationFrame(() => this.fitBlock(block, state));
  }

  private fitBlock(block: HTMLElement, state: DiagramBlockState): void {
    const viewport = block.querySelector<HTMLElement>('[data-diagram-viewport]');
    if (!viewport || state.contentWidth <= 0 || state.contentHeight <= 0) {
      return;
    }
    const vw = viewport.clientWidth || 640;
    const vh = viewport.clientHeight || 360;
    const availW = Math.max(80, vw - FIT_PADDING * 2);
    const availH = Math.max(80, vh - FIT_PADDING * 2);
    const fitScale = clamp(
      Math.min(availW / state.contentWidth, availH / state.contentHeight, 1.5),
      MIN_SCALE,
      MAX_SCALE,
    );
    state.scale = fitScale;
    state.x = Math.round((vw - state.contentWidth * fitScale) / 2);
    state.y = Math.round((vh - state.contentHeight * fitScale) / 2);
    this.applyTransform(block, state);
  }

  private resetBlock(block: HTMLElement, state: DiagramBlockState): void {
    const viewport = block.querySelector<HTMLElement>('[data-diagram-viewport]');
    const vw = viewport?.clientWidth ?? 640;
    const vh = viewport?.clientHeight ?? 360;
    state.scale = 1;
    state.x = Math.round((vw - state.contentWidth) / 2);
    state.y = Math.round((vh - state.contentHeight) / 2);
    this.applyTransform(block, state);
  }

  private zoomCentered(
    block: HTMLElement,
    state: DiagramBlockState,
    nextScale: number,
  ): void {
    const viewport = block.querySelector<HTMLElement>('[data-diagram-viewport]');
    const vw = viewport?.clientWidth ?? 640;
    const vh = viewport?.clientHeight ?? 360;
    this.zoomAt(block, state, nextScale, vw / 2, vh / 2);
  }

  private zoomAt(
    block: HTMLElement,
    state: DiagramBlockState,
    rawNextScale: number,
    anchorX: number,
    anchorY: number,
  ): void {
    const nextScale = clamp(rawNextScale, MIN_SCALE, MAX_SCALE);
    const ratio = nextScale / state.scale;
    state.x = anchorX - (anchorX - state.x) * ratio;
    state.y = anchorY - (anchorY - state.y) * ratio;
    state.scale = nextScale;
    this.applyTransform(block, state);
  }

  private applyTransform(block: HTMLElement, state: DiagramBlockState): void {
    const stageEl = block.querySelector<HTMLElement>('[data-diagram-stage]');
    if (stageEl) {
      stageEl.style.transform = `translate(${state.x}px, ${state.y}px) scale(${state.scale})`;
    }
    const zoomEl = block.querySelector<HTMLElement>('[data-diagram-zoom]');
    if (zoomEl) {
      zoomEl.textContent = `${Math.round(state.scale * 100)}%`;
    }
  }
}
