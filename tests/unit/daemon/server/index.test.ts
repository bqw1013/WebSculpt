import type { Server } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	unlink: vi.fn<(path: string) => Promise<void>>(),
	unlinkSync: vi.fn<(path: string) => void>(),
	stopMemoryMonitoring: vi.fn<() => void>(),
	flushMetrics: vi.fn<(reason: string) => Promise<void>>(),
	logEvent: vi.fn<(level: string, event: string, fields?: Record<string, unknown>) => void>(),
	closeLogger: vi.fn<() => void>(),
	getDaemonStateDir: vi.fn<() => string>(),
}));

vi.mock("node:fs", () => ({
	unlinkSync: mocks.unlinkSync,
}));

vi.mock("node:fs/promises", () => ({
	unlink: mocks.unlink,
}));

vi.mock("../../../../src/daemon/shared/paths.js", () => ({
	getDaemonStateDir: mocks.getDaemonStateDir,
}));

vi.mock("../../../../src/daemon/server/executor/memory-monitor.js", () => ({
	stopMemoryMonitoring: mocks.stopMemoryMonitoring,
}));

vi.mock("../../../../src/daemon/server/observability/logger.js", () => ({
	closeLogger: mocks.closeLogger,
	logEvent: mocks.logEvent,
}));

vi.mock("../../../../src/daemon/server/observability/metrics.js", () => ({
	flushMetrics: mocks.flushMetrics,
}));

import type { BrowserManager } from "../../../../src/daemon/server/executor/browser-manager.js";
import { createGracefulShutdown } from "../../../../src/daemon/server/graceful-shutdown.js";

function createFakeBrowserManager(overrides: Partial<BrowserManager> = {}): BrowserManager {
	return {
		getBrowser: vi.fn<BrowserManager["getBrowser"]>(),
		isConnected: vi.fn<BrowserManager["isConnected"]>(),
		isLazy: vi.fn<BrowserManager["isLazy"]>(),
		getOpenPageCount: vi.fn<BrowserManager["getOpenPageCount"]>(),
		acquirePage: vi.fn<BrowserManager["acquirePage"]>(),
		releasePage: vi.fn<BrowserManager["releasePage"]>(),
		withBrowser: vi.fn<BrowserManager["withBrowser"]>(),
		drainPagePool: vi.fn<BrowserManager["drainPagePool"]>(),
		closeBrowser: vi.fn<BrowserManager["closeBrowser"]>().mockResolvedValue(undefined),
		...overrides,
	};
}

function createFakeServer() {
	let closeCallback: ((error?: Error) => void) | undefined;
	const close = vi.fn((callback?: (error?: Error) => void) => {
		closeCallback = callback;
	});
	const server = { close } as unknown as Pick<Server, "close">;
	return {
		close,
		server,
		triggerClose(error?: Error) {
			const callback = closeCallback;
			closeCallback = undefined;
			callback?.(error);
		},
	};
}

function createShutdownController() {
	const closeBrowser = vi.fn<BrowserManager["closeBrowser"]>().mockResolvedValue(undefined);
	const browserManager = createFakeBrowserManager({ closeBrowser });
	const fakeServer = createFakeServer();
	const controller = createGracefulShutdown({
		browserManager,
		getServer: () => fakeServer.server,
	});
	return { browserManager, closeBrowser, controller, ...fakeServer };
}

