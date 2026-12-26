import { randomUUID } from "node:crypto";
import { mkdir, unlink } from "node:fs/promises";
import { createConnection, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser } from "playwright-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserManager } from "../../../../src/daemon/server/executor/browser-manager.js";
import type { SocketResponse } from "../../../../src/daemon/shared/protocol.js";

vi.mock("../../../../src/daemon/server/executor/executor.js", () => ({
	executeCommand: vi.fn().mockResolvedValue("ok"),
}));

vi.mock("../../../../src/daemon/server/observability/logger.js", () => ({
	initLogger: vi.fn(),
	logEvent: vi.fn(),
	closeLogger: vi.fn(),
}));

vi.mock("../../../../src/daemon/server/observability/metrics.js", () => ({
	recordExecutionStart: vi.fn(),
	recordExecutionEnd: vi.fn(),
	recordPeakPages: vi.fn(),
	recordPeakRss: vi.fn(),
	flushMetrics: vi.fn().mockResolvedValue(undefined),
}));

import { executeCommand } from "../../../../src/daemon/server/executor/executor.js";
import { createSocketServer, getActiveSessions } from "../../../../src/daemon/server/executor/socket-server.js";
import { splitLines } from "../../../../src/daemon/shared/protocol.js";

function createFakeBrowserManager(getOpenPageCount: () => number = () => 0): BrowserManager {
	return {
		async getBrowser() {
			throw new Error("not used");
		},
		isConnected: () => true,
		isLazy: () => false,
		getOpenPageCount,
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

function runRequest(id: number, extra: Record<string, unknown> = {}) {
	return {
		id,
		method: "run",
		params: {
			commandPath: "/tmp/test.js",
			params: {},
			command: { domain: "test", action: "cmd" },
			...extra,
		},
	};
}

describe("socket-server page limit", () => {
	let socketPath: string;
	let server: Server;
	let browserManager: BrowserManager;
	let mockPageCount = 0;
	let throwDegraded = false;

	beforeEach(async () => {
		mockPageCount = 0;
		throwDegraded = false;
		vi.mocked(executeCommand).mockReset().mockResolvedValue("ok");
		socketPath = await createTestSocketPath();
		browserManager = createFakeBrowserManager(() => mockPageCount);
		server = createSocketServer(socketPath, {
			browserManager,
			onStop: () => {},
			onActivity: () => {},
			isDegraded: () => {
				if (throwDegraded) {
					throw new Error("degraded check failed");
				}
				return false;
			},
		});

		await listen(server);
	});

	afterEach(async () => {
		await closeServer(server);
		await removeSocketFile(socketPath);
	});

	it("rejects run requests with DAEMON_PAGE_LIMIT when page count is at the limit", async () => {
		mockPageCount = 50;

		const response = await sendRequest(socketPath, runRequest(1));

		const parsed = JSON.parse(response);
		expect(parsed.error).toBeDefined();
		expect(parsed.error.code).toBe("DAEMON_PAGE_LIMIT");
	});

	it("forwards request metadata to executeCommand", async () => {
		await sendRequest(socketPath, runRequest(1, { cwd: "/home/user/project" }));

		expect(executeCommand).toHaveBeenCalledWith(
			{
				commandPath: "/tmp/test.js",
				params: {},
				cwd: "/home/user/project",
				command: { domain: "test", action: "cmd" },
			},
			{
				browserManager,
				cancellation: expect.objectContaining({ cooperative: expect.any(AbortSignal) }),
			},
		);
	});

	it("rejects run requests without command metadata as INVALID_PARAMS", async () => {
		vi.mocked(executeCommand).mockClear();

		const response = await sendRequest(socketPath, {
			id: 1,
			method: "run",
			params: { commandPath: "/tmp/test.js", params: {} },
		});

		const parsed = JSON.parse(response);
		expect(parsed.error?.code).toBe("INVALID_PARAMS");
		expect(executeCommand).not.toHaveBeenCalled();
	});

	it("rejects invalid secrets declarations as INVALID_PARAMS", async () => {
		const response = await sendRequest(
			socketPath,
			runRequest(1, { command: { domain: "test", action: "cmd", secrets: { required: ["nope"] } } }),
		);

		const parsed = JSON.parse(response);
		expect(parsed.error?.code).toBe("INVALID_PARAMS");
		expect(executeCommand).not.toHaveBeenCalled();
	});

	it("accepts run requests when page count is below the limit", async () => {
		mockPageCount = 49;

		const response = await sendRequest(socketPath, runRequest(1));

		const parsed = JSON.parse(response);
		expect(parsed.error).toBeUndefined();
		expect(parsed.result).toBeDefined();
	});

	it("aborts a running command when its client disconnects", async () => {
		const aborted = vi.fn();
		vi.mocked(executeCommand).mockImplementationOnce((_request, { cancellation }) => {
			return new Promise((_resolve, reject) => {
				cancellation.disconnect.addEventListener(
					"abort",
					() => {
						aborted();
						reject(new Error("client disconnected"));
					},
					{ once: true },
				);
			});
		});

		const socket = createConnection(socketPath);
		await new Promise<void>((resolve, reject) => {
			socket.on("connect", resolve);
			socket.on("error", reject);
		});
		socket.write(`${JSON.stringify(runRequest(2, { commandPath: "/tmp/hang.js" }))}\n`);
		await vi.waitFor(() => expect(executeCommand).toHaveBeenCalled());

		socket.destroy();

		await vi.waitFor(() => expect(aborted).toHaveBeenCalledTimes(1));
	});

	it("reports browser health from its browser manager", async () => {
		mockPageCount = 7;

		const parsed = JSON.parse(await sendRequest(socketPath, { id: 8, method: "health" }));

		expect(parsed.result.browser).toEqual({ connected: true, lazy: false, pages: 7 });
	});

	it("isolates page limits between servers", async () => {
		mockPageCount = 50;
		const secondPath = await createTestSocketPath();
		const secondManager = createFakeBrowserManager(() => 0);
		const secondServer = createSocketServer(secondPath, {
			browserManager: secondManager,
			onStop: () => {},
			onActivity: () => {},
		});

		try {
			await listen(secondServer);
			const [limitedResponse, allowedResponse] = await Promise.all([
				sendRequest(socketPath, runRequest(1)),
				sendRequest(secondPath, runRequest(2)),
			]);

			expect(JSON.parse(limitedResponse).error?.code).toBe("DAEMON_PAGE_LIMIT");
			expect(JSON.parse(allowedResponse).error).toBeUndefined();
			expect(executeCommand).toHaveBeenCalledWith(expect.objectContaining({ commandPath: "/tmp/test.js" }), {
				browserManager: secondManager,
				cancellation: expect.objectContaining({ cooperative: expect.any(AbortSignal) }),
			});
		} finally {
			await closeServer(secondServer);
			await removeSocketFile(secondPath);
		}
	});

	it("returns INTERNAL_ERROR when the health check throws", async () => {
		throwDegraded = true;

		const parsed = JSON.parse(await sendRequest(socketPath, { id: 7, method: "health" }));

		expect(parsed.error?.code).toBe("INTERNAL_ERROR");
	});
});

describe("socket-server login serialization", () => {
	let socketPath: string;
	let server: Server;
	let browserManager: BrowserManager;
	let mockPageCount = 0;

	beforeEach(async () => {
		mockPageCount = 0;
		vi.mocked(executeCommand).mockReset().mockResolvedValue("ok");
		socketPath = await createTestSocketPath();
		browserManager = createFakeBrowserManager(() => mockPageCount);
		server = createSocketServer(socketPath, {
			browserManager,
			onStop: () => {},
			onActivity: () => {},
		});

		await listen(server);
	});

	afterEach(async () => {
		await closeServer(server);
		await removeSocketFile(socketPath);
	});

	it("runs same-domain login commands one at a time", async () => {
		let running = 0;
		let maxRunning = 0;
		vi.mocked(executeCommand).mockImplementation(async () => {
			running++;
			maxRunning = Math.max(maxRunning, running);
			await new Promise((resolve) => setTimeout(resolve, 50));
			running--;
			return "ok";
		});

		const login = (id: number, domain: string) =>
			sendRequest(socketPath, runRequest(id, { command: { domain, action: "login" } }));

		await Promise.all([login(1, "example.com"), login(2, "example.com")]);

		expect(maxRunning).toBe(1);
	});

	it("runs different-domain logins concurrently", async () => {
		let running = 0;
		let maxRunning = 0;
		vi.mocked(executeCommand).mockImplementation(async () => {
			running++;
			maxRunning = Math.max(maxRunning, running);
			await new Promise((resolve) => setTimeout(resolve, 50));
			running--;
			return "ok";
		});

		const login = (id: number, domain: string) =>
			sendRequest(socketPath, runRequest(id, { command: { domain, action: "login" } }));

		await Promise.all([login(1, "a.example"), login(2, "b.example")]);

		expect(maxRunning).toBe(2);
	});

	it("rejects a queued login when the page limit is reached after it dequeues", async () => {
		let started = 0;
		let releaseFirst = (): void => {};
		const firstGate = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		vi.mocked(executeCommand).mockImplementation(async () => {
			started++;
			if (started === 1) {
				await firstGate;
			}
			return "ok";
		});

		const first = sendRequest(socketPath, runRequest(1, { command: { domain: "example.com", action: "login" } }));
		await vi.waitFor(() => expect(started).toBe(1));

		const queued = sendRequest(socketPath, runRequest(2, { command: { domain: "example.com", action: "login" } }));
		// Wait until the queued request has passed its entry check, joined the
		// lock queue, and been counted as an active session.
		await vi.waitFor(() => expect(getActiveSessions()).toBe(2));
		mockPageCount = 50;
		releaseFirst();

		const parsed = JSON.parse(await queued);
		expect(parsed.error?.code).toBe("DAEMON_PAGE_LIMIT");
		expect(started).toBe(1);
		expect(executeCommand).toHaveBeenCalledWith(
			expect.objectContaining({ command: { domain: "example.com", action: "login" } }),
			{
				browserManager,
				cancellation: expect.objectContaining({ cooperative: expect.any(AbortSignal) }),
			},
		);
		await first;
	});
});

interface TestSession {
	send(request: unknown): void;
	response(id: number): Promise<SocketResponse>;
	close(): void;
}

function connectSession(socketPath: string): Promise<TestSession> {
	return new Promise((resolve, reject) => {
		const socket = createConnection(socketPath);
		let buffer = "";
		const responses = new Map<number, SocketResponse>();
		const waiters = new Map<number, (value: SocketResponse) => void>();

		socket.setEncoding("utf-8");
		socket.on("data", (chunk: string) => {
			buffer += chunk;
			let lines: string[];
			[lines, buffer] = splitLines(buffer);
			for (const line of lines) {
				if (!line.trim()) continue;
				const parsed = JSON.parse(line) as SocketResponse;
				const waiter = waiters.get(parsed.id);
				if (waiter) {
					waiters.delete(parsed.id);
					waiter(parsed);
				} else {
					responses.set(parsed.id, parsed);
				}
			}
		});
		socket.on("error", reject);
		socket.on("connect", () => {
			resolve({
				send(request) {
					socket.write(`${JSON.stringify(request)}\n`);
				},
				response(id) {
					const ready = responses.get(id);
					if (ready) {
						responses.delete(id);
						return Promise.resolve(ready);
					}
					return new Promise((resolveWaiter) => waiters.set(id, resolveWaiter));
				},
				close() {
					socket.destroy();
				},
			});
		});
	});
}

describe("socket-server cooperative cancellation", () => {
	let socketPath: string;
	let server: Server;
	let mockPageCount = 0;

	beforeEach(async () => {
		mockPageCount = 0;
		vi.mocked(executeCommand).mockReset().mockResolvedValue("ok");
		socketPath = await createTestSocketPath();
		server = createSocketServer(socketPath, {
			browserManager: createFakeBrowserManager(() => mockPageCount),
			onStop: () => {},
			onActivity: () => {},
		});

		await listen(server);
	});

	afterEach(async () => {
		await closeServer(server);
		await removeSocketFile(socketPath);
	});

	const loginWait = (id: number, domain = "example.com") =>
		runRequest(id, { params: { wait: "true" }, command: { domain, action: "login" } });
	const logout = (id: number, domain = "example.com") => runRequest(id, { command: { domain, action: "logout" } });

	it("cancels a queued login --wait and keeps the connection open", { timeout: 5000 }, async () => {
		let releaseFirst = (): void => {};
		const firstGate = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		let calls = 0;
		vi.mocked(executeCommand).mockImplementation(async (_request, { cancellation }) => {
			calls++;
			if (calls === 1) {
				await firstGate;
				return "first";
			}
			cancellation.cause();
			return "second";
		});

		const session = await connectSession(socketPath);
		session.send(loginWait(1));
		await vi.waitFor(() => expect(executeCommand).toHaveBeenCalledTimes(1));

		session.send(loginWait(2));
		await vi.waitFor(() => expect(getActiveSessions()).toBe(2));
		session.send({ id: 3, method: "cancel", params: { requestId: 2 } });

		const ack = await session.response(3);
		expect(ack.result).toEqual({ cancelled: true });

		const cancelled = await session.response(2);
		expect(cancelled.error).toMatchObject({ code: "MANUAL_LOGIN_REQUIRED", reason: "aborted" });
		expect(calls).toBe(1);

		releaseFirst();
		const first = await session.response(1);
		expect(first.error).toBeUndefined();
		session.close();
	});

	it("returns COMMAND_CANCELLED for a cancelled queued logout", { timeout: 5000 }, async () => {
		let releaseFirst = (): void => {};
		const firstGate = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		let calls = 0;
		vi.mocked(executeCommand).mockImplementation(async () => {
			calls++;
			if (calls === 1) {
				await firstGate;
			}
			return "ok";
		});

		const session = await connectSession(socketPath);
		session.send(logout(1));
		await vi.waitFor(() => expect(executeCommand).toHaveBeenCalledTimes(1));
		session.send(logout(2));
		await vi.waitFor(() => expect(getActiveSessions()).toBe(2));
		session.send({ id: 3, method: "cancel", params: { requestId: 2 } });

		const cancelled = await session.response(2);
		expect(cancelled.error).toMatchObject({ code: "COMMAND_CANCELLED" });
		releaseFirst();
		await session.response(1);
		session.close();
	});

	it("acknowledges an unknown target without cancelling anything", async () => {
		const session = await connectSession(socketPath);
		session.send({ id: 9, method: "cancel", params: { requestId: 1234 } });

		const ack = await session.response(9);
		expect(ack.result).toEqual({ cancelled: false });
		session.close();
	});

	it("does not cancel a run owned by another connection", async () => {
		let release = (): void => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		vi.mocked(executeCommand).mockImplementation(async () => {
			await gate;
			return "ok";
		});

		const owner = await connectSession(socketPath);
		const outsider = await connectSession(socketPath);
		owner.send(logout(1));
		await vi.waitFor(() => expect(executeCommand).toHaveBeenCalledTimes(1));

		outsider.send({ id: 2, method: "cancel", params: { requestId: 1 } });
		const ack = await outsider.response(2);
		expect(ack.result).toEqual({ cancelled: false });

		release();
		await owner.response(1);
		owner.close();
		outsider.close();
	});

	it("rejects a duplicate active run request id", { timeout: 5000 }, async () => {
		let release = (): void => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		vi.mocked(executeCommand).mockImplementation(async () => {
			await gate;
			return "ok";
		});

		const session = await connectSession(socketPath);
		session.send(logout(1));
		await vi.waitFor(() => expect(executeCommand).toHaveBeenCalledTimes(1));
		session.send(logout(1));

		const duplicate = await session.response(1);
		expect(duplicate.error?.code).toBe("DUPLICATE_REQUEST_ID");

		release();
		const first = await session.response(1);
		expect(first.error).toBeUndefined();
		session.close();
	});
});
