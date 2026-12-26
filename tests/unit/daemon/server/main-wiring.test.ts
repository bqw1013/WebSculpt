import type { Server } from "node:net";
import type { Browser } from "playwright-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DAEMON_LIMITS } from "../../../../src/daemon/server/config/limits.js";
import type { BrowserManager } from "../../../../src/daemon/server/executor/browser-manager.js";
import type { SocketServerOptions } from "../../../../src/daemon/server/executor/socket-server.js";
import type {
	GracefulShutdownController,
	GracefulShutdownOptions,
} from "../../../../src/daemon/server/graceful-shutdown.js";

const mocks = vi.hoisted(() => ({
	mkdir: vi.fn<(path: string, options?: { recursive?: boolean }) => Promise<void>>(),
	unlink: vi.fn<(path: string) => Promise<void>>(),
	writeFile: vi.fn<(path: string, data: string, encoding: string) => Promise<void>>(),
	getDaemonStateDir: vi.fn<() => string>(),
	getSocketPath: vi.fn<() => string>(),
	createBrowserManager: vi.fn<() => BrowserManager>(),
	createGracefulShutdown: vi.fn<(options: GracefulShutdownOptions) => GracefulShutdownController>(),
	createSocketServer: vi.fn<(socketPath: string, options: SocketServerOptions) => Server>(),
	getExecutionCount: vi.fn<() => number>(),
	startMemoryMonitoring:
		vi.fn<
			(
				onEmergency: () => void,
				onMemoryPressure?: () => void | Promise<void>,
				getOpenPageCount?: () => number,
			) => void
		>(),
	setRestartPending: vi.fn<(value: boolean) => void>(),
	initLogger: vi.fn<() => void>(),
	logEvent: vi.fn<(level: string, event: string, fields?: Record<string, unknown>) => void>(),
	recordPeakPages: vi.fn<(pages: number) => void>(),
	recordPeakRss: vi.fn<(rssMB: number) => void>(),
	degraded: true,
	restartPending: true,
}));

vi.mock("node:fs/promises", () => ({
	mkdir: mocks.mkdir,
	unlink: mocks.unlink,
	writeFile: mocks.writeFile,
}));

vi.mock("../../../../src/daemon/shared/paths.js", () => ({
	getDaemonStateDir: mocks.getDaemonStateDir,
	getSocketPath: mocks.getSocketPath,
}));

vi.mock("../../../../src/daemon/server/executor/browser-manager.js", () => ({
	createBrowserManager: mocks.createBrowserManager,
}));

vi.mock("../../../../src/daemon/server/graceful-shutdown.js", () => ({
	createGracefulShutdown: mocks.createGracefulShutdown,
}));

vi.mock("../../../../src/daemon/server/executor/memory-monitor.js", () => ({
	degraded: mocks.degraded,
	restartPending: mocks.restartPending,
	setRestartPending: mocks.setRestartPending,
	startMemoryMonitoring: mocks.startMemoryMonitoring,
}));

vi.mock("../../../../src/daemon/server/executor/socket-server.js", () => ({
	createSocketServer: mocks.createSocketServer,
	getExecutionCount: mocks.getExecutionCount,
}));

vi.mock("../../../../src/daemon/server/observability/logger.js", () => ({
	initLogger: mocks.initLogger,
	logEvent: mocks.logEvent,
}));

vi.mock("../../../../src/daemon/server/observability/metrics.js", () => ({
	recordPeakPages: mocks.recordPeakPages,
	recordPeakRss: mocks.recordPeakRss,
}));

const STATE_DIR = "/tmp/.websculpt-main-wiring";
const SOCKET_PATH = "/tmp/websculpt-main-wiring.sock";
const PAGE_COUNT = 7;

let restoreProcessSpies: (() => void) | undefined;

function createFakeBrowserManager(): BrowserManager {
	return {
		getBrowser: vi.fn<BrowserManager["getBrowser"]>(),
		isConnected: vi.fn<BrowserManager["isConnected"]>(),
		isLazy: vi.fn<BrowserManager["isLazy"]>(),
		getOpenPageCount: vi.fn<BrowserManager["getOpenPageCount"]>(),
		acquirePage: vi.fn<BrowserManager["acquirePage"]>(),
		releasePage: vi.fn<BrowserManager["releasePage"]>(),
		withBrowser: async <T>(_fn: (browser: Browser) => Promise<T>): Promise<T> => {
			throw new Error("Browser access is not expected during daemon startup");
		},
		drainPagePool: vi.fn<BrowserManager["drainPagePool"]>(),
		closeBrowser: vi.fn<BrowserManager["closeBrowser"]>(),
	};
}

function createFakeController(): GracefulShutdownController {
	return {
		shutdown: vi.fn<GracefulShutdownController["shutdown"]>().mockResolvedValue(undefined),
		emergencyShutdown: vi.fn<GracefulShutdownController["emergencyShutdown"]>(),
	};
}

