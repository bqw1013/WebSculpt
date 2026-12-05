import type { Page } from "playwright-core";
import { createCommandError, type ManualLoginReason } from "../../../infra/command-error.js";

/** Why a `waitUntil` call finished without a truthy check result. */
export type WaitUntilReason = ManualLoginReason;

/** Outcome of a `waitUntil` call. */
export type WaitUntilResult<T> = { ok: true; value: T } | { ok: false; reason: WaitUntilReason };

/** Timings for one wait. Both must be finite positive numbers. */
export interface WaitUntilOptions {
	timeoutMs?: number;
	intervalMs?: number;
}

/** Polls `check` until it returns a truthy value or a termination event wins. */
export type WaitUntilFn = <T>(check: () => Promise<T>, options?: WaitUntilOptions) => Promise<WaitUntilResult<T>>;

/** Default wait timeout (2 minutes). */
export const DEFAULT_WAIT_TIMEOUT_MS = 120_000;
/** Default poll interval (1 second). */
export const DEFAULT_WAIT_INTERVAL_MS = 1_000;

function assertPositiveFinite(value: number, option: keyof WaitUntilOptions): void {
	if (!Number.isFinite(value) || value <= 0) {
		throw createCommandError(
			"COMMAND_EXECUTION_ERROR",
			`waitUntil option "${option}" must be a finite positive number`,
		);
	}
}

/**
 * Creates the `ctx.waitUntil` implementation bound to one page and signal.
 *
 * The first check runs immediately. Subsequent checks are single-flight: the
 * next one is scheduled only after the previous check settles. Timeout, page
 * close, and cancellation compete for a single terminal outcome; whichever
 * settles first wins, and all timers and listeners are removed.
 */
export function createWaitUntil(page: Page, signal: AbortSignal | undefined): WaitUntilFn {
	return async <T>(check: () => Promise<T>, options: WaitUntilOptions = {}): Promise<WaitUntilResult<T>> => {
		const timeoutMs = options.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
		const intervalMs = options.intervalMs ?? DEFAULT_WAIT_INTERVAL_MS;
		assertPositiveFinite(timeoutMs, "timeoutMs");
		assertPositiveFinite(intervalMs, "intervalMs");

		if (signal?.aborted) {
			return { ok: false, reason: "aborted" };
		}
		if (page.isClosed()) {
			return { ok: false, reason: "page_closed" };
		}

		return await new Promise<WaitUntilResult<T>>((resolve, reject) => {
			let settled = false;
			let deadline: NodeJS.Timeout | null = null;
			let poll: NodeJS.Timeout | null = null;

			const cleanup = (): void => {
				if (deadline) {
					clearTimeout(deadline);
					deadline = null;
				}
				if (poll) {
					clearTimeout(poll);
					poll = null;
				}
				signal?.removeEventListener("abort", onAbort);
				page.off("close", onPageClosed);
			};

			const finish = (result: WaitUntilResult<T>): void => {
				if (settled) return;
				settled = true;
				cleanup();
				resolve(result);
			};

			const fail = (error: unknown): void => {
				if (settled) return;
				settled = true;
				cleanup();
				reject(error);
			};

			const onAbort = (): void => finish({ ok: false, reason: "aborted" });
			const onPageClosed = (): void => finish({ ok: false, reason: "page_closed" });

			signal?.addEventListener("abort", onAbort, { once: true });
			page.on("close", onPageClosed);
			deadline = setTimeout(() => finish({ ok: false, reason: "timeout" }), timeoutMs);

			const tick = async (): Promise<void> => {
				if (settled) return;
				try {
					const value = await check();
					if (settled) return;
					if (value) {
						finish({ ok: true, value });
						return;
					}
					poll = setTimeout(() => void tick(), intervalMs);
				} catch (error) {
					fail(error);
				}
			};

			void tick();
		});
	};
}
