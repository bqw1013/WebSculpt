import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser, Page } from "playwright-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserManager, WithBrowserOptions } from "../../../../src/daemon/server/executor/browser-manager.js";
import { createExecutionCancellation } from "../../../../src/daemon/server/executor/execution-cancellation.js";
import type * as ExecutorModule from "../../../../src/daemon/server/executor/executor.js";
import type { BrowserCommandRequest } from "../../../../src/daemon/shared/protocol.js";
import type { SecretsService } from "../../../../src/infra/secrets/service.js";
import type { SecretField, SecretsDeclaration } from "../../../../src/types/index.js";

vi.mock("../../../../src/daemon/server/observability/logger.js", () => ({
	logEvent: vi.fn(),
}));

import { logEvent } from "../../../../src/daemon/server/observability/logger.js";

function unused(): Promise<never> {
	return Promise.reject(new Error("not used"));
}

function fakeSecretsService(readDomain: SecretsService["readDomain"]): SecretsService {
	return { list: unused, readDomain, checkDomain: unused, checkAll: unused };
}

function createFakeBrowserManager(overrides: Partial<BrowserManager> = {}): BrowserManager {
	const fakeBrowser = {} as Browser;
	const fakePage = {} as Page;
	const withBrowser: BrowserManager["withBrowser"] = <T>(fn: (browser: Browser) => Promise<T>): Promise<T> =>
		fn(fakeBrowser);

	return {
		getBrowser: vi.fn().mockResolvedValue(fakeBrowser),
		isConnected: vi.fn().mockReturnValue(true),
		isLazy: vi.fn().mockReturnValue(false),
		getOpenPageCount: vi.fn().mockReturnValue(0),
		acquirePage: vi.fn().mockResolvedValue(fakePage),
		releasePage: vi.fn().mockResolvedValue(undefined),
		withBrowser,
		drainPagePool: vi.fn().mockResolvedValue(undefined),
		closeBrowser: vi.fn().mockResolvedValue(undefined),
		...overrides,
	};
}

interface RequestOptions {
	params?: Record<string, string>;
	cwd?: string;
	domain?: string;
	action?: string;
	secrets?: SecretsDeclaration;
}

function browserRequest(commandPath: string, options: RequestOptions = {}): BrowserCommandRequest {
	const command: BrowserCommandRequest["command"] = {
		domain: options.domain ?? "test",
		action: options.action ?? "cmd",
	};
	if (options.secrets !== undefined) {
		command.secrets = options.secrets;
	}
	const request: BrowserCommandRequest = { commandPath, params: options.params ?? {}, command };
	if (options.cwd !== undefined) {
		request.cwd = options.cwd;
	}
	return request;
}

const PASSWORD = "P@ssw0rd-secret";

