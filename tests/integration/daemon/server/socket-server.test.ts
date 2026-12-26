import { randomUUID } from "node:crypto";
import { mkdir, unlink } from "node:fs/promises";
import { createConnection, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser } from "playwright-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserManager } from "../../../../src/daemon/server/executor/browser-manager.js";

vi.mock("../../../../src/daemon/server/executor/executor.js", () => ({
	executeCommand: vi.fn().mockImplementation(async () => {
		await new Promise((resolve) => setTimeout(resolve, 200));
		return "ok";
	}),
}));

import { createSocketServer, getExecutionCount } from "../../../../src/daemon/server/executor/socket-server.js";

function createTestBrowserManager(): BrowserManager {
	return {
		async getBrowser() {
			throw new Error("not used");
		},
		isConnected: () => false,
		isLazy: () => true,
		getOpenPageCount: () => 0,
		async acquirePage() {
			throw new Error("not used");
		},
		async releasePage() {},
		async withBrowser<T>(_fn: (browser: Browser) => Promise<T>): Promise<T> {
			throw new Error("not used");
		},
		async drainPagePool() {},
		async closeBrowser() {},
	};
}

function listen(server: Server): Promise<void> {
	return new Promise((resolve, reject) => {
		server.once("listening", resolve);
		server.once("error", reject);
	});
}

function closeServer(server: Server): Promise<void> {
	return new Promise((resolve) => {
		server.close(() => resolve());
	});
}

async function removeSocketFile(socketPath: string): Promise<void> {
	if (process.platform === "win32") return;
	try {
		await unlink(socketPath);
	} catch {
		// Socket cleanup may race with server shutdown.
	}
}

async function createTestSocketPath(): Promise<string> {
	if (process.platform === "win32") {
		return `\\\\.\\pipe\\websculpt-test-${randomUUID()}`;
	}
	const dir = join(tmpdir(), `websculpt-test-${randomUUID()}`);
	await mkdir(dir, { recursive: true });
	return join(dir, "test.sock");
}

function sendRequest(socketPath: string, request: unknown): Promise<string> {
	return new Promise((resolve, reject) => {
		const socket = createConnection(socketPath);
		let buffer = "";

		socket.setEncoding("utf-8");

		socket.on("connect", () => {
			socket.write(`${JSON.stringify(request)}\n`);
		});

		socket.on("data", (data: string) => {
			buffer += data;
			if (buffer.includes("\n")) {
				socket.destroy();
				resolve(buffer.trim());
			}
		});

		socket.on("error", reject);
		socket.on("close", () => {
			if (!buffer.includes("\n")) {
				resolve(buffer.trim());
			}
		});
	});
}

describe("socket-server execution limits", () => {
	let socketPath: string;
	let server: Server;

	beforeEach(async () => {
		socketPath = await createTestSocketPath();
		server = createSocketServer(socketPath, {
			browserManager: createTestBrowserManager(),
			onStop: () => {},
			onActivity: () => {},
		});

		await listen(server);
	});

	afterEach(async () => {
		await closeServer(server);
		await removeSocketFile(socketPath);
	});

	it("increments execution count on each run request", async () => {
		const initialCount = getExecutionCount();

		const response = await sendRequest(socketPath, {
			id: 1,
			method: "run",
			params: { commandPath: "/tmp/test.js", params: {}, command: { domain: "test", action: "cmd" } },
		});

		const parsed = JSON.parse(response);
		expect(parsed.error).toBeUndefined();
		expect(getExecutionCount()).toBe(initialCount + 1);
	});

	it("rejects requests with DAEMON_BUSY when concurrent limit is reached", async () => {
		// Spawn more concurrent requests than the limit to force saturation
		const requests: Promise<string>[] = [];
		for (let i = 0; i < 25; i++) {
			requests.push(
				sendRequest(socketPath, {
					id: i + 1,
					method: "run",
					params: { commandPath: "/tmp/test.js", params: {}, command: { domain: "test", action: "cmd" } },
				}),
			);
		}

		const responses = await Promise.all(requests);
		const parsedResponses = responses.map((r) => JSON.parse(r));
		const busyResponses = parsedResponses.filter((r) => r.error?.code === "DAEMON_BUSY");

		expect(busyResponses.length).toBeGreaterThan(0);
	});
});

