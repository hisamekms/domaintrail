import { expect, test } from 'bun:test';
import type { Point, Rect, Scene, SceneEdge, SceneNode } from '../scene';
import { CanvasState, createCanvas } from './canvas-state';
import { ANIMATION_MS } from './viewport';

function setup() {
    const state = new CanvasState();
    let rect: Rect = { x: 20, y: 30, w: 400, h: 200 };
    let width = rect.w;
    let height = rect.h;
    let measurements = 0;
    let snapshot = { transform: [0, 0, 1] as readonly [number, number, number], width, height, paneDragging: false };
    const animations: (() => void)[] = [];
    const element = {
        get clientWidth() {
            return width;
        },
        get clientHeight() {
            return height;
        },
        getBoundingClientRect() {
            measurements++;
            return { x: rect.x, y: rect.y, width: rect.w, height: rect.h };
        },
    };
    const mounted = createCanvas(
        state,
        {
            getState: () => snapshot,
            setTransform: ({ x, y, zoom }, animate) => {
                if (animate) return new Promise<void>((resolve) => animations.push(resolve));
                notify({ transform: [x, y, zoom] });
                return Promise.resolve();
            },
            measure: ({ w, h }) => notify({ width: w, height: h }),
        },
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the adapter only reads these DOM properties
        element as HTMLElement,
    );
    function notify(next: Partial<typeof snapshot>): void {
        snapshot = { ...snapshot, ...next };
        mounted.viewportChanged();
    }
    return {
        ...mounted,
        state,
        notify,
        animations,
        measurements: () => measurements,
        moveScreen: (next: Rect) => {
            rect = next;
        },
        resize: (w: number, h: number) => {
            width = w;
            height = h;
        },
    };
}

function note(id: string, elementId: string, x: number, y: number): SceneNode {
    return {
        type: 'node',
        id,
        elementId,
        x,
        y,
        props: { w: 50, h: 30, scale: 1, kind: 'esEvent', label: elementId, stereotype: '', rows: [], compartment: 0, change: 'none', badge: '', diag: 'none' },
    };
}

function line(id: string, source: SceneNode, target: SceneNode): SceneEdge {
    return {
        type: 'edge',
        edge: id,
        id,
        elementId: id,
        source: source.id,
        target: target.id,
        x: source.x,
        y: source.y,
        props: {
            points: [
                { x: 0, y: 0 },
                { x: target.x - source.x, y: target.y - source.y },
            ],
            kind: 'esLine',
            label: '',
            sub: '',
            faded: false,
            scale: 1,
            lx: 0,
            ly: 0,
            lw: 0,
            lh: 0,
            tone: 'normal',
        },
    };
}

const empty: Scene = { storming: false, nodes: [], groups: [], edges: [], ghosts: [], internal: [] };

test('redraws a storming when line hover changes its stacking', () => {
    const { port, state } = setup();
    const a = note('n:a', 'event', 10, 10);
    const b = note('n:b', 'event', 70, 10);
    const route = line('e:route', a, b);
    const scene = { ...empty, nodes: [a, b], edges: [route] };
    port.show({ ...scene, storming: true });
    const rendered = state.rendered;
    const indexed = state.scene;
    state.set('hovered', a.id);
    expect(state.rendered).toBe(rendered);
    state.set('hovered', route.id);
    expect(state.rendered).toBe(rendered + 1);
    state.set('hovered', b.id);
    expect(state.rendered).toBe(rendered + 2);
    expect(state.scene).toBe(indexed);
    port.show(scene);
    const modelRendered = state.rendered;
    state.set('hovered', route.id);
    expect(state.rendered).toBe(modelRendered);
});

test('keeps equal items and skips a render when a rebuilt scene is unchanged', async () => {
    const { port, state } = setup();
    const a = note('n:a', 'event', 10, 10);
    a.props.rows = [{ k: 'reason', v: 'unknown' }];
    a.props.settled = [{ item: 'n:hotspot', label: 'Question', resolution: 'Agreement' }];
    const b = note('n:b', 'event', 70, 10);
    const route = line('e:route', a, b);
    route.props.relation = { kind: 'branches', names: ['Retry'] };
    const scene = { ...empty, nodes: [a, b], edges: [route] };
    port.show(scene);
    port.select([a.id]);

    const render = state.rendered;
    let reads = 0;
    port.watch(() => {
        port.contentBounds();
        reads++;
    });
    port.show(structuredClone(scene));
    await Promise.resolve();
    expect(state.items.get(a.id)).toBe(a);
    expect(state.items.get(b.id)).toBe(b);
    expect(state.items.get(route.id)).toBe(route);
    expect(port.selectedIds()).toEqual([a.id]);
    expect(state.rendered).toBe(render);
    expect(reads).toBe(1);
});

