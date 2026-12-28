interface Subscription<Key> {
    readonly order: number;
    readonly effect: () => void;
    readonly reads: Set<Key>;
    active: boolean;
}

/** Tracks the canvas inputs an effect reads synchronously, afresh on every run. */
export class CanvasWatch<Key> {
    private readonly readers = new Map<Key, Set<Subscription<Key>>>();
    private pending = new Set<Subscription<Key>>();
    private current: Subscription<Key> | undefined;
    private queued = false;
    private order = 0;

    constructor(private readonly prepareFlush: () => () => void) {}

    read(key: Key): void {
        if (!this.current?.active || this.current.reads.has(key)) return;
        this.current.reads.add(key);
        const readers = this.readers.get(key) ?? new Set();
        readers.add(this.current);
        this.readers.set(key, readers);
    }

    hasReaders(key: Key): boolean {
        return this.readers.has(key);
    }

    invalidate(key: Key): void {
        const readers = this.readers.get(key);
        if (!readers) return;
        for (const subscription of readers) this.pending.add(subscription);
        this.schedule();
    }

    /** Batches invalidations and gives the canvas a chance to check screen geometry before running effects. */
    schedule(): void {
        if (this.queued) return;
        this.queued = true;
        queueMicrotask(() => {
            const finish = this.prepareFlush();
            const pending = this.pending;
            this.pending = new Set();
            this.queued = false;
            try {
                for (const subscription of [...pending].sort((a, b) => a.order - b.order)) {
                    if (!subscription.active) continue;
                    // A preceding effect may have changed another input that this run will already see.
                    this.pending.delete(subscription);
                    this.run(subscription);
                }
            } finally {
                finish();
            }
        });
    }

    watch(effect: () => void): () => void {
        const subscription: Subscription<Key> = { order: this.order++, effect, reads: new Set(), active: true };
        const stop = (): void => {
            subscription.active = false;
            this.forget(subscription);
            this.pending.delete(subscription);
        };
        try {
            this.run(subscription);
        } catch (error) {
            stop();
            throw error;
        }
        return stop;
    }

    private forget(subscription: Subscription<Key>): void {
        for (const key of subscription.reads) {
            const readers = this.readers.get(key);
            readers?.delete(subscription);
            if (readers?.size === 0) this.readers.delete(key);
        }
        subscription.reads.clear();
    }

    private run(subscription: Subscription<Key>): void {
        this.forget(subscription);
        const previous = this.current;
        this.current = subscription;
        try {
            subscription.effect();
        } finally {
            this.current = previous?.active ? previous : undefined;
        }
    }
}