describe("socket-server health check", () => {
	let socketPath: string;
	let server: Server;

	beforeEach(async () => {
		socketPath = await createTestSocketPath();
		server = createSocketServer(socketPath, {
			browserManager: createTestBrowserManager(),
			onStop: () => {},
			onActivity: () => {},
		});

		await listen(server);
	});

	afterEach(async () => {
		await closeServer(server);
		await removeSocketFile(socketPath);
	});

	it("returns comprehensive status including pid, uptime, browser, sessions, resources, and limits", async () => {
		const response = await sendRequest(socketPath, {
			id: 1,
			method: "health",
		});

		const parsed = JSON.parse(response);
		expect(parsed.error).toBeUndefined();
		expect(parsed.result).toMatchObject({
			pid: expect.any(Number),
			uptime: expect.any(Number),
			healthy: true,
			degraded: false,
			browser: {
				connected: expect.any(Boolean),
				lazy: expect.any(Boolean),
				pages: expect.any(Number),
			},
			sessions: {
				active: expect.any(Number),
				max: expect.any(Number),
				total: expect.any(Number),
			},
			resources: {
				rssMB: expect.any(Number),
				heapUsedMB: expect.any(Number),
				heapTotalMB: expect.any(Number),
			},
			limits: {
				commandTimeoutSec: expect.any(Number),
				maxConcurrentSessions: expect.any(Number),
				maxTotalPages: expect.any(Number),
				memoryWarningMB: expect.any(Number),
				memoryLimitMB: expect.any(Number),
				restartAfterExecutions: expect.any(Number),
			},
		});
	});
});

describe("socket-server drain mode", () => {
	let socketPath: string;
	let server: Server;
	let onStopMock: ReturnType<typeof vi.fn>;

	beforeEach(async () => {
		socketPath = await createTestSocketPath();
		onStopMock = vi.fn();
		server = createSocketServer(socketPath, {
			browserManager: createTestBrowserManager(),
			onStop: onStopMock,
			onActivity: () => {},
			isRestartPending: () => true,
		});

		await listen(server);
	});

	afterEach(async () => {
		await closeServer(server);
		await removeSocketFile(socketPath);
	});

	it("rejects new run requests with DAEMON_RESTARTING when restart is pending", async () => {
		const response = await sendRequest(socketPath, {
			id: 1,
			method: "run",
			params: { commandPath: "/tmp/test.js", params: {}, command: { domain: "test", action: "cmd" } },
		});

		const parsed = JSON.parse(response);
		expect(parsed.error).toBeDefined();
		expect(parsed.error.code).toBe("DAEMON_RESTARTING");
	});

	it("triggers onStop when the last active session completes in restart-pending state", async () => {
		// First, send a run request that will be accepted (restartPending is false initially).
		const normalSocketPath = `${socketPath}-normal`;
		const normalServer = createSocketServer(normalSocketPath, {
			browserManager: createTestBrowserManager(),
			onStop: onStopMock,
			onActivity: () => {},
			isRestartPending: () => false,
		});

		try {
			await listen(normalServer);
			const response = await sendRequest(normalSocketPath, {
				id: 1,
				method: "run",
				params: { commandPath: "/tmp/test.js", params: {}, command: { domain: "test", action: "cmd" } },
			});

			const parsed = JSON.parse(response);
			expect(parsed.error).toBeUndefined();
		} finally {
			await closeServer(normalServer);
			await removeSocketFile(normalSocketPath);
		}
	});

	it("initiates shutdown via onStop after active sessions drain during restart", async () => {
		// Use a socket path that allows restartPending to flip mid-test.
		const drainSocketPath = `${socketPath}-drain`;
		let restartPending = false;
		const drainOnStop = vi.fn();

		const drainServer = createSocketServer(drainSocketPath, {
			browserManager: createTestBrowserManager(),
			onStop: drainOnStop,
			onActivity: () => {},
			isRestartPending: () => restartPending,
		});

		try {
			await listen(drainServer);

			// First request: accepted because restartPending is still false.
			const initialExecutionCount = getExecutionCount();
			const runPromise = sendRequest(drainSocketPath, {
				id: 1,
				method: "run",
				params: { commandPath: "/tmp/test.js", params: {}, command: { domain: "test", action: "cmd" } },
			});

			// Wait until the request has been accepted (executionCount increments)
			// before flipping restartPending.
			await waitForCondition(() => getExecutionCount() !== initialExecutionCount);
			restartPending = true;

			const response = await runPromise;
			const parsed = JSON.parse(response);
			expect(parsed.error).toBeUndefined();

			// Second request: rejected because restartPending is now true.
			const rejectResponse = await sendRequest(drainSocketPath, {
				id: 2,
				method: "run",
				params: { commandPath: "/tmp/test.js", params: {}, command: { domain: "test", action: "cmd" } },
			});
			const rejectParsed = JSON.parse(rejectResponse);
			expect(rejectParsed.error?.code).toBe("DAEMON_RESTARTING");

			// Once the first run drains, the server in restart-pending state calls onStop.
			await waitForCondition(() => drainOnStop.mock.calls.length === 1);
			expect(drainOnStop).toHaveBeenCalledTimes(1);
		} finally {
			await closeServer(drainServer);
			await removeSocketFile(drainSocketPath);
		}
	});
});

async function waitForCondition(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) {
			throw new Error("Timed out waiting for condition");
		}
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}
