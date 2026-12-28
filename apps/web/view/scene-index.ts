import { itemForElement, sceneItems, unionRects, type Point, type Rect, type Scene, type SceneId, type SceneItem } from '../scene';

/** An item's bounds on the page: a box's, or an edge's route's. */
export function boundsOf(item: SceneItem): Rect {
    if (item.type !== 'edge') return { x: item.x, y: item.y, w: item.props.w, h: item.props.h };
    const xs = item.props.points.map((p) => p.x);
    const ys = item.props.points.map((p) => p.y);
    const [x0, y0] = [Math.min(...xs), Math.min(...ys)];
    return { x: item.x + x0, y: item.y + y0, w: Math.max(...xs) - x0, h: Math.max(...ys) - y0 };
}

/** The scene's stacking order, with lookups restricted to the items that draw the requested element. */
export class SceneIndex {
    readonly items: ReadonlyMap<SceneId, SceneItem>;
    private readonly byElement = new Map<string, SceneItem[]>();
    private readonly nodes = new Map<string, SceneId[]>();
    private bounds: Rect | undefined | null = null;

    constructor(scene?: Scene) {
        this.items = new Map(scene && sceneItems(scene).map((item) => [item.id, item]));
        for (const item of this.items.values()) {
            const items = this.byElement.get(item.elementId) ?? [];
            items.push(item);
            this.byElement.set(item.elementId, items);
            if (item.type === 'node' && !item.ghost) {
                const nodes = this.nodes.get(item.elementId) ?? [];
                nodes.push(item.id);
                this.nodes.set(item.elementId, nodes);
            }
        }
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