describe("daemon graceful shutdown", () => {
	let exitSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		vi.resetAllMocks();
		vi.useFakeTimers();
		mocks.getDaemonStateDir.mockReturnValue("/tmp/.websculpt");
		mocks.unlink.mockResolvedValue(undefined);
		mocks.unlinkSync.mockImplementation(() => {});
		mocks.flushMetrics.mockResolvedValue(undefined);
		exitSpy = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
	});

	afterEach(() => {
		vi.clearAllTimers();
		vi.useRealTimers();
		exitSpy.mockRestore();
	});

	const expectedStatePath = join("/tmp/.websculpt", "daemon.json");

	it("deletes daemon.json, closes the browser, and exits after the server callback", async () => {
		const { controller, closeBrowser, triggerClose } = createShutdownController();

		await controller.shutdown();

		expect(mocks.stopMemoryMonitoring).toHaveBeenCalledTimes(1);
		expect(mocks.flushMetrics).toHaveBeenCalledWith("stop");
		expect(mocks.unlink).toHaveBeenCalledWith(expectedStatePath);
		expect(closeBrowser).toHaveBeenCalledTimes(1);
		expect(mocks.closeLogger).toHaveBeenCalledTimes(1);
		expect(exitSpy).not.toHaveBeenCalled();

		triggerClose();
		expect(exitSpy).toHaveBeenCalledTimes(1);
		expect(exitSpy).toHaveBeenCalledWith(0);
	});

	it("deletes daemon.json even when closeBrowser throws", async () => {
		const { controller, closeBrowser, triggerClose } = createShutdownController();
		closeBrowser.mockRejectedValueOnce(new Error("browser crash"));

		await controller.shutdown();

		expect(closeBrowser).toHaveBeenCalledTimes(1);
		expect(mocks.unlink).toHaveBeenCalledWith(expectedStatePath);

		triggerClose();
		expect(exitSpy).toHaveBeenCalledWith(0);
	});

	it("deletes daemon.json even when server.close throws", async () => {
		const { controller, close } = createShutdownController();
		close.mockImplementationOnce(() => {
			throw new Error("server close error");
		});

		await controller.shutdown();

		expect(close).toHaveBeenCalledTimes(1);
		expect(mocks.unlink).toHaveBeenCalledWith(expectedStatePath);
		expect(mocks.closeLogger).toHaveBeenCalledTimes(1);
		expect(exitSpy).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(5000);
		expect(exitSpy).toHaveBeenCalledWith(0);
	});

	it("force-exits after 5 seconds when the server.close callback never fires", async () => {
		const { controller } = createShutdownController();

		await controller.shutdown();
		expect(exitSpy).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(4999);
		expect(exitSpy).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(1);
		expect(exitSpy).toHaveBeenCalledWith(0);
	});

	it("ignores repeated and concurrent shutdown calls while shutdown is in progress", async () => {
		const { controller, closeBrowser, close, triggerClose } = createShutdownController();
		let resolveFlush: (() => void) | undefined;
		mocks.flushMetrics.mockReturnValueOnce(
			new Promise<void>((resolve) => {
				resolveFlush = resolve;
			}),
		);

		const first = controller.shutdown();
		const second = controller.shutdown();
		const third = controller.shutdown();

		expect(mocks.stopMemoryMonitoring).toHaveBeenCalledTimes(1);
		expect(mocks.flushMetrics).toHaveBeenCalledTimes(1);

		resolveFlush?.();
		await Promise.all([first, second, third]);

		expect(closeBrowser).toHaveBeenCalledTimes(1);
		expect(mocks.unlink).toHaveBeenCalledTimes(1);
		expect(close).toHaveBeenCalledTimes(1);

		triggerClose();
		expect(exitSpy).toHaveBeenCalledTimes(1);
	});

	it("ignores emergencyShutdown while graceful shutdown is in progress", async () => {
		const { controller } = createShutdownController();
		let resolveFlush: (() => void) | undefined;
		mocks.flushMetrics.mockReturnValueOnce(
			new Promise<void>((resolve) => {
				resolveFlush = resolve;
			}),
		);

		const shutdown = controller.shutdown();
		controller.emergencyShutdown();

		expect(mocks.unlinkSync).not.toHaveBeenCalled();
		expect(mocks.logEvent).not.toHaveBeenCalledWith("ERROR", "daemon_shutdown", {
			reason: "memory_emergency",
		});
		expect(exitSpy).not.toHaveBeenCalledWith(1);

		resolveFlush?.();
		await shutdown;
		expect(exitSpy).not.toHaveBeenCalledWith(1);
	});

	it("ignores graceful shutdown after emergencyShutdown has started", async () => {
		const { controller, closeBrowser, close } = createShutdownController();

		controller.emergencyShutdown();

		expect(mocks.unlinkSync).toHaveBeenCalledWith(expectedStatePath);
		expect(mocks.logEvent).toHaveBeenCalledWith("ERROR", "daemon_shutdown", {
			reason: "memory_emergency",
		});
		expect(exitSpy).toHaveBeenCalledTimes(1);
		expect(exitSpy).toHaveBeenCalledWith(1);

		await controller.shutdown();

		expect(mocks.flushMetrics).not.toHaveBeenCalled();
		expect(mocks.unlink).not.toHaveBeenCalled();
		expect(closeBrowser).not.toHaveBeenCalled();
		expect(close).not.toHaveBeenCalled();
	});
});