describe("executeCommand lifecycle", () => {
	let tempDir: string;
	let rejectEvaluate: ((reason: Error) => void) | null = null;
	let mockPage: Page;
	let browserManager: BrowserManager;
	let executeCommand: typeof ExecutorModule.executeCommand;

	beforeEach(async () => {
		vi.clearAllMocks();
		process.env.WEBSCULPT_TEST_COMMAND_TIMEOUT_MS = "500";

		tempDir = mkdtempSync(join(tmpdir(), "ws-test-"));

		mockPage = {
			isClosed: vi.fn().mockReturnValue(false),
			on: vi.fn(),
			off: vi.fn(),
			close: vi.fn().mockImplementation(() => {
				if (rejectEvaluate) {
					const err = new Error("TargetClosedError");
					err.name = "TargetClosedError";
					rejectEvaluate(err);
				}
				return Promise.resolve();
			}),
			evaluate: vi.fn().mockImplementation(() => {
				return new Promise((_resolve, reject) => {
					rejectEvaluate = reject;
				});
			}),
		} as unknown as Page;

		browserManager = createFakeBrowserManager();
		vi.mocked(browserManager.acquirePage).mockResolvedValue(mockPage);

		vi.resetModules();
		const mod = await import("../../../../src/daemon/server/executor/executor.js");
		executeCommand = mod.executeCommand;
	});

	afterEach(() => {
		delete process.env.WEBSCULPT_TEST_COMMAND_TIMEOUT_MS;
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("forcibly closes the page after the timeout and rejects", { timeout: 5000 }, async () => {
		const hangingPath = join(tempDir, "hang.js");
		writeFileSync(hangingPath, "export default async (page) => await page.evaluate(() => {});", "utf-8");

		await expect(executeCommand(browserRequest(hangingPath), undefined, { browserManager })).rejects.toThrow(
			"Command execution timed out",
		);
	});

	it("closes the page when the client disconnects", async () => {
		const hangingPath = join(tempDir, "disconnect.js");
		writeFileSync(hangingPath, "export default async (page) => await page.evaluate(() => {});", "utf-8");
		const cancellation = createExecutionCancellation();

		const execution = executeCommand(browserRequest(hangingPath), cancellation, { browserManager });
		await vi.waitFor(() => expect(mockPage.evaluate).toHaveBeenCalled());
		cancellation.cancel("disconnect");

		await expect(execution).rejects.toMatchObject({ code: "CLIENT_DISCONNECTED" });
		expect(mockPage.close).toHaveBeenCalled();
		expect(browserManager.releasePage).not.toHaveBeenCalled();
	});

	it("enforces the timeout when the handler never settles", { timeout: 5000 }, async () => {
		const neverPath = join(tempDir, "never.js");
		writeFileSync(neverPath, "export default async () => await new Promise(() => {});", "utf-8");

		await expect(executeCommand(browserRequest(neverPath), undefined, { browserManager })).rejects.toMatchObject({
			code: "COMMAND_TIMEOUT",
		});
		expect(mockPage.close).toHaveBeenCalled();
		expect(browserManager.releasePage).not.toHaveBeenCalled();
	});

	it("rejects on client disconnect when the handler never settles", async () => {
		const neverPath = join(tempDir, "never-disconnect.js");
		writeFileSync(neverPath, "export default async () => await new Promise(() => {});", "utf-8");
		const cancellation = createExecutionCancellation();

		const execution = executeCommand(browserRequest(neverPath), cancellation, { browserManager });
		await new Promise((resolve) => setTimeout(resolve, 10));
		cancellation.cancel("disconnect");

		await expect(execution).rejects.toMatchObject({ code: "CLIENT_DISCONNECTED" });
		expect(mockPage.close).toHaveBeenCalled();
		expect(browserManager.releasePage).not.toHaveBeenCalled();
	});

	it("passes cwd as the third argument to the command handler", async () => {
		const cwdPath = join(tempDir, "cwd-cmd.js");
		writeFileSync(cwdPath, "export default async (page, params, cwd) => cwd;", "utf-8");

		const result = await executeCommand(browserRequest(cwdPath, { cwd: "/custom/cwd" }), undefined, {
			browserManager,
		});
		expect(result).toBe("/custom/cwd");
	});

	it("returns a normal command page to the pool", async () => {
		const quickPath = join(tempDir, "quick.js");
		writeFileSync(quickPath, "export default async () => 'ok';", "utf-8");

		const result = await executeCommand(browserRequest(quickPath), undefined, { browserManager });

		expect(result).toBe("ok");
		expect(browserManager.releasePage).toHaveBeenCalledWith(mockPage);
		expect(mockPage.close).not.toHaveBeenCalled();
	});

	it("closes the login page instead of returning it to the pool", async () => {
		const loginPath = join(tempDir, "login.js");
		writeFileSync(loginPath, "export default async () => 'ok';", "utf-8");

		const result = await executeCommand(browserRequest(loginPath, { action: "login" }), undefined, {
			browserManager,
		});

		expect(result).toBe("ok");
		expect(mockPage.close).toHaveBeenCalled();
		expect(browserManager.releasePage).not.toHaveBeenCalled();
	});

	it("closes the login page when the handler throws", async () => {
		const loginPath = join(tempDir, "login-fail.js");
		writeFileSync(loginPath, "export default async () => { throw new Error('login failed'); };", "utf-8");

		await expect(
			executeCommand(browserRequest(loginPath, { action: "login" }), undefined, { browserManager }),
		).rejects.toThrow("login failed");
		expect(mockPage.close).toHaveBeenCalled();
		expect(browserManager.releasePage).not.toHaveBeenCalled();
	});

	it("reports a cleanup error when an authentication page cannot close", async () => {
		const loginPath = join(tempDir, "login-close-fail.js");
		writeFileSync(loginPath, "export default async () => 'ok';", "utf-8");
		vi.mocked(mockPage.close).mockRejectedValueOnce(new Error("close failed"));

		await expect(
			executeCommand(browserRequest(loginPath, { action: "login" }), undefined, { browserManager }),
		).rejects.toMatchObject({ code: "COMMAND_EXECUTION_ERROR" });
	});

	it("logs a cleanup diagnostic when a successful page cannot close", async () => {
		const loginPath = join(tempDir, "login-close-log.js");
		writeFileSync(loginPath, "export default async () => 'ok';", "utf-8");
		vi.mocked(mockPage.close).mockRejectedValueOnce(new Error("close failed"));

		await expect(
			executeCommand(browserRequest(loginPath, { action: "login" }), undefined, { browserManager }),
		).rejects.toMatchObject({ code: "COMMAND_EXECUTION_ERROR" });
		expect(logEvent).toHaveBeenCalledWith("ERROR", "command_cleanup_failed", { message: "close failed" });
	});

	it("preserves a handler error when cleanup also fails", async () => {
		const loginPath = join(tempDir, "login-fail-close-fail.js");
		writeFileSync(loginPath, "export default async () => { throw new Error('login failed'); };", "utf-8");
		vi.mocked(mockPage.close).mockRejectedValueOnce(new Error("close failed"));

		await expect(
			executeCommand(browserRequest(loginPath, { action: "login" }), undefined, { browserManager }),
		).rejects.toThrow("login failed");
	});

	it("bounds a hanging authentication page close", { timeout: 5000 }, async () => {
		const loginPath = join(tempDir, "login-close-hang.js");
		writeFileSync(loginPath, "export default async () => 'ok';", "utf-8");
		vi.mocked(mockPage.close).mockReturnValue(new Promise(() => {}));

		const startedAt = Date.now();
		await expect(
			executeCommand(browserRequest(loginPath, { action: "login" }), undefined, {
				browserManager,
				closeTimeoutMs: 50,
			}),
		).rejects.toMatchObject({ code: "COMMAND_EXECUTION_ERROR" });
		expect(Date.now() - startedAt).toBeLessThan(2000);
	});

	it("closes a page acquired after cancellation", { timeout: 5000 }, async () => {
		const quickPath = join(tempDir, "late-page.js");
		writeFileSync(quickPath, "export default async () => 'ok';", "utf-8");
		let resolvePage: ((page: Page) => void) | undefined;
		vi.mocked(browserManager.acquirePage).mockReturnValue(
			new Promise<Page>((resolve) => {
				resolvePage = resolve;
			}),
		);
		const latePage = {
			isClosed: vi.fn().mockReturnValue(false),
			close: vi.fn().mockResolvedValue(undefined),
		} as unknown as Page;
		const cancellation = createExecutionCancellation();

		const execution = executeCommand(browserRequest(quickPath), cancellation, { browserManager });
		await new Promise((resolve) => setTimeout(resolve, 10));
		cancellation.cancel("cooperative");

		await expect(execution).rejects.toMatchObject({ code: "COMMAND_CANCELLED" });
		resolvePage?.(latePage);
		await vi.waitFor(() => expect(latePage.close).toHaveBeenCalled());
	});

	it("logs a failure when a page acquired after cancellation cannot close", { timeout: 5000 }, async () => {
		const quickPath = join(tempDir, "late-page-close-fail.js");
		writeFileSync(quickPath, "export default async () => 'ok';", "utf-8");
		let resolvePage: ((page: Page) => void) | undefined;
		vi.mocked(browserManager.acquirePage).mockReturnValue(
			new Promise<Page>((resolve) => {
				resolvePage = resolve;
			}),
		);
		const latePage = {
			isClosed: vi.fn().mockReturnValue(false),
			close: vi.fn().mockRejectedValue(new Error("late close failed")),
		} as unknown as Page;
		const cancellation = createExecutionCancellation();

		const execution = executeCommand(browserRequest(quickPath), cancellation, { browserManager });
		await new Promise((resolve) => setTimeout(resolve, 10));
		cancellation.cancel("cooperative");

		await expect(execution).rejects.toMatchObject({ code: "COMMAND_CANCELLED" });
		resolvePage?.(latePage);
		await vi.waitFor(() =>
			expect(logEvent).toHaveBeenCalledWith("ERROR", "command_cleanup_failed", { message: "late close failed" }),
		);
	});

	it("returns manual login aborted for a cancelled login --wait", async () => {
		const waitPath = join(tempDir, "login-wait-cancel.js");
		writeFileSync(waitPath, "export default async () => await new Promise(() => {});", "utf-8");
		const cancellation = createExecutionCancellation();

		const execution = executeCommand(
			browserRequest(waitPath, { action: "login", params: { wait: "true" } }),
			cancellation,
			{ browserManager },
		);
		await new Promise((resolve) => setTimeout(resolve, 10));
		cancellation.cancel("cooperative");

		await expect(execution).rejects.toMatchObject({ code: "MANUAL_LOGIN_REQUIRED", reason: "aborted" });
	});

	it("times out while the page acquisition never resolves", { timeout: 5000 }, async () => {
		const quickPath = join(tempDir, "acquire-timeout.js");
		writeFileSync(quickPath, "export default async () => 'ok';", "utf-8");
		vi.mocked(browserManager.acquirePage).mockReturnValue(new Promise(() => {}));

		await expect(executeCommand(browserRequest(quickPath), undefined, { browserManager })).rejects.toMatchObject({
			code: "COMMAND_TIMEOUT",
		});
	});

	it("suppresses the stale-connection retry after the deadline", { timeout: 5000 }, async () => {
		const quickPath = join(tempDir, "deadline-retry.js");
		writeFileSync(quickPath, "export default async () => 'ok';", "utf-8");
		let shouldRetry: (() => boolean) | undefined;
		const withBrowser: BrowserManager["withBrowser"] = <T>(
			_fn: (browser: Browser) => Promise<T>,
			options?: WithBrowserOptions,
		): Promise<T> => {
			shouldRetry = options?.shouldRetry;
			return new Promise<T>(() => {});
		};
		browserManager = createFakeBrowserManager({ withBrowser });

		await expect(executeCommand(browserRequest(quickPath), undefined, { browserManager })).rejects.toMatchObject({
			code: "COMMAND_TIMEOUT",
		});
		expect(shouldRetry?.()).toBe(false);
	});

	it("resolves file I/O relative to cwd using path.resolve", async () => {
		const outputDir = mkdtempSync(join(tmpdir(), "ws-cwd-"));
		const outputFile = "result.txt";
		const cmdPath = join(tempDir, "file-cmd.js");
		const code = [
			`import { writeFileSync } from "node:fs";`,
			`import { resolve } from "node:path";`,
			`export default async (page, params, cwd) => {`,
			`  const filePath = resolve(cwd, params.output);`,
			`  writeFileSync(filePath, "hello from cwd");`,
			`  return "written";`,
			`};`,
		].join("\n");
		writeFileSync(cmdPath, code, "utf-8");

		const result = await executeCommand(
			browserRequest(cmdPath, { params: { output: outputFile }, cwd: outputDir }),
			undefined,
			{ browserManager },
		);

		expect(result).toBe("written");
		const expectedPath = join(outputDir, outputFile);
		expect(existsSync(expectedPath)).toBe(true);
		expect(readFileSync(expectedPath, "utf-8")).toBe("hello from cwd");

		rmSync(outputDir, { recursive: true, force: true });
	});
});

describe("executeCommand credential context", () => {
	let tempDir: string;
	let mockPage: Page;
	let browserManager: BrowserManager;
	let executeCommand: typeof ExecutorModule.executeCommand;

	beforeEach(async () => {
		vi.clearAllMocks();
		tempDir = mkdtempSync(join(tmpdir(), "ws-secrets-"));

		mockPage = {
			isClosed: vi.fn().mockReturnValue(false),
			on: vi.fn(),
			off: vi.fn(),
			close: vi.fn().mockResolvedValue(undefined),
			evaluate: vi.fn(),
		} as unknown as Page;
		browserManager = createFakeBrowserManager();
		vi.mocked(browserManager.acquirePage).mockResolvedValue(mockPage);

		vi.resetModules();
		const mod = await import("../../../../src/daemon/server/executor/executor.js");
		executeCommand = mod.executeCommand;
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	function writeCommand(name: string, body: string): string {
		const commandPath = join(tempDir, name);
		writeFileSync(commandPath, body, "utf-8");
		return commandPath;
	}

	it("provides an empty context to commands without declared secrets", async () => {
		const commandPath = writeCommand(
			"no-secrets.js",
			"export default async (page, params, cwd, ctx) => ctx.secrets === undefined;",
		);

		const createSecretsService = vi.fn();
		const result = await executeCommand(browserRequest(commandPath), undefined, {
			browserManager,
			createSecretsService,
		});

		expect(result).toBe(true);
		expect(createSecretsService).not.toHaveBeenCalled();
	});

	it("lets existing three-argument handlers ignore the context", async () => {
		const commandPath = writeCommand("three-args.js", "export default async (page, params, cwd) => 'ok';");
		const createSecretsService = vi
			.fn()
			.mockResolvedValue(fakeSecretsService(async () => ({ status: "ok", values: {}, missing: [] })));

		const result = await executeCommand(
			browserRequest(commandPath, { secrets: { optional: ["username"] } }),
			undefined,
			{ browserManager, createSecretsService },
		);

		expect(result).toBe("ok");
	});

	it("redacts loaded secrets from returned data while keeping the username", async () => {
		const commandPath = writeCommand(
			"leak.js",
			[
				"export default async (page, params, cwd, ctx) => {",
				'  const password = await ctx.secrets.get("password");',
				`  return { password, note: \`value: \${password}\`, username: "alice" };`,
				"};",
			].join("\n"),
		);
		const createSecretsService = vi.fn().mockResolvedValue(
			fakeSecretsService(async () => ({
				status: "ok",
				values: { username: "alice", password: PASSWORD },
				missing: [],
			})),
		);

		const result = await executeCommand(
			browserRequest(commandPath, { secrets: { required: ["username", "password"] } }),
			undefined,
			{ browserManager, createSecretsService },
		);

		expect(result).toEqual({ password: "***", note: "value: ***", username: "alice" });
	});

	it("redacts loaded secrets from thrown errors and preserves the code", async () => {
		const commandPath = writeCommand(
			"throw.js",
			[
				"export default async (page, params, cwd, ctx) => {",
				'  const password = await ctx.secrets.get("password");',
				`  const error = new Error(\`login failed for \${password}\`);`,
				'  error.code = "AUTH_REQUIRED";',
				"  throw error;",
				"};",
			].join("\n"),
		);
		const createSecretsService = vi
			.fn()
			.mockResolvedValue(
				fakeSecretsService(async () => ({ status: "ok", values: { password: PASSWORD }, missing: [] })),
			);

		const execution = executeCommand(
			browserRequest(commandPath, { secrets: { required: ["password"] } }),
			undefined,
			{ browserManager, createSecretsService },
		);

		await expect(execution).rejects.toMatchObject({ code: "AUTH_REQUIRED", message: "login failed for ***" });
	});

	it("rejects undeclared fields without starting the secrets backend", async () => {
		const commandPath = writeCommand(
			"undeclared.js",
			'export default async (page, params, cwd, ctx) => ctx.secrets.get("password");',
		);
		const createSecretsService = vi.fn();

		const execution = executeCommand(
			browserRequest(commandPath, { secrets: { optional: ["username"] } }),
			undefined,
			{ browserManager, createSecretsService },
		);

		await expect(execution).rejects.toMatchObject({ code: "COMMAND_EXECUTION_ERROR" });
		expect(createSecretsService).not.toHaveBeenCalled();
	});

	it("returns SECRET_NOT_FOUND with domain and field for a missing required record", async () => {
		const commandPath = writeCommand(
			"missing.js",
			'export default async (page, params, cwd, ctx) => ctx.secrets.get("password");',
		);
		const createSecretsService = vi
			.fn()
			.mockResolvedValue(fakeSecretsService(async () => ({ status: "missing", values: {}, missing: ["password"] })));

		const execution = executeCommand(
			browserRequest(commandPath, { domain: "example.com", secrets: { required: ["password"] } }),
			undefined,
			{ browserManager, createSecretsService },
		);

		await expect(execution).rejects.toMatchObject({
			code: "SECRET_NOT_FOUND",
			domain: "example.com",
			field: "password",
		});
	});

	it.each<SecretField>(["username", "password"])(
		"returns undefined for a missing optional %s field",
		async (field) => {
			const commandPath = writeCommand(
				"optional.js",
				`export default async (page, params, cwd, ctx) => ctx.secrets.get("${field}");`,
			);
			const createSecretsService = vi
				.fn()
				.mockResolvedValue(fakeSecretsService(async () => ({ status: "ok", values: {}, missing: [field] })));

			const result = await executeCommand(
				browserRequest(commandPath, { secrets: { optional: [field] } }),
				undefined,
				{ browserManager, createSecretsService },
			);

			expect(result).toBeUndefined();
		},
	);
});
