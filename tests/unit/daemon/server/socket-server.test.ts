import { mkdir, unlink } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

let mockPageCount = 0;

vi.mock("../../../../src/daemon/server/executor/browser-manager.js", async () => {
	const actual = await vi.importActual<typeof import("../../../../src/daemon/server/executor/browser-manager.js")>(
		"../../../../src/daemon/server/executor/browser-manager.js",
	);
	return {
		...actual,
		getOpenPageCount: vi.fn().mockImplementation(() => mockPageCount),
		isBrowserConnected: vi.fn().mockReturnValue(false),
		isBrowserLazy: vi.fn().mockReturnValue(true),
	};
});

import { executeCommand } from "../../../../src/daemon/server/executor/executor.js";
import { createSocketServer, getActiveSessions } from "../../../../src/daemon/server/executor/socket-server.js";

async function createTestSocketPath(): Promise<string> {
	if (process.platform === "win32") {
		return `\\\\.\\pipe\\websculpt-test-${Date.now()}`;
	}
	const dir = join(tmpdir(), `websculpt-test-${Date.now()}`);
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
	let server: ReturnType<typeof createSocketServer>;

	beforeEach(async () => {
		mockPageCount = 0;
		socketPath = await createTestSocketPath();
		server = createSocketServer(socketPath, {
			onStop: () => {},
			onActivity: () => {},
		});

		await new Promise<void>((resolve, reject) => {
			server.on("listening", resolve);
			server.on("error", reject);
		});
	});

	afterEach(async () => {
		server?.close();
		if (process.platform !== "win32") {
			try {
				await unlink(socketPath);
			} catch {
				// ignore
			}
		}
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
			expect.any(AbortSignal),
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
		vi.mocked(executeCommand).mockImplementationOnce((_request, signal) => {
			return new Promise((_resolve, reject) => {
				signal?.addEventListener(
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
});

describe("socket-server login serialization", () => {
	let socketPath: string;
	let server: ReturnType<typeof createSocketServer>;

	beforeEach(async () => {
		mockPageCount = 0;
		socketPath = await createTestSocketPath();
		server = createSocketServer(socketPath, {
			onStop: () => {},
			onActivity: () => {},
		});

		await new Promise<void>((resolve, reject) => {
			server.on("listening", resolve);
			server.on("error", reject);
		});
	});

	afterEach(async () => {
		server?.close();
		if (process.platform !== "win32") {
			try {
				await unlink(socketPath);
			} catch {
				// ignore
			}
		}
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
		await first;
	});
});
