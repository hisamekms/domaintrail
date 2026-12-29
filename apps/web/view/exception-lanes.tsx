// The exceptions' lanes over a storming's canvas (ADR 0032 §11): a band behind each exception's own steps, and its
// label (the caption of the line into its lane) as a button that emphasizes it — or ends the emphasis when it is the
// one emphasized. Hovering a label deepens its band, so that what a press emphasizes shows first; the lane emphasized
// has its label filled and its band outlined. Drawn over the canvas from page coordinates with this page's camera;
// never printed nor exported.
import { memo, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { exceptionLanes, type FlowTimeline, type LaidOutGraph, type RenderGraph } from '@domaintrail/visualization';
import { useT } from '../i18n';
import type { DiagramCanvas } from './diagram';
import { sceneLayers, type Rect } from '../scene';
import { bandOutline, exceptionBands } from './exception-band';

/** A lane drawn: its band on the page, and the label boxes that name it. */
export interface DrawnLane {
    readonly exceptionId: string;
    readonly bands: readonly Rect[];
    readonly outline: string;
    readonly labels: readonly Rect[];
}

/**
 * The lanes of the exceptions drawn in `graph` (the drawing shown: its notes left out are not in it): each band round
 * its own notes drawn, each label the box of a line's caption naming it. None for a view without lanes.
 */
export function drawnLanes(graph: LaidOutGraph, render: RenderGraph, timelines: readonly FlowTimeline[], ghosts: readonly Rect[] = []): DrawnLane[] {
    const lanes = exceptionLanes(render, timelines);
    if (!lanes.size) return [];
    const notes = new Map<string, Rect>();
    for (const n of graph.nodes) {
        const l = graph.nodeLayout[n.id];
        if (l && !n.folded && n.kind !== 'esGroup' && n.kind !== 'esStage') notes.set(n.id, { x: l.x, y: l.y, w: l.width, h: l.height });
    }
    const members = new Map<string, readonly string[]>();
    for (const { id } of timelines) {
        const lane = lanes.get(id);
        if (lane) members.set(id, lane.notes);
    }
    const bands = exceptionBands(notes, members, ghosts);
    const edges = new Set(graph.edges.map((e) => e.id));
    const out: DrawnLane[] = [];
    for (const t of timelines) {
        const lane = lanes.get(t.id);
        if (!lane) continue;
        if (!lane.notes.some((id) => notes.has(id))) continue;
        const labels = lane.captions.flatMap((e) => {
            const l = edges.has(e) ? graph.edgeLayout[e]?.label : undefined;
            return l ? [{ x: l.x, y: l.y, w: l.width, h: l.height }] : [];
        });
        const pieces = bands.get(t.id)!;
        out.push({ exceptionId: t.id, bands: pieces, outline: bandOutline(pieces), labels });
    }
    return out;
}

/**
 * The exception a press on a label emphasizes: of the exceptions its caption names, the first — or, when one of them is
 * emphasized, the next (none after the last: the press ends the emphasis).
 */
export function pressedLabel(names: readonly string[], focus: string | undefined): string | undefined {
    const at = focus === undefined ? -1 : names.indexOf(focus);
    return at < 0 ? names[0] : names[at + 1];
}

/**
 * The element the bands are drawn in: inside the canvas's moving layer of the page (React Flow's viewport, which the
 * camera transforms), at the scene's band layer. Made once per canvas.
 */
function bandLayer(container: HTMLElement): HTMLElement | null {
    const viewport = container.querySelector<HTMLElement>('.react-flow__viewport');
    if (!viewport) return null;
    let layer = viewport.querySelector<HTMLElement>(':scope > .exception-lanes');
    if (!layer) {
        layer = document.createElement('div');
        layer.className = 'exception-lanes';
        layer.style.zIndex = String(sceneLayers(true).band);
        viewport.prepend(layer);
    }
    return layer;
}

/**
 * What a press of Escape on the canvas ends, while an exception is emphasized: the stickies' selection first, then (a
 * second Escape) the emphasis. A press on the canvas's empty space ends both.
 */
export const escapeEnds = (selected: number): 'selection' | 'emphasis' => (selected > 0 ? 'selection' : 'emphasis');

const zoomedLength = (length: number): string => `calc(${length}px * var(--exception-lane-zoom))`;

interface LaneActions {
    focus: string | undefined;
    /** The name of an exception, as its label reads. */
    name: (exceptionId: string) => string;
    onPress: (exceptionId: string | undefined) => void;
}

interface Caption {
    box: Rect;
    names: string[];
}

const BandHover = memo(function BandHover({ outline, hovered }: { outline: string; hovered: boolean }): ReactNode {
    return <path className={`exception-lane-hover${hovered ? ' hovered' : ''}`} d={outline} />;
});

const BandFocus = memo(function BandFocus({ outline }: { outline: string }): ReactNode {
    const clip = useId();
    return (
        <>
            <clipPath id={clip}>
                <path d={outline} />
            </clipPath>
            <path className="exception-lane-focus" d={outline} clipPath={`url(#${clip})`} />
        </>
    );
});

const LaneLabels = memo(function LaneLabels({
    canvas,
    captions,
    focus,
    name,
    onPress,
    onHover,
}: LaneActions & { canvas: DiagramCanvas; captions: ReadonlyMap<string, Caption>; onHover: (id: string | undefined) => void }): ReactNode {
    const t = useT();
    const labelLayer = useRef<HTMLDivElement>(null);
    useLayoutEffect(() => {
        const layer = labelLayer.current;
        if (!layer) return;
        return canvas.watch(() => {
            const { x, y } = canvas.pageToViewport({ x: 0, y: 0 });
            // Zoom changes box and font sizes in CSS, keeping the keyboard focus ring in viewport pixels.
            layer.style.cssText = `transform: translate(${x}px, ${y}px); --exception-lane-zoom: ${canvas.getZoom()}`;
        });
    }, [canvas]);
    return (
        <div className="exception-lane-labels">
            <div className="exception-lane-label-layer" ref={labelLayer}>
                {[...captions.entries()].map(([key, { box, names }]) => {
                    const on = focus !== undefined && names.includes(focus);
                    const label = names.map((n) => t.exceptionLayer.focused(name(n))).join(' / ');
                    return (
                        <button
                            key={key}
                            className={`exception-lane-label${on ? ' focus' : ''}`}
                            style={{ left: zoomedLength(box.x), top: zoomedLength(box.y), width: zoomedLength(box.w), height: zoomedLength(box.h) }}
                            aria-label={label}
                            aria-pressed={on}
                            onPointerEnter={() => onHover(on ? focus : names[0])}
                            onPointerLeave={() => onHover(undefined)}
                            onClick={() => onPress(pressedLabel(names, focus))}
                        >
                            {on && name(focus)}
                        </button>
                    );
                })}
            </div>
        </div>
    );
});

export const ExceptionLanes = memo(function ExceptionLanes({
    canvas,
    lanes,
    focus,
    name,
    onPress,
}: LaneActions & { canvas: DiagramCanvas | null; lanes: readonly DrawnLane[] }): ReactNode {
    const [hovered, setHovered] = useState<string | undefined>();
    const [layer, setLayer] = useState<HTMLElement | null>(null);
    const visible = lanes.length > 0;
    useLayoutEffect(() => {
        setLayer(canvas && visible ? bandLayer(canvas.container()) : null);
    }, [canvas, visible]);
    const { captions, paper, outlines } = useMemo(() => {
        // One button per caption. A caption that names several exceptions presses them in turn.
        const captions = new Map<string, Caption>();
        const outlines = new Map<string, string>();
        for (const lane of lanes) {
            outlines.set(lane.exceptionId, lane.outline);
            for (const box of lane.labels) {
                const key = `${box.x},${box.y}`;
                const caption = captions.get(key) ?? { box, names: [] };
                caption.names.push(lane.exceptionId);
                captions.set(key, caption);
            }
        }
        // The nonzero fill rule paints shared regions only once, even though each exception has its own outline.
        const paper = <path className="exception-lane-paper" d={[...outlines.values()].join('')} />;
        return { captions, paper, outlines };
    }, [lanes]);
    if (!canvas || !visible) return null;
    const outline = focus === undefined ? undefined : outlines.get(focus);
    return (
        <>
            {layer &&
                createPortal(
                    <svg className="exception-lane-shapes" width={1} height={1} aria-hidden>
                        {paper}
                        {[...outlines].map(([id, outline]) => (
                            <BandHover key={id} outline={outline} hovered={hovered === id} />
                        ))}
                        {outline && <BandFocus outline={outline} />}
                    </svg>,
                    layer,
                )}
            <LaneLabels canvas={canvas} captions={captions} focus={focus} name={name} onPress={onPress} onHover={setHovered} />
        </>
    );
});
