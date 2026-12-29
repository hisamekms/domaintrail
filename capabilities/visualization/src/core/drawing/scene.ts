// The diagram as the canvas draws it, independent of the canvas library (docs/plans/react-flow.md): every item at its
// place on the page with what it shows. `build-scene.ts` builds a scene from a laid-out graph; the Live View's canvas
// draws it, and so does the portable SVG (`portable-svg.ts`). Pure data: no React, no canvas library.
import type { LineRelation } from '../graph/ir.js';

export type ChangeMark = 'none' | 'added' | 'changed' | 'removed';
export type DiagMark = 'none' | 'warning' | 'error';
export type EdgeTone = 'normal' | 'added' | 'changed';

/** A point on the page (page units; the layout's coordinates). */
export interface Point {
    readonly x: number;
    readonly y: number;
}

/** What a model element's box shows (aggregate root, entity, value object, state, storming note...). */
export interface NodeProps {
    w: number;
    h: number;
    kind: string;
    label: string;
    stereotype: string;
    /** Text size factor (1 = normal; the Structure overview uses larger text). */
    scale: number;
    /** Body rows; `v` is empty for rows without a value column; `o`: the field set a field comes from; `c`: the row's change from the baseline. */
    rows: { k: string; v: string; o?: string; c?: string }[];
    /** Height of the internal transitions' compartment at the bottom (0 = none); its rows are items of their own. */
    compartment: number;
    change: ChangeMark;
    /** The change badge's text (in the Live View's language), empty without one. */
    badge: string;
    diag: DiagMark;
    /** A resolved hotspot (`.dtes` §3.5): what was agreed, empty when not written. Absent while open and on other nodes. */
    resolution?: string;
    /**
     * The resolved hotspots on a sticky that the reader hides (`GraphNode.folded`): the sticky shows a resolved hotspot's
     * check in its corner for them. Absent without any.
     */
    settled?: SettledHotspot[];
    /** Off the path of the exception emphasized (`GraphNode.dimmed`): drawn faint. */
    dimmed?: true;
    /**
     * A changed note's label before the change, drawn small and struck through under it (the Live View's marks of a
     * turn's changes); absent elsewhere. The portable SVG does not draw it.
     */
    was?: string;
}

/** A hidden resolved hotspot behind a sticky's check: its item (selecting the check selects it), question and agreement. */
export interface SettledHotspot {
    /** The hotspot's own item (`SceneNode.on`). */
    item: SceneId;
    label: string;
    /** What was agreed, empty when not written. */
    resolution: string;
}

/** What a container shows: a bounded context, an aggregate boundary, a storming group. */
export interface GroupProps {
    w: number;
    h: number;
    kind: string;
    label: string;
    /** Description rows under the label (contexts at the aggregates level). */
    lines: string[];
    scale: number;
    change: ChangeMark;
    diag: DiagMark;
    /** Off the path of the exception emphasized (`GraphNode.dimmed`): drawn faint. */
    dimmed?: true;
    /** A stage frame with nothing drawn in it (`GraphNode.unused`): drawn dashed. */
    unused?: true;
}

/** What a command that leaves a state as it is shows: a row in the state's compartment (a UML internal transition). */
export interface InternalProps {
    w: number;
    h: number;
    /** The command or its events, and a smaller second line (the events under the command), if any. */
    label: string;
    sub: string;
    /** The command shown in place of missing events. */
    faded: boolean;
    scale: number;
    change: ChangeMark;
    diag: DiagMark;
}

/** What an edge shows: the route computed by the layout engine (bends included) and its label box. */
export interface EdgeProps {
    /** Route relative to the item's origin. */
    points: { x: number; y: number }[];
    kind: string;
    label: string;
    /** A smaller second line of the label (a transition's events), and whether the label is faded (a transition's command in place of missing events). */
    sub: string;
    faded: boolean;
    scale: number;
    /** Label box relative to the item's origin; w = 0 when there is no label. */
    lx: number;
    ly: number;
    lw: number;
    lh: number;
    tone: EdgeTone;
    /** A resolved hotspot's `on`: drawn quieter, as its note is. */
    resolved?: true;
    /** Off the path of the exception emphasized (`GraphEdge.dimmed`): drawn faint. */
    dimmed?: true;
    /** Only its label is drawn, not its line (`GraphEdge.labelDrawn`): nothing of it to point at but the label. */
    lineless?: true;
    /** What a storming's line means (`GraphEdge.relation`), its names in the display mode; the Live View words it. */
    relation?: { kind: LineRelation; names: string[] };
}

/** What every item has: a stable ID (unchanged items keep their identity and selection), its origin and its element. */
interface ItemBase {
    /** Stable across redraws: `n:<graph node>`, `i:<internal transition>`, `e:<edge>`, `ghost:<graph node>`, `ghost:i:<internal transition>`. */
    readonly id: SceneId;
    readonly x: number;
    readonly y: number;
    /** The model element it stands for (what selecting it selects). */
    readonly elementId: string;
    /** A removed element, drawn where it was in the baseline (not clickable). */
    readonly ghost?: true;
}

export interface SceneNode extends ItemBase {
    readonly type: 'node';
    /** The graph node it draws (not on ghosts). */
    readonly graphNode?: string;
    /** The container it is drawn in, when the graph nests it (a storming group's events): the container's item. */
    readonly parent?: SceneId;
    /**
     * A resolved hotspot the reader hides (`GraphNode.folded`): not drawn, the item of the sticky whose check stands for
     * it (the first it is `on`); it stands at that check, so that selecting the check selects it.
     */
    readonly on?: SceneId;
    readonly props: NodeProps;
}

