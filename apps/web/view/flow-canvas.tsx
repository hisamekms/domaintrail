// The canvas port (`diagram.ts`) implemented with React Flow (`@xyflow/react`): the scene's items become React Flow's
// nodes (groups, nodes, ghosts, internal transitions: custom node types drawing `diagram-items.tsx`) and edges (one
// custom edge type drawing the ELK route), read-only. The only module that knows React Flow (see
// apps/web/canvas-boundary.test.ts).
//
// The scene, the selection and the hover are kept here, so that the port answers at once (React Flow learns of them
// when it renders); the camera is React Flow's viewport, converted to the port's camera by `viewport.ts`, which also
// keeps the zoom steps, fits and wheel zoom the Live View had with tldraw.
import {
    createContext,
    memo,
    useCallback,
    useContext,
    useEffect,
    useMemo,
    useRef,
    useState,
    useSyncExternalStore,
    type KeyboardEvent,
    type ReactNode,
} from 'react';
import {
    Handle,
    Position,
    ReactFlow,
    ReactFlowProvider,
    SelectionMode,
    ViewportPortal,
    useStore,
    useStoreApi,
    type Edge,
    type EdgeChange,
    type EdgeProps,
    type NodeChange,
    type NodeHandle,
    type Node,
    type NodeProps,
    type ReactFlowState,
} from '@xyflow/react';
import {
    EdgeContent,
    type SettledState,
    edgeClassName,
    EdgeMarks,
    edgeOutlinePath,
    GroupContent,
    groupClassName,
    groupStyle,
    InternalContent,
    internalClassName,
    internalStyle,
    markScale,
    NodeContent,
    nodeClassName,
    nodeOutlinePath,
    nodeStyle,
    notePaperClassName,
    roundRectPath,
} from '../diagram-items';
import {
    copyIndices,
    hasEdgeCaption,
    itemLayer,
    joinedEdges,
    rectContains,
    sceneLayers,
    type DiagMark,
    type Point,
    type CopyIndex,
    type SceneEdge,
    type SceneGroup,
    type SceneId,
    type SceneInternal,
    type SceneItem,
    type SceneNode,
} from '../scene';
import { CanvasState, createCanvas, type MountedCanvas } from './canvas-state';
import type { DiagramCanvas } from './diagram';
import { boundsOf } from './scene-index';
import { ANIMATION_MS, MAX_ZOOM, MIN_ZOOM, wheelZoom, zoomAround } from './viewport';

/** A scene item drawn as a React Flow node (everything but edges), or an anchor for an edge whose end is not drawn. */
type BoxItem = SceneNode | SceneGroup | SceneInternal;
/**
 * `same`: a note of the element of a selected note (an element drawn more than once), not itself selected; `copy`: its
 * place among the element's notes (the selected one's too), drawn as a 「k/n」 badge.
 */
type ItemNode = Node<{ item: BoxItem; same?: true; copy?: CopyIndex; chosen?: readonly SceneId[] }, 'domain-node' | 'domain-group' | 'domain-internal'>;

/** Selects a hidden resolved hotspot from its sticky's check (`additive`: with Shift, added to or taken from the selection). */
const PickSettled = createContext<((item: SceneId, additive: boolean) => void) | undefined>(undefined);
type AnchorNode = Node<Record<string, never>, 'domain-anchor'>;
type FlowNode = ItemNode | AnchorNode;
/** `hot`: a line joined to a selected storming note, drawn thicker in the accent colour. */
type ItemEdge = Edge<{ item: SceneEdge; hot: boolean; storming: boolean }, 'domain-edge'>;

/** The node type of each kind of item (not React Flow's own `default`, `group`..., which its stylesheet draws). */
const NODE_TYPE = { node: 'domain-node', group: 'domain-group', internal: 'domain-internal' } as const;

/**
 * Every node has a source and a target handle: React Flow draws an edge only between handles. The edge ignores where
 * they are (it draws its own route), so they sit at the node's corner, unseen; `HANDLES` stands for them until the
 * node is measured (nodes out of view never are).
 */
const HANDLES: NodeHandle[] = [
    { type: 'source', position: Position.Top, x: 0, y: 0, width: 1, height: 1 },
    { type: 'target', position: Position.Top, x: 0, y: 0, width: 1, height: 1 },
];

