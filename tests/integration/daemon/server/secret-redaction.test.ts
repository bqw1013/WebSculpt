import { mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser, Page } from "playwright-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserManager } from "../../../../src/daemon/server/executor/browser-manager.js";
import type { SecretsService } from "../../../../src/infra/secrets/service.js";
import type { DomainReadResult } from "../../../../src/infra/secrets/types.js";
import type { SecretField } from "../../../../src/types/index.js";

const PASSWORD = "P@ss-123456";
const TOTP = "654321";
const RAW_BACKEND_OUTPUT = "raw-keepassxc-stdout-do-not-leak";

vi.mock("../../../../src/infra/secrets/service.js", () => ({
	createSecretsService: vi.fn(),
}));

vi.mock("../../../../src/daemon/server/observability/logger.js", () => ({
	initLogger: vi.fn(),
	logEvent: vi.fn(),
	closeLogger: vi.fn(),
}));

import { createSocketServer } from "../../../../src/daemon/server/executor/socket-server.js";
import { logEvent } from "../../../../src/daemon/server/observability/logger.js";
import { createSecretsService } from "../../../../src/infra/secrets/service.js";

function createFakePage(): Page {
	let currentUrl = "about:blank#websculpt";
	let closed = false;
	return {
		async close() {
			closed = true;
		},
		async goto(url: string) {
			currentUrl = url;
		},
		isClosed: () => closed,
		url: () => currentUrl,
		async evaluate() {
			return true;
		},
	} as unknown as Page;
}

function createFakeBrowserManager(): BrowserManager {
	const browser = {
		async close() {},
		isConnected: () => true,
		contexts: () => [],
	} as unknown as Browser;
	return {
		getBrowser: async () => browser,
		isConnected: () => true,
		isLazy: () => false,
		getOpenPageCount: () => 0,
		acquirePage: async () => createFakePage(),
		async releasePage() {},
		async withBrowser<T>(fn: (browser: Browser) => Promise<T>): Promise<T> {
			return fn(browser);
		},
		async drainPagePool() {},
		async closeBrowser() {},
	};
}

