import { type ExecutionCancellation, ExecutionInterrupted } from "./execution-cancellation.js";

/** Serializes tasks that share a key while unrelated keys run concurrently. */
export interface KeyedQueue {
	/**
	 * Runs `task` after every earlier task with the same key has settled.
	 * Tasks with no key are executed immediately.
	 */
	run<T>(key: string | undefined, cancellation: ExecutionCancellation, task: () => Promise<T>): Promise<T>;
}

export interface KeyedQueueOptions {
	/** Re-checks resource capacity after dequeuing and before the task starts. */
	checkCapacity?: () => void;
}

/**
 * Waits for the previous task while honoring both cancellation channels.
 *
 * The previous task promise only settles when its cleanup has completed, so a
 * waiter never observes a released lock before the page is disposed.
 */
function waitForTurn(previous: Promise<void>, cancellation: ExecutionCancellation): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		const existing = cancellation.cause();
		if (existing) {
			reject(new ExecutionInterrupted({ kind: "cancelled", cancellation: existing }));
			return;
		}
		let done = false;
		const unsubscribe = cancellation.onCancel((cause) => {
			if (done) return;
			done = true;
			reject(new ExecutionInterrupted({ kind: "cancelled", cancellation: cause }));
		});
		previous.then(() => {
			if (done) return;
			done = true;
			unsubscribe();
			resolve();
		});
	});
}

/**
 * Creates a queue that serializes tasks per key.
 *
 * A cancelled waiter rejects with an internal interruption error without
 * running its task, and the lock is released so later requests are not
 * blocked.
 */
export function createKeyedQueue(options: KeyedQueueOptions = {}): KeyedQueue {
	const tails = new Map<string, Promise<void>>();

	return {
		async run(key, cancellation, task) {
			if (key === undefined) {
				return task();
			}
			const queuedCause = cancellation.cause();
			if (queuedCause) {
				throw new ExecutionInterrupted({ kind: "cancelled", cancellation: queuedCause });
			}

			const previous = tails.get(key) ?? Promise.resolve();
			let release = (): void => {};
			const done = new Promise<void>((resolve) => {
				release = resolve;
			});
			const current = previous.then(() => done);
			tails.set(key, current);
			current.then(() => {
				if (tails.get(key) === current) {
					tails.delete(key);
				}
			});

			try {
				await waitForTurn(previous, cancellation);
				const cause = cancellation.cause();
				if (cause) {
					throw new ExecutionInterrupted({ kind: "cancelled", cancellation: cause });
				}
				options.checkCapacity?.();
				return await task();
			} finally {
				// `current` is already chained to `previous`, so releasing early cannot
				// let later requests start before the preceding task settles.
				release();
			}
		},
	};
}
