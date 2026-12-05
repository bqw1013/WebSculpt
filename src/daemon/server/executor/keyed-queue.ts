import { createCommandError } from "../../../infra/command-error.js";

/** Serializes tasks that share a key while unrelated keys run concurrently. */
export interface KeyedQueue {
	/**
	 * Runs `task` after every earlier task with the same key has settled.
	 * Tasks with no key are executed immediately.
	 */
	run<T>(key: string | undefined, signal: AbortSignal, task: () => Promise<T>): Promise<T>;
}

export interface KeyedQueueOptions {
	/** Re-checks resource capacity after dequeuing and before the task starts. */
	checkCapacity?: () => void;
}

function clientDisconnectedError(): Error {
	return createCommandError("CLIENT_DISCONNECTED", "Client disconnected before command completed");
}

/**
 * Waits for the previous task while honoring cancellation.
 *
 * The previous task promise only settles when its cleanup has completed, so a
 * waiter never observes a released lock before the page is disposed.
 */
function waitForTurn(previous: Promise<void>, signal: AbortSignal): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		if (signal.aborted) {
			reject(clientDisconnectedError());
			return;
		}
		const onAbort = () => reject(clientDisconnectedError());
		signal.addEventListener("abort", onAbort, { once: true });
		previous.then(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		});
	});
}

/**
 * Creates a queue that serializes tasks per key.
 *
 * Cancelled waiters reject with `CLIENT_DISCONNECTED` without running their
 * task, and the lock is released so later requests are not blocked.
 */
export function createKeyedQueue(options: KeyedQueueOptions = {}): KeyedQueue {
	const tails = new Map<string, Promise<void>>();

	return {
		async run(key, signal, task) {
			if (key === undefined) {
				return task();
			}
			if (signal.aborted) {
				throw clientDisconnectedError();
			}

			const previous = tails.get(key) ?? Promise.resolve();
			let release = (): void => {};
			const done = new Promise<void>((resolve) => {
				release = resolve;
			});
			// The tail resolves only after both the previous task and this one
			// settle, so a cancelled waiter never unblocks later requests before
			// the task it was queued behind has finished.
			const current = previous.then(() => done);
			tails.set(key, current);
			current.then(() => {
				if (tails.get(key) === current) {
					tails.delete(key);
				}
			});

			try {
				await waitForTurn(previous, signal);
				if (signal.aborted) {
					throw clientDisconnectedError();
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