function closeServer(server: ReturnType<typeof createSocketServer>): Promise<void> {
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

function fakeService(readDomain: SecretsService["readDomain"]): SecretsService {
	const unused = async (): Promise<never> => {
		throw new Error("not used");
	};
	return { list: unused, readDomain, checkDomain: unused, checkAll: unused };
}

function domainValues(_domain: string, fields: SecretField[]): Promise<DomainReadResult> {
	const known: Partial<Record<SecretField, string>> = {
		username: "alice",
		password: PASSWORD,
		totp: TOTP,
	};
	const values: Partial<Record<SecretField, string>> = {};
	const missing: SecretField[] = [];
	for (const field of fields) {
		const value = known[field];
		if (value === undefined) {
			missing.push(field);
		} else {
			values[field] = value;
		}
	}
	return Promise.resolve({ status: "ok", values, missing });
}

async function createTestSocketPath(): Promise<string> {
	if (process.platform === "win32") {
		return `\\\\.\\pipe\\websculpt-secrets-${Date.now()}-${Math.random().toString(16).slice(2)}`;
	}
	const dir = join(tmpdir(), `websculpt-secrets-${Date.now()}`);
	await mkdir(dir, { recursive: true });
	return join(dir, "test.sock");
}

interface RunResponse {
	result?: { success: boolean; data: unknown };
	error?: { code: string; message: string; domain?: string; field?: string };
}

function sendRun(socketPath: string, params: Record<string, unknown>): Promise<RunResponse> {
	return new Promise((resolve, reject) => {
		const socket = createConnection(socketPath);
		let buffer = "";

		socket.setEncoding("utf-8");

		socket.on("connect", () => {
			socket.write(`${JSON.stringify({ id: 1, method: "run", params })}\n`);
		});

		socket.on("data", (data: string) => {
			buffer += data;
			if (!buffer.includes("\n")) return;
			socket.destroy();
			try {
				resolve(JSON.parse(buffer.trim()) as RunResponse);
			} catch (error) {
				reject(error);
			}
		});

		socket.on("error", reject);
		socket.on("close", () => {
			if (!buffer.includes("\n")) {
				reject(new Error("Socket closed before response received"));
			}
		});
	});
}

describe("daemon secret redaction", () => {
	let tempDir: string;
	let socketPath: string;
	let server: ReturnType<typeof createSocketServer>;

	beforeEach(async () => {
		vi.clearAllMocks();
		vi.mocked(createSecretsService).mockResolvedValue(fakeService(domainValues));

		tempDir = await mkdtemp(join(tmpdir(), "ws-redaction-"));
		socketPath = await createTestSocketPath();
		server = createSocketServer(socketPath, {
			browserManager: createFakeBrowserManager(),
			onStop: () => {},
			onActivity: () => {},
		});

		await new Promise<void>((resolve, reject) => {
			server.on("listening", resolve);
			server.on("error", reject);
		});
	});

	afterEach(async () => {
		await closeServer(server);
		await rm(tempDir, { recursive: true, force: true });
		await removeSocketFile(socketPath);
	});

	async function writeCommand(name: string, source: string): Promise<string> {
		const commandPath = join(tempDir, name);
		await writeFile(commandPath, source, "utf-8");
		return commandPath;
	}

	function request(commandPath: string, command: Record<string, unknown>, params: Record<string, string> = {}) {
		return { commandPath, params, command };
	}

	it("redacts a password returned in command data", async () => {
		const commandPath = await writeCommand(
			"leak.js",
			[
				"export default async (page, params, cwd, ctx) => {",
				'  const password = await ctx.secrets.get("password");',
				`  return { password, note: \`value: \${password}\`, username: "alice" };`,
				"};",
			].join("\n"),
		);

		const response = await sendRun(
			socketPath,
			request(commandPath, {
				domain: "example.com",
				action: "cmd",
				secrets: { required: ["username", "password"] },
			}),
		);

		expect(response.error).toBeUndefined();
		expect(response.result?.data).toEqual({ password: "***", note: "value: ***", username: "alice" });
		expect(JSON.stringify(response)).not.toContain(PASSWORD);
		expect(JSON.stringify(vi.mocked(logEvent).mock.calls)).not.toContain(PASSWORD);
	});

	it("redacts a password contained in a thrown error and drops custom properties", async () => {
		const commandPath = await writeCommand(
			"throw.js",
			[
				"export default async (page, params, cwd, ctx) => {",
				'  const password = await ctx.secrets.get("password");',
				`  const error = new Error(\`login failed with \${password}\`);`,
				'  error.code = "AUTH_REQUIRED";',
				"  error.debug = { password };",
				"  throw error;",
				"};",
			].join("\n"),
		);

		const response = await sendRun(
			socketPath,
			request(commandPath, { domain: "example.com", action: "cmd", secrets: { required: ["password"] } }),
		);

		expect(response.result).toBeUndefined();
		expect(response.error).toEqual({ code: "AUTH_REQUIRED", message: "login failed with ***" });
		expect(JSON.stringify(response)).not.toContain(PASSWORD);
		expect(JSON.stringify(vi.mocked(logEvent).mock.calls)).not.toContain(PASSWORD);
	});

	it("redacts a generated TOTP in command data", async () => {
		const commandPath = await writeCommand(
			"totp.js",
			[
				"export default async (page, params, cwd, ctx) => {",
				'  const totp = await ctx.secrets.get("totp");',
				'  return { totp, url: "otpauth://totp/example?secret=hidden" };',
				"};",
			].join("\n"),
		);

		const response = await sendRun(
			socketPath,
			request(commandPath, { domain: "example.com", action: "cmd", secrets: { required: ["totp"] } }),
		);

		expect(response.result?.data).toEqual({ totp: "***", url: "otpauth://totp/example?secret=hidden" });
		expect(JSON.stringify(response)).not.toContain(TOTP);
	});

	it("rejects undeclared fields without exposing credential values", async () => {
		const commandPath = await writeCommand(
			"undeclared.js",
			'export default async (page, params, cwd, ctx) => ctx.secrets.get("password");',
		);

		const response = await sendRun(
			socketPath,
			request(commandPath, { domain: "example.com", action: "cmd", secrets: { optional: ["username"] } }),
		);

		expect(response.error?.code).toBe("COMMAND_EXECUTION_ERROR");
		expect(JSON.stringify(response)).not.toContain(PASSWORD);
	});

	it("redacts secrets returned through class instances and toJSON", async () => {
		const classPath = await writeCommand(
			"class-leak.js",
			[
				"class Result {",
				"  constructor(password) {",
				"    this.password = password;",
				"    this.note = 'value: ' + password;",
				"  }",
				"}",
				'export default async (page, params, cwd, ctx) => new Result(await ctx.secrets.get("password"));',
			].join("\n"),
		);
		const toJsonPath = await writeCommand(
			"tojson-leak.js",
			[
				"export default async (page, params, cwd, ctx) => {",
				'  const password = await ctx.secrets.get("password");',
				"  return {",
				"    toJSON() {",
				"      return { password, note: 'value: ' + password };",
				"    },",
				"  };",
				"};",
			].join("\n"),
		);

		const [classResponse, toJsonResponse] = await Promise.all([
			sendRun(
				socketPath,
				request(classPath, { domain: "example.com", action: "cmd", secrets: { required: ["password"] } }),
			),
			sendRun(
				socketPath,
				request(toJsonPath, { domain: "example.com", action: "cmd", secrets: { required: ["password"] } }),
			),
		]);

		expect(classResponse.result?.data).toEqual({ password: "***", note: "value: ***" });
		expect(toJsonResponse.result?.data).toEqual({ password: "***", note: "value: ***" });
		expect(JSON.stringify([classResponse, toJsonResponse])).not.toContain(PASSWORD);
		expect(JSON.stringify(vi.mocked(logEvent).mock.calls)).not.toContain(PASSWORD);
	});

	it("does not leak backend failure diagnostics beyond the normalized message", async () => {
		const failure = new Error("KeePassXC could not unlock the database") as Error & Record<string, unknown>;
		failure.code = "SECRETS_UNAVAILABLE";
		failure.stderr = RAW_BACKEND_OUTPUT;
		vi.mocked(createSecretsService).mockResolvedValue(fakeService(() => Promise.reject(failure)));

		const commandPath = await writeCommand(
			"backend-fail.js",
			'export default async (page, params, cwd, ctx) => ctx.secrets.get("password");',
		);

		const response = await sendRun(
			socketPath,
			request(commandPath, { domain: "example.com", action: "cmd", secrets: { required: ["password"] } }),
		);

		expect(response.error).toEqual({
			code: "SECRETS_UNAVAILABLE",
			message: "KeePassXC could not unlock the database",
		});
		expect(JSON.stringify(response)).not.toContain(RAW_BACKEND_OUTPUT);
		expect(JSON.stringify(vi.mocked(logEvent).mock.calls)).not.toContain(RAW_BACKEND_OUTPUT);
	});

	it("scopes redaction to the execution that loaded the secret", async () => {
		const secretCommand = await writeCommand(
			"scoped-secret.js",
			[
				"export default async (page, params, cwd, ctx) => {",
				'  return { password: await ctx.secrets.get("password") };',
				"};",
			].join("\n"),
		);
		const literalCommand = await writeCommand(
			"scoped-literal.js",
			`export default async () => ${JSON.stringify(PASSWORD)};`,
		);

		const [secretResponse, literalResponse] = await Promise.all([
			sendRun(
				socketPath,
				request(secretCommand, {
					domain: "a.example",
					action: "cmd",
					secrets: { required: ["password"] },
				}),
			),
			sendRun(socketPath, request(literalCommand, { domain: "b.example", action: "cmd" })),
		]);

		expect(secretResponse.result?.data).toEqual({ password: "***" });
		// A concurrent command that never loaded secrets keeps its own output.
		expect(literalResponse.result?.data).toBe(PASSWORD);
	});
});
