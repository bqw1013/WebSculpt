import { describe, expect, it, vi } from "vitest";
import {
	createExecutionCancellation,
	type ExecutionCancellation,
	ExecutionInterrupted,
} from "../../../../src/daemon/server/executor/execution-cancellation.js";
import { createKeyedQueue } from "../../../../src/daemon/server/executor/keyed-queue.js";

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function liveCancellation(): ExecutionCancellation {
	return createExecutionCancellation();
}

describe("keyed queue", () => {
	it("serializes tasks that share a key", { timeout: 5000 }, async () => {
		const queue = createKeyedQueue();
		const order: string[] = [];
		const firstGate = deferred<void>();

		const first = queue.run("auth-write:a", liveCancellation(), async () => {
			order.push("first:start");
			await firstGate.promise;
			order.push("first:end");
		});
		const second = queue.run("auth-write:a", liveCancellation(), async () => {
			order.push("second:start");
		});

		await vi.waitFor(() => expect(order).toEqual(["first:start"]));
		firstGate.resolve();
		await Promise.all([first, second]);

		expect(order).toEqual(["first:start", "first:end", "second:start"]);
	});

	it("runs tasks with different keys concurrently", { timeout: 5000 }, async () => {
		const queue = createKeyedQueue();
		const firstGate = deferred<void>();
		const order: string[] = [];

		const first = queue.run("auth-write:a", liveCancellation(), async () => {
			order.push("a:start");
			await firstGate.promise;
		});
		const second = queue.run("auth-write:b", liveCancellation(), async () => {
			order.push("b:start");
		});

		await second;
		expect(order).toEqual(["a:start", "b:start"]);
		firstGate.resolve();
		await first;
	});

	it("runs unkeyed tasks immediately", async () => {
		const queue = createKeyedQueue();
		const gate = deferred<void>();
		const order: string[] = [];

		const keyed = queue.run("auth-write:a", liveCancellation(), async () => {
			await gate.promise;
		});
		await queue.run(undefined, liveCancellation(), async () => {
			order.push("unkeyed");
		});

		expect(order).toEqual(["unkeyed"]);
		gate.resolve();
		await keyed;
	});

	it("cancels a queued task cooperatively without running it", { timeout: 5000 }, async () => {
		const queue = createKeyedQueue();
		const gate = deferred<void>();
		const cancellation = liveCancellation();
		const order: string[] = [];

		const first = queue.run("auth-write:a", liveCancellation(), async () => {
			order.push("first:start");
			await gate.promise;
			order.push("first:end");
		});
		const cancelled = queue.run("auth-write:a", cancellation, async () => {
			order.push("cancelled");
		});

		await vi.waitFor(() => expect(order).toEqual(["first:start"]));
		cancellation.markStage("queued");
		cancellation.cancel("cooperative");

		await expect(cancelled).rejects.toSatisfy(
			(error: unknown) =>
				error instanceof ExecutionInterrupted &&
				error.interruption.kind === "cancelled" &&
				error.interruption.cancellation.kind === "cooperative" &&
				error.interruption.cancellation.stage === "queued",
		);
		expect(order).toEqual(["first:start"]);

		// A request queued after the cancellation must wait for the still-running task.
		const next = queue.run("auth-write:a", liveCancellation(), async () => {
			order.push("next");
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(order).toEqual(["first:start"]);

		gate.resolve();
		await Promise.all([first, next]);
		expect(order).toEqual(["first:start", "first:end", "next"]);
	});

	it("cancels a queued task on disconnect with the disconnect kind", async () => {
		const queue = createKeyedQueue();
		const gate = deferred<void>();
		const cancellation = liveCancellation();

		const first = queue.run("auth-write:a", liveCancellation(), async () => {
			await gate.promise;
		});
		const cancelled = queue.run("auth-write:a", cancellation, async () => {
			throw new Error("must not run");
		});

		cancellation.cancel("disconnect");

		await expect(cancelled).rejects.toSatisfy(
			(error: unknown) =>
				error instanceof ExecutionInterrupted &&
				error.interruption.kind === "cancelled" &&
				error.interruption.cancellation.kind === "disconnect",
		);
		gate.resolve();
		await first;
	});

	it("does not run a task whose cancellation already happened", async () => {
		const queue = createKeyedQueue();
		const cancellation = liveCancellation();
		cancellation.cancel("cooperative");
		const task = vi.fn().mockResolvedValue(undefined);

		await expect(queue.run("auth-write:a", cancellation, task)).rejects.toBeInstanceOf(ExecutionInterrupted);
		expect(task).not.toHaveBeenCalled();
	});

	it("checks capacity after dequeuing and before running the task", { timeout: 5000 }, async () => {
		const limitError = new Error("page limit") as Error & { code: string };
		limitError.code = "DAEMON_PAGE_LIMIT";
		const checkCapacity = vi
			.fn<() => void>()
			.mockImplementationOnce(() => {})
			.mockImplementationOnce(() => {
				throw limitError;
			});
		const queue = createKeyedQueue({ checkCapacity });

		await queue.run("auth-write:a", liveCancellation(), async () => "first");

		const task = vi.fn().mockResolvedValue("second");
		await expect(queue.run("auth-write:a", liveCancellation(), task)).rejects.toBe(limitError);
		expect(task).not.toHaveBeenCalled();
		expect(checkCapacity).toHaveBeenCalledTimes(2);
	});

	it("holds the key until the task resolves", { timeout: 5000 }, async () => {
		const queue = createKeyedQueue();
		let taskFinished = false;

		const first = queue.run("auth-write:a", liveCancellation(), async () => {
			await new Promise((resolve) => setTimeout(resolve, 20));
			taskFinished = true;
		});
		const second = queue.run("auth-write:a", liveCancellation(), async () => {
			expect(taskFinished).toBe(true);
		});

		await Promise.all([first, second]);
	});
});