function Handles(): ReactNode {
    return (
        <>
            <Handle type="source" position={Position.Top} isConnectable={false} className="diagram-handle" />
            <Handle type="target" position={Position.Top} isConnectable={false} className="diagram-handle" />
        </>
    );
}

/** The outline of an item while it is hovered or selected (tldraw's indicator): 1.5 pixels on the screen at any zoom. */
function Outline({ w, h, d }: { w: number; h: number; d: string }): ReactNode {
    return (
        <svg className="diagram-outline" width={w} height={h} aria-hidden>
            <path d={d} />
        </svg>
    );
}

/** `markScale` of the zoom (only the nodes with marks follow the zoom). */
const useMarkScale = (): number => useStore((s: ReactFlowState) => markScale(s.transform[2]));

/** The change badge and the diagnostic mark at the canvas's zoom. */
function ZoomedMarks({ badge, diag }: { badge: string; diag: DiagMark }): ReactNode {
    return <EdgeMarks badge={badge} diag={diag} scale={useMarkScale()} />;
}

/** The outline of a node with marks, stepping around them at their size for the zoom. */
function MarkedOutline({ p }: { p: SceneNode['props'] }): ReactNode {
    return <Outline w={p.w} h={p.h} d={nodeOutlinePath(p, useMarkScale())} />;
}

function DomainNode({ data, selected }: NodeProps<ItemNode>): ReactNode {
    const { item } = data;
    const pick = useContext(PickSettled);
    // the check of the hidden resolved hotspots on it: which are selected, and how to select one
    const settled = useMemo((): SettledState => ({ chosen: new Set(data.chosen), ...(pick && { pick }) }), [data.chosen, pick]);
    if (item.type !== 'node') return null;
    const p = item.props;
    const marked = p.kind !== 'initial' && (p.badge !== '' || p.diag !== 'none');
    return (
        <>
            <div className={nodeClassName(p, selected, data.same === true)} style={nodeStyle(p)}>
                <NodeContent p={p} Marks={ZoomedMarks} settled={settled} copy={data.copy && `${data.copy.k}/${data.copy.n}`} />
                {data.copy && (
                    <span className="dn-copy" aria-hidden>
                        {data.copy.k}/{data.copy.n}
                    </span>
                )}
            </div>
            {marked ? <MarkedOutline p={p} /> : <Outline w={p.w} h={p.h} d={nodeOutlinePath(p, 1)} />}
            <Handles />
        </>
    );
}

function DomainGroup({ data, selected }: NodeProps<ItemNode>): ReactNode {
    const { item } = data;
    if (item.type !== 'group') return null;
    const p = item.props;
    return (
        <>
            <div className={groupClassName(p, selected)} style={groupStyle(p)}>
                <GroupContent p={p} />
            </div>
            <Outline w={p.w} h={p.h} d={roundRectPath(p.w, p.h, 12)} />
            <Handles />
        </>
    );
}

function DomainInternal({ data }: NodeProps<ItemNode>): ReactNode {
    const { item } = data;
    if (item.type !== 'internal') return null;
    const p = item.props;
    return (
        <>
            <div className={internalClassName(p)} style={internalStyle(p)}>
                <InternalContent p={p} />
            </div>
            <Outline w={p.w} h={p.h} d={roundRectPath(p.w, p.h, 4)} />
            <Handles />
        </>
    );
}

function Anchor(): ReactNode {
    return <Handles />;
}

/** An edge drawn exactly along the route computed by the layout engine, at the item's origin (React Flow's own edges re-route). */
function DomainEdge({ data }: EdgeProps<ItemEdge>): ReactNode {
    if (!data) return null;
    const { item } = data;
    if (item.props.points.length < 2 || (data.storming && item.props.lineless)) return null;
    return (
        <g className={`${edgeClassName(item.props)}${data.hot ? ' de-hot' : ''}`} transform={`translate(${item.x},${item.y})`}>
            <EdgeContent p={item.props} part={data.storming ? 'line' : 'whole'} />
            {!item.props.lineless && <path className="diagram-outline-line" d={edgeOutlinePath(item.props.points)} />}
        </g>
    );
}

