import type { Page } from "playwright-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closePageBounded, createCommandLifecycle } from "../../../../src/daemon/server/executor/command-lifecycle.js";
import {
	createExecutionCancellation,
	ExecutionInterrupted,
} from "../../../../src/daemon/server/executor/execution-cancellation.js";

function fakePage(overrides: Partial<Page> = {}): Page {
	return {
		isClosed: vi.fn().mockReturnValue(false),
		close: vi.fn().mockResolvedValue(undefined),
		...overrides,
	} as unknown as Page;
}

describe("command lifecycle", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("resolves a task result", async () => {
		const cancellation = createExecutionCancellation();
		const lifecycle = createCommandLifecycle({ cancellation, timeoutMs: 60_000 });

		await expect(lifecycle.run(async () => "value")).resolves.toBe("value");
		lifecycle.finish();
	});

	it("propagates a task error unchanged", async () => {
		const cancellation = createExecutionCancellation();
		const lifecycle = createCommandLifecycle({ cancellation, timeoutMs: 60_000 });
		const failure = new Error("handler failed");

		await expect(
			lifecycle.run(async () => {
				throw failure;
			}),
		).rejects.toBe(failure);
		lifecycle.finish();
	});

	it("interrupts a running task on cancellation and records the active stage", async () => {
		const cancellation = createExecutionCancellation();
		const lifecycle = createCommandLifecycle({ cancellation, timeoutMs: 60_000 });
		lifecycle.markStage("handler");

		const pending = lifecycle.run(() => new Promise(() => {}));
		cancellation.cancel("cooperative");

		await expect(pending).rejects.toSatisfy(
			(error: unknown) =>
				error instanceof ExecutionInterrupted &&
				error.interruption.kind === "cancelled" &&
				error.interruption.cancellation.kind === "cooperative" &&
				error.interruption.cancellation.stage === "handler",
		);
		lifecycle.finish();
	});

	it("does not start a task after cancellation", async () => {
		const cancellation = createExecutionCancellation();
		cancellation.cancel("disconnect");
		const lifecycle = createCommandLifecycle({ cancellation, timeoutMs: 60_000 });
		const task = vi.fn();

		await expect(lifecycle.run(task)).rejects.toBeInstanceOf(ExecutionInterrupted);
		expect(task).not.toHaveBeenCalled();
		lifecycle.finish();
	});

	it("reports whether the run was interrupted", async () => {
		const cancellation = createExecutionCancellation();
		const lifecycle = createCommandLifecycle({ cancellation, timeoutMs: 60_000 });
		expect(lifecycle.isInterrupted()).toBe(false);

		const pending = lifecycle.run(() => new Promise(() => {}));
		cancellation.cancel("cooperative");
		await expect(pending).rejects.toBeInstanceOf(ExecutionInterrupted);

		expect(lifecycle.isInterrupted()).toBe(true);
		lifecycle.finish();
	});

	it("interrupts a running task when the execution deadline expires", async () => {
		const cancellation = createExecutionCancellation();
		const lifecycle = createCommandLifecycle({ cancellation, timeoutMs: 20 });

		await expect(lifecycle.run(() => new Promise(() => {}))).rejects.toSatisfy(
			(error: unknown) => error instanceof ExecutionInterrupted && error.interruption.kind === "timeout",
		);
		lifecycle.finish();
	});

	it("reports a task value that resolves after the race already ended", async () => {
		const cancellation = createExecutionCancellation();
		const lifecycle = createCommandLifecycle({ cancellation, timeoutMs: 60_000 });
		const onLateResolve = vi.fn();
		let resolveTask: ((value: string) => void) | undefined;

		const pending = lifecycle.run(
			() =>
				new Promise<string>((resolve) => {
					resolveTask = resolve;
				}),
			onLateResolve,
		);
		cancellation.cancel("cooperative");
		await expect(pending).rejects.toBeInstanceOf(ExecutionInterrupted);

		resolveTask?.("late page");
		await vi.waitFor(() => expect(onLateResolve).toHaveBeenCalledWith("late page"));
		lifecycle.finish();
	});

	it("clears its deadline when finished", () => {
		vi.useFakeTimers();
		const cancellation = createExecutionCancellation();
		const lifecycle = createCommandLifecycle({ cancellation, timeoutMs: 60_000 });
		expect(vi.getTimerCount()).toBe(1);

		lifecycle.finish();

		expect(vi.getTimerCount()).toBe(0);
	});
});

describe("closePageBounded", () => {
	it("returns null for an already closed page without calling close", async () => {
		const page = fakePage({ isClosed: vi.fn().mockReturnValue(true) });

		await expect(closePageBounded(page, 1000)).resolves.toBeNull();
		expect(page.close).not.toHaveBeenCalled();
	});

	it("returns null when the page closes", async () => {
		const page = fakePage();

		await expect(closePageBounded(page, 1000)).resolves.toBeNull();
	});

	it("returns the close rejection", async () => {
		const page = fakePage({ close: vi.fn().mockRejectedValue(new Error("close failed")) });

		const error = await closePageBounded(page, 1000);
		expect(error?.message).toBe("close failed");
	});

	it("reports a timeout when no cleanup time remains", async () => {
		const page = fakePage();

		const error = await closePageBounded(page, 0);

		expect(error?.message).toContain("Timed out");
		expect(page.close).toHaveBeenCalled();
	});

	it("returns a timeout error when closing hangs", { timeout: 5000 }, async () => {
		const page = fakePage({ close: vi.fn().mockReturnValue(new Promise(() => {})) });

		const startedAt = Date.now();
		const error = await closePageBounded(page, 50);

		expect(error?.message).toContain("Timed out");
		expect(Date.now() - startedAt).toBeLessThan(1000);
	});
});