test('replaces only the item whose nested content changed', () => {
    const { port, state } = setup();
    const a = note('n:a', 'event', 10, 10);
    a.props.rows = [{ k: 'reason', v: 'unknown' }];
    const b = note('n:b', 'event', 70, 10);
    const route = line('e:route', a, b);
    const scene = { ...empty, nodes: [a, b], edges: [route] };
    port.show(scene);

    const next = structuredClone(scene);
    next.nodes[0].props.rows[0].v = 'known';
    port.show(next);
    expect(state.items.get(a.id)).toBe(next.nodes[0]);
    expect(state.items.get(b.id)).toBe(b);
    expect(state.items.get(route.id)).toBe(route);
    expect(state.rendered).toBe(2);

    const changedRoute = structuredClone(next);
    changedRoute.edges[0].props.points[1].y += 20;
    port.show(changedRoute);
    expect(state.items.get(a.id)).toBe(next.nodes[0]);
    expect(state.items.get(b.id)).toBe(b);
    expect(state.items.get(route.id)).toBe(changedRoute.edges[0]);
    expect(state.rendered).toBe(3);
});

test('drops removed items and their selection, adds new items and keeps surviving items', () => {
    const { port, state } = setup();
    const a = note('n:a', 'event', 10, 10);
    const b = note('n:b', 'event', 70, 10);
    const c = note('n:c', 'event', 130, 10);
    port.show({ ...empty, nodes: [a, b] });
    port.select([a.id, b.id]);

    port.show({ ...empty, nodes: [structuredClone(b), c] });
    expect([...state.items.keys()]).toEqual([b.id, c.id]);
    expect(state.items.get(b.id)).toBe(b);
    expect(state.items.get(c.id)).toBe(c);
    expect(port.selectedIds()).toEqual([b.id]);
});

test('uses the new scene order for equal items', () => {
    const { port, state } = setup();
    const a = note('n:a', 'event', 10, 10);
    const b = note('n:b', 'event', 10, 10);
    const ab = line('e:ab', a, b);
    const ba = line('e:ba', b, a);
    port.show({ ...empty, nodes: [a, b], edges: [ab, ba] });
    port.show(structuredClone({ ...empty, nodes: [b, a], edges: [ba, ab] }));
    expect([...state.items.keys()]).toEqual([b.id, a.id, ba.id, ab.id]);
    expect(state.items.get(a.id)).toBe(a);
    expect(state.items.get(b.id)).toBe(b);
    expect(state.items.get(ab.id)).toBe(ab);
    expect(state.items.get(ba.id)).toBe(ba);
    expect(port.elementNodes('event')).toEqual([b.id, a.id]);
    expect(state.rendered).toBe(2);
});

test('batches pointer, hover, press, selection, scene, zoom, pan, size and motion by their readers', async () => {
    const { port, state, notify, resize, moveStart, moveEnd } = setup();
    const node = note('n:1', 'event', 10, 10);
    const runs: string[] = [];
    const count = (name: string, read: () => unknown): void => {
        port.watch(() => {
            read();
            runs.push(name);
        });
    };
    count('pointer', () => port.pointer());
    count('hover', () => port.hoveredId());
    count('press', () => port.isPointing());
    count('selection', () => port.selectedIds());
    count('scene', () => port.contentBounds());
    count('zoom', () => port.getZoom());
    count('camera', () => port.getCamera());
    count('page', () => port.viewportPageBounds());
    count('motion', () => port.isMoving());
    count('animation', () => port.isAnimating());
    count('constant', () => port.container());
    expect(runs).toHaveLength(11);
    runs.length = 0;

    state.set('pointer', { x: 1, y: 2 });
    state.set('pointer', { x: 2, y: 2 });
    expect(port.pointer()).toEqual({ x: 2, y: 2 });
    expect(runs).toEqual([]);
    await Promise.resolve();
    expect(runs.splice(0)).toEqual(['pointer']);

    state.set('hovered', node.id);
    state.set('pointing', true);
    port.show({ ...empty, nodes: [node] });
    port.select([node.id]);
    expect(port.onlySelectedId()).toBe(node.id);
    await Promise.resolve();
    expect(runs.splice(0)).toEqual(['hover', 'press', 'selection', 'scene']);

    notify({ transform: [12, 0, 1] });
    expect(port.getCamera()).toEqual({ x: 12, y: 0, z: 1 });
    await Promise.resolve();
    expect(runs.splice(0)).toEqual(['camera', 'page']);

    notify({ transform: [12, 0, 2] });
    await Promise.resolve();
    expect(runs.splice(0).sort()).toEqual(['camera', 'page', 'zoom']);

    notify({ transform: [12, 0, 2] });
    state.set('pointer', { x: 2, y: 2 });
    port.select([node.id]);
    const rendered = state.rendered;
    port.setTheme('dark');
    expect(state.rendered).toBe(rendered + 1);
    await Promise.resolve();
    expect(runs.splice(0)).toEqual([]);

    resize(600, 250);
    port.measure();
    expect(port.viewportPageBounds().w).toBe(300);
    await Promise.resolve();
    expect(runs.splice(0)).toEqual(['page']);

    notify({ paneDragging: true });
    moveStart(false);
    notify({ paneDragging: false });
    await Promise.resolve();
    expect(runs.splice(0)).toEqual(['motion']);
    moveEnd();
    await Promise.resolve();
    expect(runs.splice(0)).toEqual(['motion']);

    port.clear();
    await Promise.resolve();
    expect(runs.splice(0)).toEqual(['selection', 'scene']);
});