/** Captions can follow the camera and stack above notes without taking any pointer events. */
const LineCaptions = memo(function LineCaptions({ captions }: { captions: readonly SceneEdge[] }): ReactNode {
    return (
        <ViewportPortal>
            <svg className="diagram-line-captions" style={{ zIndex: sceneLayers(true).caption }} aria-hidden>
                {captions.map((item) => (
                    <g
                        key={item.id}
                        className={`${edgeClassName(item.props)}${item.props.dimmed ? ' diagram-dimmed' : ''}`}
                        transform={`translate(${item.x},${item.y})`}
                    >
                        <EdgeContent p={item.props} part="caption" />
                    </g>
                ))}
            </svg>
        </ViewportPortal>
    );
});

// outside any component: React Flow warns when they change
const NODE_TYPES = {
    [NODE_TYPE.node]: memo(DomainNode),
    [NODE_TYPE.group]: memo(DomainGroup),
    [NODE_TYPE.internal]: memo(DomainInternal),
    'domain-anchor': memo(Anchor),
};
const EDGE_TYPES = { 'domain-edge': memo(DomainEdge) };

/**
 * How an item is drawn besides itself: selected; a note of a selected element (`copy`: its 「k/n」, when the element
 * has several notes); a line joined to a selected note (`hot`). Nothing else changes around a selection.
 */
interface ItemLook {
    selected: boolean;
    copy: CopyIndex | undefined;
    hot: boolean;
    storming: boolean;
    layer: number;
    /** The hidden resolved hotspots behind its check that are selected. */
    chosen: readonly SceneId[];
}

const sameLook = (a: ItemLook, b: ItemLook): boolean =>
    a.selected === b.selected &&
    a.hot === b.hot &&
    a.storming === b.storming &&
    a.layer === b.layer &&
    a.copy?.k === b.copy?.k &&
    a.copy?.n === b.copy?.n &&
    a.chosen.join() === b.chosen.join();

/** React Flow's nodes and edges for the state, reusing those of unchanged items (so that React Flow redraws only what changed). */
function useFlowElements(state: CanvasState): { nodes: FlowNode[]; edges: ItemEdge[]; storming: boolean } {
    const rendered = useSyncExternalStore(state.subscribeRender, () => state.rendered);
    const cache = useRef(new Map<SceneId, { item: SceneItem; look: ItemLook; element: FlowNode | ItemEdge }>());
    const anchorCache = useRef(new Map<SceneId, { edge: SceneEdge; node: AnchorNode }>());
    // The render counter invalidates the memo when the canvas state changes in place.
    return useMemo(() => {
        const previous = cache.current;
        const next = new Map<SceneId, { item: SceneItem; look: ItemLook; element: FlowNode | ItemEdge }>();
        const nodes: FlowNode[] = [];
        const edges: ItemEdge[] = [];
        const { storming } = state.scene;
        const anchors = new Map<SceneId, { edge: SceneEdge; node: AnchorNode }>();
        // a storming note selected: its element's notes numbered, the lines joined to it in the accent colour
        const copies = copyIndices(state.items.values(), state.selected);
        const hot = joinedEdges(state.items.values(), state.selected);
        const reuse = (item: SceneItem, build: (look: ItemLook) => FlowNode | ItemEdge): FlowNode | ItemEdge => {
            const settled = item.type === 'node' ? (item.props.settled ?? []) : [];
            const selected = state.selected.has(item.id);
            const joined = hot.has(item.id);
            const look = {
                selected,
                copy: copies.get(item.id),
                hot: joined,
                storming,
                layer: itemLayer(storming, item, joined || selected || state.hovered === item.id),
                chosen: settled.map((s) => s.item).filter((id) => state.selected.has(id)),
            };
            const old = previous.get(item.id);
            const element = old && old.item === item && sameLook(old.look, look) ? old.element : build(look);
            next.set(item.id, { item, look, element });
            return element;
        };
        for (const item of state.items.values()) {
            if (item.type === 'edge') {
                // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- built as an edge below
                edges.push(reuse(item, (look) => toEdge(item, look)) as ItemEdge);
                for (const end of ['source', 'target'] as const) {
                    const id = item[end];
                    if (state.items.has(id) || anchors.has(id)) continue;
                    const old = anchorCache.current.get(id);
                    const node = old?.edge === item ? old.node : toAnchor(item, end);
                    anchors.set(id, { edge: item, node });
                    nodes.push(node);
                }
            } else if (item.type !== 'node' || item.on === undefined) {
                // (a hidden resolved hotspot is not drawn: its sticky's check stands for it)
                // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- built as a node below
                nodes.push(reuse(item, (look) => toNode(item, look)) as FlowNode);
            }
        }
        cache.current = next;
        anchorCache.current = anchors;
        return { nodes, edges, storming };
    }, [state, rendered]);
}

