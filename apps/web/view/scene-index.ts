import { itemForElement, sceneItems, unionRects, type Point, type Rect, type Scene, type SceneId, type SceneItem } from '../scene';

/** An item's bounds on the page: a box's, or an edge's route's. */
export function boundsOf(item: SceneItem): Rect {
    if (item.type !== 'edge') return { x: item.x, y: item.y, w: item.props.w, h: item.props.h };
    const xs = item.props.points.map((p) => p.x);
    const ys = item.props.points.map((p) => p.y);
    const [x0, y0] = [Math.min(...xs), Math.min(...ys)];
    return { x: item.x + x0, y: item.y + y0, w: Math.max(...xs) - x0, h: Math.max(...ys) - y0 };
}

/** Scene items contain only primitives, arrays and plain records. Compare all their data, including interaction metadata. */
function sameContent(a: unknown, b: unknown): boolean {
    if (Object.is(a, b)) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    if (Array.isArray(a) && Array.isArray(b) && a.length !== b.length) return false;
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && sameContent(Reflect.get(a, key), Reflect.get(b, key)));
}

/** The scene's stacking order, with lookups restricted to the items that draw the requested element. */
export class SceneIndex {
    private readonly byElement = new Map<string, SceneItem[]>();
    private readonly nodes = new Map<string, SceneId[]>();
    private bounds: Rect | undefined | null = null;
    readonly ghostNoteBounds: readonly Rect[];

    constructor(
        readonly items: ReadonlyMap<SceneId, SceneItem> = new Map(),
        readonly storming = false,
    ) {
        const ghosts: Rect[] = [];
        for (const item of items.values()) {
            const items = this.byElement.get(item.elementId) ?? [];
            items.push(item);
            this.byElement.set(item.elementId, items);
            if (item.type === 'node' && !item.ghost) {
                const nodes = this.nodes.get(item.elementId) ?? [];
                nodes.push(item.id);
                this.nodes.set(item.elementId, nodes);
            }
            if (item.type === 'node' && item.ghost) ghosts.push(boundsOf(item));
        }
        this.ghostNoteBounds = ghosts;
    }

    /** Keep equal items by ID, iterating in the new scene's stacking order. */
    withScene(scene?: Scene): SceneIndex {
        const next = new Map<SceneId, SceneItem>();
        const previous = this.items.values();
        let sameOrder = true;
        for (const item of scene ? sceneItems(scene) : []) {
            const old = this.items.get(item.id);
            const kept = old && sameContent(old, item) ? old : item;
            next.set(item.id, kept);
            if (sameOrder && previous.next().value !== kept) sameOrder = false;
        }
        const storming = scene?.storming ?? false;
        return sameOrder && next.size === this.items.size && storming === this.storming ? this : new SceneIndex(next, storming);
    }

    contentBounds(): Rect | undefined {
        if (this.bounds === null) this.bounds = unionRects([...this.items.values()].map(boundsOf));
        return this.bounds;
    }

    findElement(elementId: string, near: () => Point): SceneId | undefined {
        const items = this.byElement.get(elementId);
        if (!items) return undefined;
        // Only a choice between nodes can depend on where the camera is.
        const nodes = items.filter((item) => item.type === 'node');
        return nodes.length <= 1 ? (nodes[0] ?? items[0])?.id : itemForElement(nodes, elementId, near())?.id;
    }

    elementNodes(elementId: string): readonly SceneId[] {
        return this.nodes.get(elementId) ?? [];
    }
}
