import { EventEmitter } from "node:events";
import type { Page } from "playwright-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWaitUntil } from "../../../../src/daemon/server/executor/wait-until.js";

class FakePage extends EventEmitter {
	closed = false;

	isClosed(): boolean {
		return this.closed;
	}

	closePage(): void {
		this.closed = true;
		this.emit("close");
	}
}

function fakePage(): Page {
	return new FakePage() as unknown as Page;
}

describe("createWaitUntil", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("returns the first truthy result without scheduling another check", async () => {
		const page = fakePage();
		const waitUntil = createWaitUntil(page, undefined);
		const check = vi.fn().mockResolvedValue({ loggedIn: true });

		const result = await waitUntil(check);

		expect(result).toEqual({ ok: true, value: { loggedIn: true } });
		expect(check).toHaveBeenCalledTimes(1);
		expect(vi.getTimerCount()).toBe(0);
		expect(page.listenerCount("close")).toBe(0);
	});

	it("polls until a later check returns a truthy value", async () => {
		const page = fakePage();
		const waitUntil = createWaitUntil(page, undefined);
		const check = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(false).mockResolvedValueOnce("ready");

		const pending = waitUntil(check, { timeoutMs: 10_000, intervalMs: 500 });
		await vi.advanceTimersByTimeAsync(0);
		expect(check).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(500);
		expect(check).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(500);

		await expect(pending).resolves.toEqual({ ok: true, value: "ready" });
		expect(check).toHaveBeenCalledTimes(3);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("never starts a check while the previous one is still running", async () => {
		const page = fakePage();
		const waitUntil = createWaitUntil(page, undefined);
		let resolveFirst: ((value: unknown) => void) | undefined;
		const check = vi
			.fn()
			.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						resolveFirst = resolve;
					}),
			)
			.mockResolvedValueOnce("ready");

		const pending = waitUntil(check, { timeoutMs: 10_000, intervalMs: 100 });
		await vi.advanceTimersByTimeAsync(250);
		expect(check).toHaveBeenCalledTimes(1);

		resolveFirst?.(false);
		await vi.advanceTimersByTimeAsync(100);
		expect(check).toHaveBeenCalledTimes(2);
		await expect(pending).resolves.toEqual({ ok: true, value: "ready" });
	});

	it("returns timeout after the configured budget", async () => {
		const page = fakePage();
		const waitUntil = createWaitUntil(page, undefined);
		const check = vi.fn().mockResolvedValue(null);

		const pending = waitUntil(check, { timeoutMs: 2_000, intervalMs: 500 });
		await vi.advanceTimersByTimeAsync(2_000);

		await expect(pending).resolves.toEqual({ ok: false, reason: "timeout" });
		expect(vi.getTimerCount()).toBe(0);
		expect(page.listenerCount("close")).toBe(0);
	});

	it("returns aborted without a first check when already cancelled", async () => {
		const page = fakePage();
		const controller = new AbortController();
		controller.abort();
		const check = vi.fn();

		await expect(createWaitUntil(page, controller.signal)(check)).resolves.toEqual({
			ok: false,
			reason: "aborted",
		});
		expect(check).not.toHaveBeenCalled();
	});

	it("returns aborted when cancellation arrives during the wait", async () => {
		const page = fakePage();
		const controller = new AbortController();
		const check = vi.fn().mockResolvedValue(null);

		const pending = createWaitUntil(page, controller.signal)(check, { timeoutMs: 10_000, intervalMs: 100 });
		await vi.advanceTimersByTimeAsync(100);
		controller.abort();

		await expect(pending).resolves.toEqual({ ok: false, reason: "aborted" });
		expect(vi.getTimerCount()).toBe(0);
		expect(page.listenerCount("close")).toBe(0);
	});

	it("returns page_closed without a first check when the page is already closed", async () => {
		const page = fakePage();
		(page as unknown as FakePage).closed = true;
		const check = vi.fn();

		await expect(createWaitUntil(page, undefined)(check)).resolves.toEqual({
			ok: false,
			reason: "page_closed",
		});
		expect(check).not.toHaveBeenCalled();
	});

	it("returns page_closed when the page closes during the wait", async () => {
		const page = fakePage();
		const waitUntil = createWaitUntil(page, undefined);
		const check = vi.fn().mockResolvedValue(null);

		const pending = waitUntil(check, { timeoutMs: 10_000, intervalMs: 100 });
		await vi.advanceTimersByTimeAsync(100);
		(page as unknown as FakePage).closePage();

		await expect(pending).resolves.toEqual({ ok: false, reason: "page_closed" });
		expect(vi.getTimerCount()).toBe(0);
		expect(page.listenerCount("close")).toBe(0);
	});

	it("propagates a check error instead of reporting timeout", async () => {
		const page = fakePage();
		const waitUntil = createWaitUntil(page, undefined);
		const failure = new Error("status endpoint failed");
		const check = vi.fn().mockRejectedValue(failure);

		await expect(waitUntil(check)).rejects.toBe(failure);
		expect(vi.getTimerCount()).toBe(0);
		expect(page.listenerCount("close")).toBe(0);
	});

	it.each([
		["timeoutMs", { timeoutMs: 0 }],
		["timeoutMs", { timeoutMs: -1 }],
		["timeoutMs", { timeoutMs: Number.POSITIVE_INFINITY }],
		["intervalMs", { intervalMs: 0 }],
		["intervalMs", { intervalMs: Number.NaN }],
	])("rejects invalid %s before starting a check", async (_option, options) => {
		const page = fakePage();
		const check = vi.fn();

		await expect(createWaitUntil(page, undefined)(check, options)).rejects.toMatchObject({
			code: "COMMAND_EXECUTION_ERROR",
		});
		expect(check).not.toHaveBeenCalled();
	});
});