function toNode(item: BoxItem, { selected, copy, chosen, storming, layer }: ItemLook): ItemNode {
    const ghost = item.ghost === true;
    // off the path of the exception emphasized: faint (`flowInDrawing`)
    const dimmed = item.type !== 'internal' && item.props.dimmed === true;
    const paper = item.type === 'node' ? notePaperClassName(item, storming) : '';
    const classes = [ghost ? 'diagram-ghost' : dimmed && !paper ? 'diagram-dimmed' : '', paper];
    const same = copy !== undefined && !selected;
    return {
        id: item.id,
        type: NODE_TYPE[item.type],
        position: { x: item.x, y: item.y },
        width: item.props.w,
        height: item.props.h,
        data: { item, ...(same && { same: true as const }), ...(copy && { copy }), ...(chosen.length && { chosen }) },
        selected,
        selectable: !ghost,
        draggable: false,
        connectable: false,
        deletable: false,
        focusable: false,
        zIndex: layer,
        handles: HANDLES,
        className: classes.filter(Boolean).join(' '),
    };
}

function toEdge(item: SceneEdge, { selected, hot, storming, layer }: ItemLook): ItemEdge {
    return {
        id: item.id,
        type: 'domain-edge',
        source: item.source,
        target: item.target,
        data: { item, hot, storming },
        selected,
        deletable: false,
        focusable: false,
        reconnectable: false,
        zIndex: layer,
        ...(item.props.dimmed && { className: 'diagram-dimmed' }),
    };
}

/** A node standing for an edge's end that the scene does not draw (so that React Flow still draws the edge). */
function toAnchor(edge: SceneEdge, end: 'source' | 'target'): AnchorNode {
    const b = boundsOf(edge);
    return {
        id: edge[end],
        type: 'domain-anchor',
        position: { x: b.x, y: b.y },
        width: Math.max(1, b.w),
        height: Math.max(1, b.h),
        data: {},
        selectable: false,
        draggable: false,
        connectable: false,
        deletable: false,
        focusable: false,
        handles: HANDLES,
        className: 'diagram-anchor',
    };
}

/**
 * The keys of a canvas that has the focus (tldraw's own, kept): Escape clears the selection; the others move the camera.
 * `taken` is called before a key acts (the user's own gesture).
 */
function canvasKey(canvas: DiagramCanvas, e: KeyboardEvent, taken: () => void): boolean {
    if (e.ctrlKey || e.metaKey || e.altKey || e.nativeEvent.isComposing) return false;
    const animate = { animate: true };
    const act: (() => void) | undefined =
        e.key === 'Escape'
            ? () => canvas.selectNone()
            : e.shiftKey && e.code === 'Digit1'
              ? () => canvas.fitContent(animate)
              : e.shiftKey && e.code === 'Digit2'
                ? () => canvas.fitSelection(animate)
                : e.shiftKey && e.code === 'Digit0'
                  ? () => canvas.resetZoom(animate)
                  : e.key === '+' || e.key === '='
                    ? () => canvas.zoomIn(animate)
                    : e.key === '-' || e.key === '_'
                      ? () => canvas.zoomOut(animate)
                      : undefined;
    if (!act) return false;
    taken();
    act();
    return true;
}

/**
 * Whether a selection box may take a group: not when the box lies inside it (it was drawn over its inside, as tldraw
 * had it). The box runs from where it started to the pointer (React Flow's own rectangle is one move behind).
 */
function boxTakes(item: SceneItem | undefined, s: ReactFlowState, pointer: Point): boolean {
    const box = s.userSelectionRect;
    if (item?.type !== 'group' || !box) return true;
    const [x, y, zoom] = s.transform;
    const p = { x: (pointer.x - x) / zoom, y: (pointer.y - y) / zoom };
    const page = { x: Math.min(box.startX, p.x), y: Math.min(box.startY, p.y), w: Math.abs(p.x - box.startX), h: Math.abs(p.y - box.startY) };
    return !rectContains(boundsOf(item), page);
}

