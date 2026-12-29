import { rectCenter, unionRects, type Point, type Rect, type Scene, type SceneId } from '../scene';
import type { Theme } from '../theme';
import { CanvasWatch } from './canvas-watch';
import { sameValue, type Camera, type CanvasItem, type DiagramCanvas, type Move } from './diagram';
import { boundsOf, SceneIndex } from './scene-index';
import {
    ANIMATION_MS,
    cameraToTransform,
    centerCamera,
    defaultInset,
    fitCamera,
    selectionMaxZoom,
    transformToCamera,
    zoomAround,
    zoomInStep,
    zoomOutStep,
    type Size,
} from './viewport';

type CanvasInput = 'scene' | 'selected' | 'hovered' | 'pointer' | 'pointing' | 'moving' | 'animating' | 'pan' | 'zoom' | 'size' | 'screen';

/** Immediate canvas state shared by the port and the renderer. */
export class CanvasState {
    scene = new SceneIndex();
    selected: ReadonlySet<SceneId> = new Set();
    hovered: SceneId | undefined;
    pointer: Point = { x: 0, y: 0 };
    pointing = false;
    theme: Theme = 'light';
    rendered = 0;

    private readonly renders = new Set<() => void>();
    private readonly inputs = new Set<() => void>();
    private readScreen: (() => Rect) | undefined;
    private lastScreen: Rect | undefined;
    private flushScreen: Rect | undefined;
    private flushing = false;
    readonly watchers = new CanvasWatch<CanvasInput>(() => {
        this.flushing = true;
        if (this.watchers.hasReaders('screen')) {
            // Position can change independently of the layout size, for example during scrolling.
            this.flushScreen = this.readScreen?.();
            if (!sameValue(this.flushScreen, this.lastScreen)) this.watchers.invalidate('screen');
            this.lastScreen = this.flushScreen;
        }
        return () => {
            this.flushing = false;
            this.flushScreen = undefined;
        };
    });

    get items(): SceneIndex['items'] {
        return this.scene.items;
    }

    screen(read: () => Rect): Rect {
        const rect = this.flushing ? (this.flushScreen ??= read()) : read();
        if (!this.watchers.hasReaders('screen')) this.lastScreen = rect;
        this.readScreen = read;
        this.watchers.read('screen');
        return rect;
    }

    screenChanged = (): void => {
        if (this.watchers.hasReaders('screen')) this.watchers.schedule();
    };

    /** For `onUserInput`. */
    onUserInput(listener: () => void): () => void {
        this.inputs.add(listener);
        return () => this.inputs.delete(listener);
    }

    /** The user takes the canvas with its own gestures (before what they do). */
    userInput(): void {
        for (const listener of Array.from(this.inputs)) listener();
    }

    /** For `useSyncExternalStore`. */
    subscribeRender = (listener: () => void): (() => void) => {
        this.renders.add(listener);
        return () => this.renders.delete(listener);
    };

    private render(): void {
        this.rendered++;
        for (const listener of this.renders) listener();
    }

    show(scene?: Scene): void {
        const next = this.scene.withScene(scene);
        if (next === this.scene) return;
        this.scene = next;
        this.watchers.invalidate('scene');
        this.updateSelection(this.selected);
        this.render();
    }

    private updateSelection(ids: Iterable<SceneId>): boolean {
        const next = new Set([...ids].filter((id) => this.items.has(id)));
        if (next.size === this.selected.size && [...next].every((id) => this.selected.has(id))) return false;
        this.selected = next;
        this.watchers.invalidate('selected');
        return true;
    }

    setSelected(ids: Iterable<SceneId>): void {
        if (this.updateSelection(ids)) this.render();
    }

    set<K extends 'hovered' | 'pointing' | 'pointer'>(key: K, value: this[K]): void {
        if (sameValue(this[key], value)) return;
        const old = this.hovered;
        this[key] = value;
        this.watchers.invalidate(key);
        if (key === 'pointer') this.screenChanged();
        if (key === 'hovered' && this.scene.storming && [old, this.hovered].some((id) => id !== undefined && this.items.get(id)?.type === 'edge'))
            this.render();
    }

    setTheme(theme: Theme): void {
        if (this.theme === theme) return;
        this.theme = theme;
        this.render();
        this.screenChanged();
    }
}