function createFakeServer() {
	const on = vi.fn<(event: string, listener: (...args: unknown[]) => void) => unknown>();
	const close = vi.fn();
	const server = { on, close } as unknown as Server;
	on.mockReturnValue(server);
	return { server, on };
}

async function mountDaemonMain() {
	const manager = createFakeBrowserManager();
	vi.mocked(manager.getOpenPageCount).mockReturnValue(PAGE_COUNT);
	vi.mocked(manager.drainPagePool).mockResolvedValue(undefined);
	vi.mocked(manager.closeBrowser).mockResolvedValue(undefined);
	const controller = createFakeController();
	const { server } = createFakeServer();

	mocks.mkdir.mockResolvedValue(undefined);
	mocks.unlink.mockResolvedValue(undefined);
	mocks.writeFile.mockResolvedValue(undefined);
	mocks.getDaemonStateDir.mockReturnValue(STATE_DIR);
	mocks.getSocketPath.mockReturnValue(SOCKET_PATH);
	mocks.createBrowserManager.mockReturnValue(manager);
	mocks.createGracefulShutdown.mockReturnValue(controller);
	mocks.createSocketServer.mockReturnValue(server);
	mocks.getExecutionCount.mockReturnValue(0);
	mocks.initLogger.mockImplementation(() => {});
	mocks.logEvent.mockImplementation(() => {});
	mocks.recordPeakPages.mockImplementation(() => {});
	mocks.recordPeakRss.mockImplementation(() => {});
	mocks.setRestartPending.mockImplementation(() => {});
	mocks.startMemoryMonitoring.mockImplementation(() => {});

	const processOnSpy = vi.spyOn(process, "on").mockImplementation(() => process);
	const processExitSpy = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
	restoreProcessSpies = () => {
		processOnSpy.mockRestore();
		processExitSpy.mockRestore();
	};

	await import("../../../../src/daemon/server/index.js");
	await vi.waitFor(() => {
		expect(mocks.writeFile).toHaveBeenCalledTimes(1);
		expect(processOnSpy).toHaveBeenCalledTimes(4);
	});

	const socketOptions = mocks.createSocketServer.mock.calls[0]?.[1];
	const shutdownOptions = mocks.createGracefulShutdown.mock.calls[0]?.[0];
	if (!socketOptions || !shutdownOptions) {
		throw new Error("daemon main did not create the socket server and shutdown controller");
	}

	return { manager, controller, server, socketOptions, shutdownOptions, processListenerSpy: processOnSpy };
}

describe("daemon main wiring", () => {
	beforeEach(() => {
		vi.resetModules();
		vi.resetAllMocks();
	});

	afterEach(() => {
		restoreProcessSpies?.();
		restoreProcessSpies = undefined;
		vi.resetModules();
	});

	it("shares one browser manager across the socket server and shutdown controller", async () => {
		const { manager, controller, server, socketOptions, shutdownOptions, processListenerSpy } =
			await mountDaemonMain();

		expect(mocks.createBrowserManager).toHaveBeenCalledTimes(1);
		expect(shutdownOptions.browserManager).toBe(manager);
		expect(shutdownOptions.getServer()).toBe(server);
		expect(socketOptions.browserManager).toBe(manager);
		expect(mocks.createSocketServer.mock.calls[0]?.[0]).toBe(SOCKET_PATH);

		socketOptions.onStop?.();
		expect(controller.shutdown).toHaveBeenCalledTimes(1);
		expect(controller.shutdown).toHaveBeenCalledWith("stop");

		expect(processListenerSpy).toHaveBeenCalledWith("SIGTERM", expect.any(Function));
		expect(processListenerSpy).toHaveBeenCalledWith("SIGINT", expect.any(Function));
		expect(processListenerSpy).toHaveBeenCalledWith("uncaughtException", expect.any(Function));
		expect(processListenerSpy).toHaveBeenCalledWith("unhandledRejection", expect.any(Function));
	});

	it("wires activity peaks and memory callbacks to the shared browser manager", async () => {
		const { manager, controller, socketOptions } = await mountDaemonMain();

		socketOptions.onActivity?.();
		expect(mocks.recordPeakPages).toHaveBeenCalledWith(PAGE_COUNT);
		expect(mocks.recordPeakRss).toHaveBeenCalledWith(expect.any(Number));
		expect(mocks.setRestartPending).not.toHaveBeenCalled();

		mocks.getExecutionCount.mockReturnValue(DAEMON_LIMITS.restartAfterExecutions);
		socketOptions.onActivity?.();
		expect(mocks.setRestartPending).toHaveBeenCalledWith(true);

		const [onEmergency, onMemoryPressure, getOpenPageCount] = mocks.startMemoryMonitoring.mock.calls[0] ?? [];
		expect(mocks.startMemoryMonitoring).toHaveBeenCalledTimes(1);
		expect(getOpenPageCount?.()).toBe(PAGE_COUNT);

		onEmergency?.();
		expect(controller.emergencyShutdown).toHaveBeenCalledTimes(1);

		await onMemoryPressure?.();
		expect(manager.drainPagePool).toHaveBeenCalledTimes(1);
	});
});