test('replaces conditional dependencies on each run', async () => {
    const { port, state, notify } = setup();
    const reads: (Point | number)[] = [];
    port.watch(() => reads.push(port.isPointing() ? port.pointer() : port.getZoom()));
    state.set('pointer', { x: 1, y: 1 });
    await Promise.resolve();
    expect(reads).toEqual([1]);

    state.set('pointing', true);
    await Promise.resolve();
    notify({ transform: [0, 0, 2] });
    await Promise.resolve();
    state.set('pointer', { x: 2, y: 2 });
    await Promise.resolve();
    expect(reads).toEqual([1, { x: 1, y: 1 }, { x: 2, y: 2 }]);

    state.set('pointing', false);
    await Promise.resolve();
    state.set('pointer', { x: 3, y: 3 });
    await Promise.resolve();
    expect(reads).toEqual([1, { x: 1, y: 1 }, { x: 2, y: 2 }, 2]);
});

test('can start and stop other watchers during a flush', async () => {
    const { port, state } = setup();
    const runs: string[] = [];
    let stop = (): void => {};
    port.watch(() => {
        if (port.pointer().x === 1) {
            stop();
            port.watch(() => {
                port.pointer();
                runs.push('new');
            });
        }
        port.isPointing();
        runs.push('first');
    });
    stop = port.watch(() => {
        port.pointer();
        runs.push('stopped');
    });
    runs.length = 0;

    state.set('pointer', { x: 1, y: 0 });
    await Promise.resolve();
    expect(runs.splice(0)).toEqual(['new', 'first']);
    state.set('pointer', { x: 2, y: 0 });
    await Promise.resolve();
    expect(runs.splice(0)).toEqual(['first', 'new']);
    state.set('pointing', true);
    await Promise.resolve();
    expect(runs.splice(0)).toEqual(['first']);
});

test('shares one screen measurement per flush and refreshes it when the canvas moves or resizes', async () => {
    const { port, notify, measurements, moveScreen, layoutChanged } = setup();
    const boxes: Rect[] = [];
    const points: Point[] = [];
    port.watch(() => {
        boxes.push(port.viewportScreenBounds());
        port.getCamera();
    });
    port.watch(() => points.push(port.screenToPage({ x: 40, y: 60 })));
    let before = measurements();

    notify({ transform: [0, 0, 1] });
    await Promise.resolve();
    expect(measurements()).toBe(before);
    expect(boxes).toHaveLength(1);
    expect(points).toHaveLength(1);

    const moved = { x: 25, y: 35, w: 400, h: 200 };
    moveScreen(moved);
    notify({ transform: [5, 0, 1] });
    await Promise.resolve();
    expect(measurements()).toBe(before + 1);
    expect(boxes.at(-1)).toEqual(moved);
    expect(points.at(-1)).toEqual({ x: 10, y: 25 });

    before = measurements();
    const resized = { ...moved, w: 500 };
    moveScreen(resized);
    layoutChanged();
    await Promise.resolve();
    expect(measurements()).toBe(before + 1);
    expect(boxes.at(-1)).toEqual(resized);

    moveScreen({ ...resized, y: 40 });
    expect(port.viewportScreenBounds().y).toBe(40);
});

