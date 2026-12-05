import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockKillDaemonProcess = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));

vi.mock("../../../src/daemon/client/kill-process.js", () => ({
	killDaemonProcess: mockKillDaemonProcess,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		readFile: vi.fn(),
		unlink: vi.fn().mockResolvedValue(undefined),
		writeFile: vi.fn(),
		mkdir: vi.fn(),
		open: vi.fn().mockResolvedValue({
			close: vi.fn().mockResolvedValue(undefined),
		}),
	};
});

vi.mock("node:net", () => ({
	createConnection: vi.fn(),
}));

import { readFile, unlink } from "node:fs/promises";
import { createConnection } from "node:net";
import { createClient } from "../../../src/daemon/client/connection.js";
import { sendRequest } from "../../../src/daemon/client/transport.js";
import type { BrowserCommandRequest } from "../../../src/daemon/shared/protocol.js";

const request = (commandPath: string): BrowserCommandRequest => ({
	commandPath,
	params: {},
	command: { domain: "test", action: "cmd" },
});

describe("createClient PID ownership", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("kills daemon and clears state when current PID matches recorded PID", async () => {
		vi.mocked(readFile).mockImplementation(async () => JSON.stringify({ pid: 1234, socketPath: "\\.\\pipe\\test" }));

		vi.mocked(createConnection).mockImplementation(() => {
			const socket = {
				setEncoding: vi.fn(),
				write: vi.fn(),
				destroy: vi.fn(),
				on: vi.fn((event: string, handler: unknown) => {
					if (event === "error") {
						setImmediate(() => {
							const err = new Error("ECONNREFUSED") as Error & { code: string };
							err.code = "ECONNREFUSED";
							(handler as (e: Error) => void)(err);
						});
					}
				}),
			};
			return socket as unknown as ReturnType<typeof createConnection>;
		});

		const mockEnsure = vi.fn().mockRejectedValue(new Error("retry failed"));
		const client = createClient({ pid: 1234, socketPath: "\\.\\pipe\\test" }, mockEnsure);

		await expect(client.run(request("/tmp/cmd.js"))).rejects.toThrow("retry failed");
		expect(mockKillDaemonProcess).toHaveBeenCalledTimes(1);
		expect(mockKillDaemonProcess).toHaveBeenCalledWith(1234);
		expect(unlink).toHaveBeenCalled();
	});

	it("does not kill daemon when current PID differs from recorded PID", async () => {
		vi.mocked(readFile).mockImplementation(async () => JSON.stringify({ pid: 5678, socketPath: "\\.\\pipe\\test" }));

		vi.mocked(createConnection).mockImplementation(() => {
			const socket = {
				setEncoding: vi.fn(),
				write: vi.fn(),
				destroy: vi.fn(),
				on: vi.fn((event: string, handler: unknown) => {
					if (event === "error") {
						setImmediate(() => {
							const err = new Error("ECONNREFUSED") as Error & { code: string };
							err.code = "ECONNREFUSED";
							(handler as (e: Error) => void)(err);
						});
					}
				}),
			};
			return socket as unknown as ReturnType<typeof createConnection>;
		});

		const mockEnsure = vi.fn().mockRejectedValue(new Error("retry failed"));
		const client = createClient({ pid: 1234, socketPath: "\\.\\pipe\\test" }, mockEnsure);

		await expect(client.run(request("/tmp/cmd.js"))).rejects.toThrow("retry failed");
		expect(mockKillDaemonProcess).not.toHaveBeenCalled();
		// Lock file cleanup from acquireDaemonLock may call unlink; ensure daemon.json is NOT removed.
		const daemonJsonUnlinks = vi.mocked(unlink).mock.calls.filter((call) => String(call[0]).includes("daemon.json"));
		expect(daemonJsonUnlinks).toHaveLength(0);
	});
});

function fakeSocket() {
	const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
	const writes: string[] = [];
	const socket = {
		setEncoding: vi.fn(),
		write: vi.fn((chunk: string) => {
			writes.push(chunk);
		}),
		destroy: vi.fn(),
		on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return socket;
		}),
	};
	const emit = (event: string, ...args: unknown[]): void => {
		for (const handler of handlers.get(event) ?? []) handler(...args);
	};
	return { socket: socket as unknown as ReturnType<typeof createConnection>, writes, emit };
}

describe("sendRequest cooperative cancellation", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("sends a same-connection cancel and ignores its acknowledgement", async () => {
		const { socket, writes, emit } = fakeSocket();
		vi.mocked(createConnection).mockReturnValue(socket);
		const controller = new AbortController();

		const pending = sendRequest("\\.pipe\test", "run", { marker: 1 }, { signal: controller.signal });
		emit("connect");
		expect(writes[0]).toContain('"method":"run"');

		controller.abort();
		expect(writes[1]).toContain('"method":"cancel"');
		expect(writes[1]).toContain('"requestId":1');

		let settled = false;
		void pending.then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);
		emit("data", '{"id":2,"result":{"cancelled":true}}\n');
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(settled).toBe(false);

		emit("data", '{"id":1,"result":{"success":true}}\n');
		await expect(pending).resolves.toEqual({ success: true });
	});

	it("restores allowlisted error fields from the run response", async () => {
		const { socket, emit } = fakeSocket();
		vi.mocked(createConnection).mockReturnValue(socket);

		const pending = sendRequest("\\.pipe\test", "run", {});
		emit("connect");
		emit(
			"data",
			`${JSON.stringify({
				id: 1,
				error: {
					code: "MANUAL_LOGIN_REQUIRED",
					message: "pending",
					loginUrl: "https://example.com/login",
					reason: "aborted",
				},
			})}\n`,
		);

		await expect(pending).rejects.toMatchObject({
			code: "MANUAL_LOGIN_REQUIRED",
			loginUrl: "https://example.com/login",
			reason: "aborted",
		});
	});

	it("does not retry a run whose signal was aborted", async () => {
		const { socket, emit } = fakeSocket();
		vi.mocked(createConnection).mockImplementation(() => {
			setImmediate(() => {
				const error = new Error("ECONNREFUSED") as Error & { code: string };
				error.code = "ECONNREFUSED";
				emit("error", error);
			});
			return socket;
		});
		const mockEnsure = vi.fn();
		const client = createClient({ pid: 1234, socketPath: "\\.pipe\test" }, mockEnsure);
		const controller = new AbortController();
		controller.abort();

		await expect(client.run(request("/tmp/cmd.js"), { signal: controller.signal })).rejects.toMatchObject({
			code: "ECONNREFUSED",
		});
		expect(mockEnsure).not.toHaveBeenCalled();
	});
});

describe("sendRequest cancel ordering", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("writes the run request before a cancel requested before connect", async () => {
		const { socket, writes, emit } = fakeSocket();
		vi.mocked(createConnection).mockReturnValue(socket);
		const controller = new AbortController();

		const pending = sendRequest("test-pipe", "run", {}, { signal: controller.signal });
		controller.abort();
		emit("connect");

		expect(writes[0]).toContain('"method":"run"');
		expect(writes[1]).toContain('"method":"cancel"');

		emit("data", '{"id":1,"result":{"ok":true}}\n');
		await expect(pending).resolves.toEqual({ ok: true });
	});
});
