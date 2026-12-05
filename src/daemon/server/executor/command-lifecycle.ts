import type { Page } from "playwright-core";
import { type ExecutionCancellation, ExecutionInterrupted, type ExecutionStage } from "./execution-cancellation.js";

/** Default upper bound for closing a page during cleanup. */
export const DEFAULT_CLOSE_TIMEOUT_MS = 5_000;

/** Bounded lifecycle helper for one run. */
export interface CommandLifecycle {
	/** Records the stage used if cancellation fires next. */
	markStage(stage: ExecutionStage): void;
	/** True once cancellation or the deadline has interrupted the run. */
	isInterrupted(): boolean;
	/**
	 * Runs one async step, racing it against cancellation and the execution
	 * deadline. `onLateResolve` observes a value produced after the race ended.
	 */
	run<T>(task: () => Promise<T>, onLateResolve?: (value: T) => void): Promise<T>;
	/** Closes a page within the remaining bounded cleanup time. */
	closePage(page: Page): Promise<Error | null>;
	/** Removes listeners and clears the deadline. Call after cleanup completes. */
	finish(): void;
}

/** Inputs for {@link createCommandLifecycle}. */
export interface CommandLifecycleOptions {
	cancellation: ExecutionCancellation;
	/** Total execution budget. */
	timeoutMs: number;
	closeTimeoutMs?: number;
}

function toError(value: unknown): Error {
	return value instanceof Error ? value : new Error(String(value));
}

/**
 * Closes a page, waiting at most `timeoutMs`.
 *
 * Returns a cleanup error when the close rejects or exceeds the bound. The
 * close promise is always observed so a late rejection cannot surface as an
 * unhandled rejection.
 */
export async function closePageBounded(page: Page, timeoutMs: number): Promise<Error | null> {
	if (page.isClosed()) {
		return null;
	}
	const closing = page.close();
	closing.catch(() => {});
	if (timeoutMs <= 0) {
		// No time remains to observe the close, so it cannot be reported as a
		// successful cleanup.
		return new Error("Timed out closing the command page");
	}
	return await new Promise<Error | null>((resolve) => {
		const timer = setTimeout(() => resolve(new Error("Timed out closing the command page")), timeoutMs);
		closing.then(
			() => {
				clearTimeout(timer);
				resolve(null);
			},
			(error: unknown) => {
				clearTimeout(timer);
				resolve(toError(error));
			},
		);
	});
}

/**
 * Creates the deadline and cancellation tracker for one command execution.
 *
 * Browser attachment, page acquisition, module loading, handler execution, and
 * bounded cleanup share one budget. Cancellation listeners stay armed until
 * {@link finish}.
 */
export function createCommandLifecycle(options: CommandLifecycleOptions): CommandLifecycle {
	const { cancellation } = options;
	const deadlineAt = Date.now() + options.timeoutMs;
	const closeTimeoutMs = options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
	let interruption: ExecutionInterrupted | null = null;

	let rejectTermination: (error: ExecutionInterrupted) => void = () => {};
	const termination = new Promise<never>((_resolve, reject) => {
		rejectTermination = reject;
	});
	// Observe the rejection so a termination with no in-flight run cannot
	// surface as an unhandled rejection.
	termination.catch(() => {});

	const stopCancellation = cancellation.onCancel((cause) => {
		if (interruption) return;
		interruption = new ExecutionInterrupted({ kind: "cancelled", cancellation: cause });
		rejectTermination(interruption);
	});
	const deadlineTimer = setTimeout(() => {
		if (interruption) return;
		interruption = new ExecutionInterrupted({ kind: "timeout" });
		rejectTermination(interruption);
	}, options.timeoutMs);

	return {
		markStage(stage) {
			cancellation.markStage(stage);
		},

		isInterrupted: () => interruption !== null,

		async run<T>(task: () => Promise<T>, onLateResolve?: (value: T) => void): Promise<T> {
			if (interruption) {
				throw interruption;
			}
			const promise = task();
			return await new Promise<T>((resolve, reject) => {
				let settled = false;
				promise.then(
					(value) => {
						if (settled) {
							onLateResolve?.(value);
							return;
						}
						settled = true;
						resolve(value);
					},
					(error: unknown) => {
						if (settled) return;
						settled = true;
						reject(error);
					},
				);
				termination.catch((error: ExecutionInterrupted) => {
					if (settled) return;
					settled = true;
					reject(error);
				});
			});
		},

		async closePage(page) {
			const remaining = Math.max(deadlineAt - Date.now(), 0);
			return await closePageBounded(page, Math.min(closeTimeoutMs, remaining));
		},

		finish() {
			clearTimeout(deadlineTimer);
			stopCancellation();
			cancellation.markStage("settled");
		},
	};
}