interface ViewportSnapshot {
    readonly transform: readonly [number, number, number];
    readonly width: number;
    readonly height: number;
    readonly paneDragging: boolean;
}

interface CanvasViewport {
    getState(): ViewportSnapshot;
    setTransform(transform: ReturnType<typeof cameraToTransform>, animate: boolean): Promise<unknown> | undefined;
    measure(size: Size): void;
}

export interface MountedCanvas {
    readonly port: DiagramCanvas;
    readonly viewportChanged: () => void;
    readonly layoutChanged: () => void;
    readonly moveStart: (userGesture: boolean) => void;
    readonly moveEnd: () => void;
}

/** The port over the scene, the renderer's viewport and the canvas container. */
export function createCanvas(state: CanvasState, viewport: CanvasViewport, container: HTMLElement): MountedCanvas {
    const { watchers } = state;
    // A dialog scales visually as it opens and closes. The camera uses the untransformed layout size.
    const layoutSize = (): Size => ({ w: container.clientWidth, h: container.clientHeight });
    let lastSize = layoutSize();
    let lastViewport = viewport.getState();
    let moving = false;
    let animation: { readonly until: number; readonly timeout: ReturnType<typeof setTimeout> } | undefined;

    const size = (): Size => {
        watchers.read('size');
        return layoutSize();
    };
    const zoom = (): number => {
        watchers.read('zoom');
        return viewport.getState().transform[2];
    };
    const transform = (): { x: number; y: number; zoom: number } => {
        watchers.read('pan');
        watchers.read('zoom');
        const [x, y, zoom] = viewport.getState().transform;
        return { x, y, zoom };
    };
    const isMoving = (): boolean => moving || viewport.getState().paneDragging;
    const setMoving = (next: boolean): void => {
        const before = isMoving();
        moving = next;
        if (isMoving() !== before) watchers.invalidate('moving');
    };
    const layoutChanged = (): void => {
        const next = layoutSize();
        if (!sameValue(next, lastSize)) watchers.invalidate('size');
        lastSize = next;
        state.screenChanged();
    };
    const viewportChanged = (): void => {
        const next = viewport.getState();
        const [x, y, z] = next.transform;
        const [lastX, lastY, lastZ] = lastViewport.transform;
        const panned = x !== lastX || y !== lastY;
        const zoomed = z !== lastZ;
        if (panned) watchers.invalidate('pan');
        if (zoomed) watchers.invalidate('zoom');
        if (panned || zoomed) state.screenChanged();
        if (!moving && next.paneDragging !== lastViewport.paneDragging) watchers.invalidate('moving');
        if (next.width !== lastViewport.width || next.height !== lastViewport.height) layoutChanged();
        lastViewport = next;
    };
    const stopAnimation = (): void => {
        if (!animation) return;
        clearTimeout(animation.timeout);
        animation = undefined;
        watchers.invalidate('animating');
    };
    const getCamera = (): Camera => transformToCamera(transform());
    const setCamera = (camera: Camera, move?: Move): void => {
        const animate = move?.animate === true;
        const done = viewport.setTransform(cameraToTransform(camera), animate);
        if (!done) return;
        if (!animate) {
            stopAnimation();
            return;
        }
        if (!animation || animation.until <= performance.now()) watchers.invalidate('animating');
        if (animation) clearTimeout(animation.timeout);
        const current = { until: performance.now() + ANIMATION_MS, timeout: setTimeout(stopAnimation, ANIMATION_MS) };
        animation = current;
        void done.then(() => {
            if (animation === current) stopAnimation();
        });
    };
    const readScreen = (): Rect => {
        const { x, y, width, height } = container.getBoundingClientRect();
        return { x, y, w: width, h: height };
    };
    const screenBounds = (): Rect => state.screen(readScreen);
    const pageBounds = (): Rect => {
        const { x, y, zoom } = transform();
        const { w, h } = size();
        return { x: -x / zoom, y: -y / zoom, w: w / zoom, h: h / zoom };
    };
    const zoomTo = (z: number, move?: Move): void => {
        const { w, h } = size();
        setCamera(zoomAround(getCamera(), { x: w / 2, y: h / 2 }, z), move);
    };
    const contentBounds = (): Rect | undefined => {
        watchers.read('scene');
        return state.scene.contentBounds();
    };
    const fitBounds = (bounds: Rect, opts: Move & { maxZoom?: number; inset?: number }): void => {
        const s = size();
        setCamera(fitCamera(bounds, s, opts.inset ?? defaultInset(s), opts.maxZoom), opts);
    };
    const sceneItem = (id: SceneId) => {
        watchers.read('scene');
        return state.items.get(id);
    };
    const itemBounds = (id: SceneId): Rect | undefined => {
        const item = sceneItem(id);
        return item && boundsOf(item);
    };
    const selection = (): ReadonlySet<SceneId> => {
        watchers.read('selected');
        return state.selected;
    };
    const selectionBounds = (): Rect | undefined => unionRects([...selection()].flatMap((id) => itemBounds(id) ?? []));

    const port: DiagramCanvas = {
        show: (scene) => state.show(scene),
        clear: () => state.show(),

        getCamera,
        setCamera,
        getZoom: zoom,
        zoomIn: (move) => zoomTo(zoomInStep(zoom()), move),
        zoomOut: (move) => zoomTo(zoomOutStep(zoom()), move),
        resetZoom: (move) => zoomTo(1, move),
        fitContent: (move) => {
            const bounds = contentBounds();
            if (bounds) fitBounds(bounds, { ...move });
        },
        fitBounds,
        fitSelection: (move) => {
            const bounds = selectionBounds();
            if (bounds) fitBounds(bounds, { ...move, maxZoom: selectionMaxZoom(zoom()) });
        },
        centerOn: (point, move) => setCamera(centerCamera(point, size(), zoom()), move),
        isAnimating: () => {
            watchers.read('animating');
            return animation !== undefined && animation.until > performance.now();
        },
        isMoving: () => {
            watchers.read('moving');
            return isMoving();
        },
        // Update the renderer's size immediately when a camera move needs it in this frame.
        measure: () => {
            viewport.measure(layoutSize());
            layoutChanged();
        },

        contentBounds,
        viewportPageBounds: pageBounds,
        viewportScreenBounds: screenBounds,
        screenToPage: (p) => {
            const r = screenBounds();
            const { x, y, zoom } = transform();
            return { x: (p.x - r.x - x) / zoom, y: (p.y - r.y - y) / zoom };
        },
        pageToViewport: (p) => {
            const { x, y, zoom } = transform();
            return { x: p.x * zoom + x, y: p.y * zoom + y };
        },

        item: (id): CanvasItem | undefined => {
            const item = sceneItem(id);
            if (!item) return undefined;
            const base = { id, type: item.type, elementId: item.elementId, ghost: item.ghost === true };
            if (item.type === 'internal') return { ...base, kind: '' };
            if (item.type !== 'edge') return { ...base, kind: item.props.kind, label: item.props.label };
            const { relation, resolved } = item.props;
            const line = relation && { relation, source: item.source, target: item.target, ...(resolved && { resolved }) };
            return { ...base, kind: item.props.kind, ...(line && { line }) };
        },
        itemBounds,
        ghostNoteBounds: () => {
            watchers.read('scene');
            return state.scene.ghostNoteBounds;
        },
        findElement: (elementId) => {
            watchers.read('scene');
            return state.scene.findElement(elementId, () => rectCenter(pageBounds()));
        },
        elementNodes: (elementId) => {
            watchers.read('scene');
            return state.scene.elementNodes(elementId);
        },

        selectedIds: () => [...selection()],
        onlySelectedId: () => {
            const selected = selection();
            return selected.size === 1 ? selected.values().next().value : undefined;
        },
        selectionBounds,
        select: (ids) => state.setSelected(ids),
        selectNone: () => state.setSelected([]),
        hoveredId: () => {
            watchers.read('hovered');
            return state.hovered;
        },
        isPointing: () => {
            watchers.read('pointing');
            return state.pointing;
        },
        pointer: () => {
            watchers.read('pointer');
            return state.pointer;
        },

        setTheme: (theme) => state.setTheme(theme),
        container: () => container,
        watch: (effect) => watchers.watch(effect),
        onUserInput: (listener) => state.onUserInput(listener),
    };
    return {
        port,
        viewportChanged,
        layoutChanged,
        moveStart: (userGesture) => {
            if (userGesture) {
                stopAnimation();
                state.userInput();
            }
            setMoving(true);
        },
        moveEnd: () => setMoving(false),
    };
}
