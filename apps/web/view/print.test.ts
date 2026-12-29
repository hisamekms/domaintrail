// Printing (view/print.tsx): what the page prints, when the 印刷 action prints, and the sheet a diagram is printed on.
import { describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { LaidOutGraph } from '@domaintrail/visualization';
import type { SceneNode } from '../scene';
import { PRINT_WAIT_MS, printKind, readyToPrint, SheetBox, sheetBounds } from './print';

const graph = (id: string, signature: string, extra: Partial<LaidOutGraph> = {}): LaidOutGraph => ({
    id,
    nodes: [],
    edges: [],
    nodeLayout: { a: { x: 10, y: 20, width: 100, height: 50 } },
    edgeLayout: {
        e: {
            points: [
                { x: 0, y: 0 },
                { x: 200, y: 0 },
            ],
        },
    },
    signature,
    ...extra,
});

describe('printing', () => {
    test('a canvas view prints its diagram on a sheet; the catalog prints the page', () => {
        expect(printKind(true)).toBe('diagram');
        expect(printKind(false)).toBe('page');
    });

    test('the 印刷 action waits for the compact layout, but not for ever, nor for a view without a diagram', () => {
        expect(readyToPrint(graph('structure', 's'), 0)).toBe(false);
        expect(readyToPrint(undefined, 100)).toBe(false);
        expect(readyToPrint(graph('structure', 's', { spacing: 'compact' }), 0)).toBe(true);
        expect(readyToPrint(null, 0)).toBe(true);
        expect(readyToPrint(graph('structure', 's'), PRINT_WAIT_MS)).toBe(true);
    });

    test('the sheet shows everything the diagram draws, edge routes included, with a margin', () => {
        const b = sheetBounds(graph('structure', 's'));
        expect(b.x).toBeLessThan(0);
        expect(b.y).toBeLessThan(0);
        expect(b.x + b.w).toBeGreaterThan(200);
        expect(b.y + b.h).toBeGreaterThan(70);
    });

    test('the printed storming backs faded notes with opaque paper outside the fading', () => {
        const note: SceneNode = {
            type: 'node',
            id: 'n:Done',
            elementId: 'Done',
            x: 10,
            y: 20,
            props: {
                kind: 'esEvent',
                label: 'Done',
                stereotype: '',
                w: 100,
                h: 50,
                scale: 1,
                rows: [],
                compartment: 0,
                change: 'none',
                badge: '',
                diag: 'none',
            },
        };
        const ghost: SceneNode = { ...note, ghost: true, props: { ...note.props, change: 'removed' } };
        const dimmed: SceneNode = { ...note, props: { ...note.props, dimmed: true } };
        const modelGhost: SceneNode = { ...ghost, props: { ...ghost.props, kind: 'state' } };
        const origin = { x: 0, y: 0, w: 200, h: 100 };
        const print = (item: SceneNode, storming: boolean) => renderToStaticMarkup(createElement(SheetBox, { item, origin, storming }));

        expect(print(ghost, true)).toMatch(/^<div class="print-box diagram-ghost diagram-note-paper"[^>]*><div class="dn dn-esEvent dn-change-removed/);
        expect(print(dimmed, true)).toStartWith('<div class="print-box diagram-note-paper diagram-dimmed-note"');
        expect(print(note, true)).not.toContain('diagram-note-paper');
        expect(print(modelGhost, false)).not.toContain('diagram-note-paper');
    });
});