export interface SceneGroup extends ItemBase {
    readonly type: 'group';
    readonly graphNode: string;
    readonly props: GroupProps;
}

export interface SceneInternal extends ItemBase {
    readonly type: 'internal';
    /** The graph's internal transition. */
    readonly edge: string;
    readonly props: InternalProps;
}

export interface SceneEdge extends ItemBase {
    readonly type: 'edge';
    /** The graph edge it draws. */
    readonly edge: string;
    /** The items of the graph nodes it joins (`nodeItemId` of its source and target; groups included). */
    readonly source: SceneId;
    readonly target: SceneId;
    readonly props: EdgeProps;
}

export type SceneItem = SceneNode | SceneGroup | SceneInternal | SceneEdge;
export type SceneItemType = SceneItem['type'];

/** An item's ID in a scene (and on the canvas showing it). */
export type SceneId = string;

/** A diagram to draw. `sceneLayers` defines how its items stack. */
export interface Scene {
    readonly storming: boolean;
    readonly groups: readonly SceneGroup[];
    readonly nodes: readonly SceneNode[];
    /** Removed nodes and their internal transitions, where they were in the baseline. */
    readonly ghosts: readonly (SceneNode | SceneInternal)[];
    readonly internal: readonly SceneInternal[];
    readonly edges: readonly SceneEdge[];
}

export const nodeItemId = (graphNode: string): SceneId => `n:${graphNode}`;
export const edgeItemId = (edge: string): SceneId => `e:${edge}`;
export const internalItemId = (transition: string): SceneId => `i:${transition}`;
export const ghostItemId = (id: string): SceneId => `ghost:${id}`;

const NODE_PREFIX = 'n:';

/** The graph node an item draws, when it is a node or a group (not a ghost). */
export const graphNodeOf = (id: SceneId): string | undefined => (id.startsWith(NODE_PREFIX) ? id.slice(NODE_PREFIX.length) : undefined);

const STORMING_LAYERS = { frame: 0, band: 1, group: 2, line: 3, raisedLine: 4, node: 5, ghost: 6, internal: 7, caption: 8 } as const;
const MODEL_LAYERS = { frame: 0, band: 0, group: 1, node: 2, ghost: 3, internal: 4, line: 5, raisedLine: 5, caption: 5 } as const;

/** The drawing's layers from back to front. Exception bands and raised lines are interactive canvas layers. */
export const sceneLayers = (storming: boolean) => (storming ? STORMING_LAYERS : MODEL_LAYERS);

/** The layer of a whole item, or of its route when its caption has a layer of its own. */
export function itemLayer(storming: boolean, item: SceneItem, raised = false): number {
    const layers = sceneLayers(storming);
    if (item.ghost) return layers.ghost;
    if (item.type === 'group') return item.props.kind === 'aggregateBoundary' || item.props.kind === 'esGroup' ? layers.group : layers.frame;
    if (item.type === 'edge') return raised ? layers.raisedLine : layers.line;
    return layers[item.type];
}

/** Every logical item of a scene once, back to front by its main layer. */
export function sceneItems(scene: Scene): SceneItem[] {
    return [...scene.groups, ...scene.nodes, ...scene.ghosts, ...scene.internal, ...scene.edges].sort(
        (a, b) => itemLayer(scene.storming, a) - itemLayer(scene.storming, b),
    );
}

export type EdgePart = 'whole' | 'line' | 'caption';

export const hasEdgeCaption = (p: EdgeProps): boolean => p.points.length >= 2 && p.label !== '' && p.lw > 0;

interface SceneDrawing {
    item: SceneItem;
    layer: number;
    part: EdgePart;
}

/** The shapes to paint, back to front, with storming captions separated from their routes. */
export function sceneDrawing(scene: Scene): SceneDrawing[] {
    const items: SceneDrawing[] = [];
    const captions: SceneDrawing[] = [];
    for (const item of sceneItems(scene)) {
        const layer = itemLayer(scene.storming, item);
        if (item.type === 'node' && item.on !== undefined) continue;
        if (scene.storming && item.type === 'edge') {
            if (!item.props.lineless) items.push({ item, layer, part: 'line' });
            if (hasEdgeCaption(item.props)) captions.push({ item, layer: sceneLayers(true).caption, part: 'caption' });
        } else {
            items.push({ item, layer, part: 'whole' });
        }
    }
    return [...items, ...captions];
}

/** A rectangle on the page (or on the screen, as said where it is used). */
export interface Rect {
    readonly x: number;
    readonly y: number;
    readonly w: number;
    readonly h: number;
}

export const rectCenter = (r: Rect): Point => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 });

/** Whether `inner` lies strictly inside `outer` (touching an edge is not inside). */
export const rectContains = (outer: Rect, inner: Rect): boolean =>
    outer.x < inner.x && outer.y < inner.y && outer.x + outer.w > inner.x + inner.w && outer.y + outer.h > inner.y + inner.h;

/** The smallest rectangle around all of `rects`; undefined for none. */
export function unionRects(rects: readonly Rect[]): Rect | undefined {
    if (!rects.length) return undefined;
    const minX = Math.min(...rects.map((r) => r.x));
    const minY = Math.min(...rects.map((r) => r.y));
    const maxX = Math.max(...rects.map((r) => r.x + r.w));
    const maxY = Math.max(...rects.map((r) => r.y + r.h));
    return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}
