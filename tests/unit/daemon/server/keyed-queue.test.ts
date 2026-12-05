import { describe, expect, it, vi } from "vitest";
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

describe("keyed queue", () => {
	it("serializes tasks that share a key", { timeout: 5000 }, async () => {
		const queue = createKeyedQueue();
		const signal = new AbortController().signal;
		const order: string[] = [];
		const firstGate = deferred<void>();

		const first = queue.run("login:a", signal, async () => {
			order.push("first:start");
			await firstGate.promise;
			order.push("first:end");
		});
		const second = queue.run("login:a", signal, async () => {
			order.push("second:start");
		});

		await vi.waitFor(() => expect(order).toEqual(["first:start"]));
		firstGate.resolve();
		await Promise.all([first, second]);

		expect(order).toEqual(["first:start", "first:end", "second:start"]);
	});

	it("runs tasks with different keys concurrently", { timeout: 5000 }, async () => {
		const queue = createKeyedQueue();
		const signal = new AbortController().signal;
		const firstGate = deferred<void>();
		const order: string[] = [];

		const first = queue.run("login:a", signal, async () => {
			order.push("a:start");
			await firstGate.promise;
		});
		const second = queue.run("login:b", signal, async () => {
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

		const keyed = queue.run("login:a", new AbortController().signal, async () => {
			await gate.promise;
		});
		await queue.run(undefined, new AbortController().signal, async () => {
			order.push("unkeyed");
		});

		expect(order).toEqual(["unkeyed"]);
		gate.resolve();
		await keyed;
	});

	it("cancels a queued task on abort without running it", { timeout: 5000 }, async () => {
		const queue = createKeyedQueue();
		const gate = deferred<void>();
		const runner = new AbortController();
		const order: string[] = [];

		const first = queue.run("login:a", new AbortController().signal, async () => {
			order.push("first:start");
			await gate.promise;
			order.push("first:end");
		});
		const cancelled = queue.run("login:a", runner.signal, async () => {
			order.push("cancelled");
		});

		await vi.waitFor(() => expect(order).toEqual(["first:start"]));
		runner.abort();

		await expect(cancelled).rejects.toMatchObject({ code: "CLIENT_DISCONNECTED" });
		expect(order).toEqual(["first:start"]);

		// A request queued after the cancellation must wait for the still-running task.
		const next = queue.run("login:a", new AbortController().signal, async () => {
			order.push("next");
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(order).toEqual(["first:start"]);

		gate.resolve();
		await Promise.all([first, next]);
		expect(order).toEqual(["first:start", "first:end", "next"]);
	});

	it("does not run a task whose signal is already aborted", async () => {
		const queue = createKeyedQueue();
		const controller = new AbortController();
		controller.abort();
		const task = vi.fn().mockResolvedValue(undefined);

		await expect(queue.run("login:a", controller.signal, task)).rejects.toMatchObject({
			code: "CLIENT_DISCONNECTED",
		});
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
		const signal = new AbortController().signal;

		await queue.run("login:a", signal, async () => "first");

		const task = vi.fn().mockResolvedValue("second");
		await expect(queue.run("login:a", signal, task)).rejects.toBe(limitError);
		expect(task).not.toHaveBeenCalled();
		expect(checkCapacity).toHaveBeenCalledTimes(2);
	});

	it("holds the key until the task resolves", { timeout: 5000 }, async () => {
		const queue = createKeyedQueue();
		const signal = new AbortController().signal;
		let taskFinished = false;

		const first = queue.run("login:a", signal, async () => {
			await new Promise((resolve) => setTimeout(resolve, 20));
			taskFinished = true;
		});
		const second = queue.run("login:a", signal, async () => {
			expect(taskFinished).toBe(true);
		});

		await Promise.all([first, second]);
	});
});