test('notifies animation readers on completion, interruption and expiry without a store change', async () => {
    const { port, animations, moveStart } = setup();
    const runs: boolean[] = [];
    port.watch(() => runs.push(port.isAnimating()));
    const camera = port.getCamera();
    port.setCamera(camera, { animate: true });
    await Promise.resolve();
    expect(runs).toEqual([false, true]);

    port.setCamera(camera, { animate: true });
    animations[0]();
    await Promise.resolve();
    expect(port.isAnimating()).toBe(true);
    expect(runs).toEqual([false, true]);

    animations[1]();
    await Promise.resolve();
    await Promise.resolve();
    expect(runs).toEqual([false, true, false]);

    port.setCamera(camera, { animate: true });
    await Promise.resolve();
    moveStart(true);
    await Promise.resolve();
    expect(runs).toEqual([false, true, false, true, false]);

    port.setCamera(camera, { animate: true });
    await Promise.resolve();
    await Bun.sleep(ANIMATION_MS + 10);
    expect(runs).toEqual([false, true, false, true, false, true, false]);
});

test('indexes copies and ghosts, preserves fallback and ties, and computes content bounds once per scene', async () => {
    const { port, notify } = setup();
    const left = note('n:left', 'copies', 20, 10);
    const right = note('n:right', 'copies', 330, 10);
    const ghost = { ...note('ghost:near', 'copies', 175, 85), ghost: true } as const;
    const removed = { ...note('ghost:removed', 'removed', 450, 20), ghost: true } as const;
    const route = line('e:route', left, right);
    const scene = { ...empty, nodes: [right, left], ghosts: [ghost, removed], edges: [route] };
    port.show(scene);
    expect(port.elementNodes('copies')).toEqual([right.id, left.id]);
    expect(port.elementNodes('removed')).toEqual([]);
    expect(port.findElement('copies')).toBe(ghost.id);
    expect(port.findElement('removed')).toBe(removed.id);
    expect(port.findElement(route.elementId)).toBe(route.id);
    expect(port.findElement('missing')).toBeUndefined();

    const runs: (string | undefined)[] = [];
    port.watch(() => runs.push(port.findElement('copies')));
    port.watch(() => runs.push(port.findElement('removed')));
    notify({ transform: [160, 0, 1] });
    await Promise.resolve();
    expect(runs).toEqual([ghost.id, removed.id, left.id]);

    const bounds = port.contentBounds();
    expect(bounds).toEqual({ x: 20, y: 10, w: 480, h: 105 });
    expect(port.contentBounds()).toBe(bounds);
    port.show({ ...scene, ghosts: [] });
    notify({ transform: [0, 0, 1] });
    expect(port.findElement('copies')).toBe(left.id);
    expect(port.contentBounds()).toEqual({ x: 20, y: 10, w: 360, h: 30 });
    expect(port.contentBounds()).not.toBe(bounds);
    port.clear();
    expect(port.elementNodes('copies')).toEqual([]);
    expect(port.contentBounds()).toBeUndefined();
});

test('limits effect runs on pointer and camera moves in a 400-note, 600-line scene', async () => {
    const { port, state, notify } = setup();
    const nodes = Array.from({ length: 400 }, (_, i) => note(`n:${i}`, `element:${i % 100}`, (i % 20) * 100, Math.floor(i / 20) * 80));
    const edges = Array.from({ length: 600 }, (_, i) => line(`e:${i}`, nodes[i % nodes.length], nodes[(i + 1) % nodes.length]));
    port.show({ ...empty, storming: true, nodes, edges });
    const indexed = state.scene;
    const rendered = state.rendered;
    const effects = [
        () => port.pointer(),
        () => port.hoveredId(),
        () => port.isPointing(),
        () => port.selectedIds(),
        () => port.contentBounds(),
        () => port.getZoom(),
        () => port.viewportScreenBounds(),
        () => port.viewportPageBounds(),
        () => port.isMoving(),
        () => port.isAnimating(),
        () => port.findElement('element:0'),
        () => port.elementNodes('element:0'),
        () => port.item(edges[0].id),
        () => port.pageToViewport(nodes[0]),
    ];
    let runs = 0;
    for (const read of effects)
        port.watch(() => {
            read();
            runs++;
        });
    // The former unconditional flush ran every registered effect once on both moves.
    const before = effects.length;
    runs = 0;

    state.set('pointer', { x: 100, y: 80 });
    await Promise.resolve();
    const pointerRuns = runs;
    runs = 0;
    notify({ transform: [20, 40, 1] });
    await Promise.resolve();
    expect({ pointer: [before, pointerRuns], cameraPan: [before, runs] }).toEqual({ pointer: [14, 1], cameraPan: [14, 3] });
    expect(state.scene).toBe(indexed);
    expect(state.rendered).toBe(rendered);
});