function Flow({ onMount }: { onMount: (canvas: DiagramCanvas) => void }): ReactNode {
    const store = useStoreApi();
    const [state] = useState(() => new CanvasState());
    const container = useRef<HTMLDivElement>(null);
    const canvas = useRef<MountedCanvas | null>(null);
    const latest = useRef(onMount);
    latest.current = onMount;
    const { nodes, edges, storming } = useFlowElements(state);
    const scene = state.scene;
    // Hovering raises routes without rebuilding their captions. The viewport moves these with its own transform.
    const captions = useMemo(
        () => (scene.storming ? [...scene.items.values()].filter((item): item is SceneEdge => item.type === 'edge' && hasEdgeCaption(item.props)) : []),
        [scene],
    );
    const theme = useSyncExternalStore(state.subscribeRender, () => state.theme);
    const pick = useCallback(
        (item: SceneId, additive: boolean) => {
            if (!additive) return state.setSelected([item]);
            const next = new Set(state.selected);
            if (next.has(item)) next.delete(item);
            else next.add(item);
            state.setSelected(next);
        },
        [state],
    );

    // After a selection box, React Flow would put a draggable rectangle over the selection and take the next clicks.
    useEffect(
        () =>
            store.subscribe((s) => {
                if (s.nodesSelectionActive) store.setState({ nodesSelectionActive: false });
                canvas.current?.viewportChanged();
            }),
        [store],
    );

    // the pointer over the canvas, and whether it is pressed; the camera's own wheel zoom
    useEffect(() => {
        const el = container.current;
        if (!el) return;
        const move = (e: PointerEvent): void => {
            const r = el.getBoundingClientRect();
            state.set('pointer', { x: e.clientX - r.x, y: e.clientY - r.y });
        };
        const down = (e: PointerEvent): void => {
            move(e);
            state.userInput();
            state.set('pointing', true);
            // the canvas takes the focus, as tldraw's did (its keys; the page's keys skip the inspector's diagram then)
            el.focus({ preventScroll: true });
        };
        const up = (): void => state.set('pointing', false);
        // Ctrl / ⌘ + wheel (and a trackpad's pinch) zoom around the pointer as they did with tldraw; React Flow pans
        // on the other wheel events
        const wheel = (e: WheelEvent): void => {
            // any wheel is the user's: a pan, a zoom, a pinch
            state.userInput();
            if (!e.ctrlKey && !e.metaKey) return;
            e.preventDefault();
            e.stopPropagation();
            const c = canvas.current?.port;
            if (!c) return;
            const r = el.getBoundingClientRect();
            const camera = c.getCamera();
            c.setCamera(zoomAround(camera, { x: e.clientX - r.x, y: e.clientY - r.y }, wheelZoom(camera.z, e.deltaY)));
        };
        const resize = new ResizeObserver(() => canvas.current?.layoutChanged());
        resize.observe(el);
        window.addEventListener('resize', state.screenChanged);
        window.addEventListener('scroll', state.screenChanged, true);
        el.addEventListener('pointermove', move);
        el.addEventListener('pointerdown', down, true);
        el.addEventListener('wheel', wheel, { capture: true, passive: false });
        window.addEventListener('pointerup', up);
        window.addEventListener('pointercancel', up);
        return () => {
            resize.disconnect();
            window.removeEventListener('resize', state.screenChanged);
            window.removeEventListener('scroll', state.screenChanged, true);
            el.removeEventListener('pointermove', move);
            el.removeEventListener('pointerdown', down, true);
            el.removeEventListener('wheel', wheel, { capture: true });
            window.removeEventListener('pointerup', up);
            window.removeEventListener('pointercancel', up);
        };
    }, [state]);

    const onInit = useCallback(() => {
        if (!container.current || canvas.current) return;
        canvas.current = createCanvas(
            state,
            {
                getState: store.getState,
                setTransform: (transform, animate) =>
                    store.getState().panZoom?.setViewport(transform, animate ? { duration: ANIMATION_MS, interpolate: 'linear' } : undefined),
                measure: ({ w, h }) => store.setState({ width: w, height: h }),
            },
            container.current,
        );
        latest.current(canvas.current.port);
    }, [state, store]);

    const onNodesChange = useCallback(
        (changes: NodeChange<FlowNode>[]) => {
            const s = store.getState();
            const selected = new Set(state.selected);
            for (const c of changes) {
                if (c.type !== 'select') continue;
                if (!c.selected) selected.delete(c.id);
                else if (boxTakes(state.items.get(c.id), s, state.pointer)) selected.add(c.id);
            }
            state.setSelected(selected);
        },
        [state, store],
    );
    const onEdgesChange = useCallback(
        (changes: EdgeChange<ItemEdge>[]) => {
            const selected = new Set(state.selected);
            for (const c of changes) {
                if (c.type !== 'select') continue;
                if (c.selected) selected.add(c.id);
                else selected.delete(c.id);
            }
            state.setSelected(selected);
        },
        [state],
    );
    // a click on an item of a selection of several selects it alone (React Flow keeps them all), as tldraw did
    const click = useCallback(
        (event: { shiftKey: boolean }, element: { id: string }) => {
            const item = state.items.get(element.id);
            if (!event.shiftKey && item && !item.ghost && state.selected.has(element.id)) state.setSelected([element.id]);
        },
        [state],
    );
    const hover = useCallback((_: unknown, element: { id: string }) => state.set('hovered', element.id), [state]);
    const leave = useCallback(
        (_: unknown, element: { id: string }) => {
            if (state.hovered === element.id) state.set('hovered', undefined);
        },
        [state],
    );
    const moveStart = useCallback((event: MouseEvent | TouchEvent | null) => canvas.current?.moveStart(Boolean(event)), []);
    const moveEnd = useCallback(() => canvas.current?.moveEnd(), []);
    const onKeyDown = useCallback(
        (e: KeyboardEvent<HTMLDivElement>) => {
            if (canvas.current && canvasKey(canvas.current.port, e, () => state.userInput())) e.preventDefault();
        },
        [state],
    );

    return (
        <div className="diagram-canvas" ref={container} tabIndex={-1} onKeyDown={onKeyDown}>
            <PickSettled.Provider value={pick}>
                <ReactFlow<FlowNode, ItemEdge>
                    nodes={nodes}
                    edges={edges}
                    nodeTypes={NODE_TYPES}
                    edgeTypes={EDGE_TYPES}
                    // no "React Flow" link in the corner (ADR 0029, Attribution)
                    proOptions={{ hideAttribution: true }}
                    onInit={onInit}
                    onNodesChange={onNodesChange}
                    onEdgesChange={onEdgesChange}
                    onNodeClick={click}
                    onEdgeClick={click}
                    onNodeMouseEnter={hover}
                    onNodeMouseLeave={leave}
                    onEdgeMouseEnter={hover}
                    onEdgeMouseLeave={leave}
                    onMoveStart={moveStart}
                    onMoveEnd={moveEnd}
                    colorMode={theme}
                    // read-only: nothing moves, connects or goes away
                    nodesDraggable={false}
                    nodesConnectable={false}
                    nodesFocusable={false}
                    edgesFocusable={false}
                    edgesReconnectable={false}
                    deleteKeyCode={null}
                    // a click selects, Shift adds; Shift + drag draws a selection box; any other drag pans
                    elementsSelectable
                    multiSelectionKeyCode="Shift"
                    selectionKeyCode="Shift"
                    selectionMode={SelectionMode.Partial}
                    panOnDrag
                    noPanClassName="diagram-nopan"
                    // the wheel pans as much as it scrolls; Ctrl / ⌘ + wheel zooms (above)
                    panOnScroll
                    panOnScrollSpeed={1}
                    zoomOnScroll={false}
                    zoomActivationKeyCode={null}
                    zoomOnDoubleClick={false}
                    minZoom={MIN_ZOOM}
                    maxZoom={MAX_ZOOM}
                    zIndexMode="manual"
                    elevateNodesOnSelect={false}
                    elevateEdgesOnSelect={false}
                    onlyRenderVisibleElements
                >
                    {storming && <LineCaptions captions={captions} />}
                </ReactFlow>
            </PickSettled.Provider>
        </div>
    );
}

/** A read-only React Flow canvas drawing the scene's items. `onMount` gets its port once it is mounted. */
export function FlowCanvas({ onMount }: { onMount: (canvas: DiagramCanvas) => void }): ReactNode {
    return (
        <ReactFlowProvider>
            <Flow onMount={onMount} />
        </ReactFlowProvider>
    );
}
