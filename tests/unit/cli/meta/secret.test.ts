import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ResolvedCommand } from "../../../../src/cli/engine/contract.js";
import type { DomainCheckResult, SecretsService } from "../../../../src/infra/secrets/service.js";
import { type KeepassxcSecretsConfig, SecretError } from "../../../../src/infra/secrets/types.js";
import type { SecretField } from "../../../../src/types/index.js";

const mocks = vi.hoisted(() => ({
	listAllCommands: vi.fn<() => ResolvedCommand[]>(),
	createSecretsService: vi.fn<() => Promise<SecretsService>>(),
}));

vi.mock("../../../../src/cli/engine/registry.js", () => ({
	listAllCommands: mocks.listAllCommands,
}));

vi.mock("../../../../src/infra/secrets/service.js", () => ({
	createSecretsService: mocks.createSecretsService,
}));

import { handleSecretCheck } from "../../../../src/cli/meta/secret/check.js";
import {
	handleSecretConfigClear,
	handleSecretConfigSet,
	handleSecretConfigShow,
} from "../../../../src/cli/meta/secret/config.js";
import { handleSecretList } from "../../../../src/cli/meta/secret/list.js";

type CheckAll = (requirements: Map<string, SecretField[]>, signal?: AbortSignal) => Promise<DomainCheckResult[]>;

function buildCommand(
	domain: string,
	action: string,
	secrets?: unknown,
	source: "user" | "builtin" = "builtin",
): ResolvedCommand {
	return {
		manifest: {
			id: `${domain}-${action}`,
			domain,
			action,
			description: `${domain} ${action}`,
			runtime: "browser",
			requiresBrowser: true,
			secrets: secrets as ResolvedCommand["manifest"]["secrets"],
		},
		commandPath: `/tmp/${domain}/${action}/command.js`,
		source,
		runtime: "browser",
	};
}

function buildService(overrides: Partial<SecretsService> = {}): SecretsService {
	return {
		list: async () => [],
		readDomain: async () => ({ status: "ok", values: {}, missing: [] }),
		checkDomain: async (domain) => ({ domain, status: "ok" }),
		checkAll: async () => [],
		...overrides,
	};
}

describe("handleSecretCheck", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("keeps user commands over overridden builtins and merges required fields per domain", async () => {
		mocks.listAllCommands.mockReturnValue([
			buildCommand("github", "login", { required: ["username"] }, "builtin"),
			buildCommand("github", "login", { required: ["password"] }, "user"),
			buildCommand("github", "status", { required: ["totp"], optional: ["username"] }),
		]);
		const checkAll = vi.fn<CheckAll>(async () => [{ domain: "github", status: "ok" }]);
		mocks.createSecretsService.mockResolvedValue(buildService({ checkAll }));

		const result = await handleSecretCheck();

		expect(result).toMatchObject({ success: true, backend: "keepassxc" });
		expect(checkAll).toHaveBeenCalledTimes(1);
		expect(checkAll.mock.calls[0]?.[0]).toEqual(new Map([["github", ["password", "totp"]]]));
	});

	it("builds requirements from the full registry rather than a scoped subset", async () => {
		mocks.listAllCommands.mockReturnValue([buildCommand("outside", "login", { required: ["username"] })]);
		const checkAll = vi.fn<CheckAll>(async () => [{ domain: "outside", status: "ok" }]);
		mocks.createSecretsService.mockResolvedValue(buildService({ checkAll }));

		const result = await handleSecretCheck();

		expect(result.success).toBe(true);
		expect(mocks.listAllCommands).toHaveBeenCalled();
		expect(checkAll.mock.calls[0]?.[0]).toEqual(new Map([["outside", ["username"]]]));
	});

	it("checks required fields but ignores optional ones", async () => {
		mocks.listAllCommands.mockReturnValue([
			buildCommand("github", "login", { required: ["username"], optional: ["totp"] }),
		]);
		const checkAll = vi.fn<CheckAll>(async () => [{ domain: "github", status: "ok" }]);
		mocks.createSecretsService.mockResolvedValue(buildService({ checkAll }));

		await handleSecretCheck();

		expect(checkAll.mock.calls[0]?.[0]).toEqual(new Map([["github", ["username"]]]));
	});

	it("skips domains that only declare optional fields", async () => {
		mocks.listAllCommands.mockReturnValue([buildCommand("github", "login", { optional: ["totp"] })]);
		const checkAll = vi.fn<CheckAll>(async () => []);
		mocks.createSecretsService.mockResolvedValue(buildService({ checkAll }));

		const result = await handleSecretCheck();

		expect(result.success).toBe(true);
		expect(checkAll.mock.calls[0]?.[0]).toEqual(new Map());
	});

	it("verifies the record of a filtered domain even without declarations", async () => {
		mocks.listAllCommands.mockReturnValue([]);
		const checkAll = vi.fn<CheckAll>(async () => [{ domain: "github", status: "ok" }]);
		mocks.createSecretsService.mockResolvedValue(buildService({ checkAll }));

		const result = await handleSecretCheck("github");

		expect(result).toMatchObject({ success: true, results: [{ domain: "github", status: "ok" }] });
		expect(checkAll.mock.calls[0]?.[0]).toEqual(new Map([["github", []]]));
	});

	it("returns VALIDATION_ERROR naming the command for invalid declarations", async () => {
		mocks.listAllCommands.mockReturnValue([buildCommand("broken", "login", { required: ["bogus"] })]);
		const checkAll = vi.fn<CheckAll>(async () => []);
		mocks.createSecretsService.mockResolvedValue(buildService({ checkAll }));

		const result = await handleSecretCheck();

		if (result.success) throw new Error("expected failure");
		expect(result.error.code).toBe("VALIDATION_ERROR");
		const details = "details" in result.error ? result.error.details : [];
		expect(details[0]?.message).toContain("broken/login");
		expect(checkAll).not.toHaveBeenCalled();
	});

	it.each([
		["an object", {}],
		["a number", 42],
		["a boolean", true],
		["a string", "password"],
	])("returns VALIDATION_ERROR instead of crashing when required is %s", async (_name, required) => {
		mocks.listAllCommands.mockReturnValue([buildCommand("broken", "login", { required })]);
		const checkAll = vi.fn<CheckAll>(async () => []);
		mocks.createSecretsService.mockResolvedValue(buildService({ checkAll }));

		const result = await handleSecretCheck();

		if (result.success) throw new Error("expected failure");
		expect(result.error.code).toBe("VALIDATION_ERROR");
		expect(checkAll).not.toHaveBeenCalled();
	});

	it("returns VALIDATION_ERROR for a null secrets declaration", async () => {
		mocks.listAllCommands.mockReturnValue([buildCommand("broken", "login", null)]);
		const checkAll = vi.fn<CheckAll>(async () => []);
		mocks.createSecretsService.mockResolvedValue(buildService({ checkAll }));

		const result = await handleSecretCheck();

		if (result.success) throw new Error("expected failure");
		expect(result.error.code).toBe("VALIDATION_ERROR");
		expect(checkAll).not.toHaveBeenCalled();
	});

	it("returns VALIDATION_ERROR for a malformed declaration on a filtered domain", async () => {
		mocks.listAllCommands.mockReturnValue([buildCommand("github", "login", { required: { password: true } })]);
		const checkAll = vi.fn<CheckAll>(async () => []);
		mocks.createSecretsService.mockResolvedValue(buildService({ checkAll }));

		const result = await handleSecretCheck("github");

		if (result.success) throw new Error("expected failure");
		expect(result.error.code).toBe("VALIDATION_ERROR");
		expect(checkAll).not.toHaveBeenCalled();
	});

	it("keeps successful domains when another domain is missing", async () => {
		mocks.listAllCommands.mockReturnValue([
			buildCommand("github", "login", { required: ["username"] }),
			buildCommand("reddit", "login", { required: ["username", "password"] }),
		]);
		const checkAll = vi.fn<CheckAll>(async () => [
			{ domain: "github", status: "ok" },
			{ domain: "reddit", status: "missing", missing: ["username", "password"] },
		]);
		mocks.createSecretsService.mockResolvedValue(buildService({ checkAll }));

		const result = await handleSecretCheck();

		if (result.success) throw new Error("expected failure");
		expect(result.error).toEqual({
			code: "SECRET_NOT_FOUND",
			message: "Missing required credentials for 1 domain: reddit",
		});
		if (!("results" in result)) throw new Error("expected per-domain results");
		expect(result.results).toEqual([
			{ domain: "github", status: "ok" },
			{ domain: "reddit", status: "missing", code: "SECRET_NOT_FOUND", missing: ["username", "password"] },
		]);
	});

	it("stops with SECRETS_UNAVAILABLE when the backend is unavailable", async () => {
		mocks.listAllCommands.mockReturnValue([buildCommand("github", "login", { required: ["username"] })]);
		const checkAll = vi.fn<CheckAll>(async () => {
			throw new SecretError("SECRETS_UNAVAILABLE", "backend down");
		});
		mocks.createSecretsService.mockResolvedValue(buildService({ checkAll }));

		const result = await handleSecretCheck();

		if (result.success) throw new Error("expected failure");
		expect(result.error).toEqual({ code: "SECRETS_UNAVAILABLE", message: "backend down" });
		expect("results" in result).toBe(false);
		expect(checkAll).toHaveBeenCalledTimes(1);
	});

	it("reports configuration failures as SECRETS_UNAVAILABLE", async () => {
		mocks.listAllCommands.mockReturnValue([]);
		mocks.createSecretsService.mockRejectedValue(new SecretError("SECRETS_UNAVAILABLE", "bad config"));

		const result = await handleSecretCheck();

		if (result.success) throw new Error("expected failure");
		expect(result.error).toEqual({ code: "SECRETS_UNAVAILABLE", message: "bad config" });
	});
});

describe("handleSecretList", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("sorts domains and orders fields without exposing values", async () => {
		const list = vi.fn<SecretsService["list"]>(async () => [
			{ domain: "reddit", fields: ["password", "username"] },
			{ domain: "github", fields: ["totp", "password", "username"] },
		]);
		mocks.createSecretsService.mockResolvedValue(buildService({ list }));

		const result = await handleSecretList();

		expect(result).toEqual({
			success: true,
			backend: "keepassxc",
			entries: [
				{ domain: "github", fields: ["username", "password", "totp"] },
				{ domain: "reddit", fields: ["username", "password"] },
			],
		});
	});

	it("returns SECRETS_UNAVAILABLE when the backend cannot be created", async () => {
		mocks.createSecretsService.mockRejectedValue(new SecretError("SECRETS_UNAVAILABLE", "no config"));

		const result = await handleSecretList();

		if (result.success) throw new Error("expected failure");
		expect(result.error).toEqual({ code: "SECRETS_UNAVAILABLE", message: "no config" });
		expect("entries" in result).toBe(false);
	});
});

describe("secret config handlers", () => {
	const configDirs: string[] = [];

	afterEach(async () => {
		vi.clearAllMocks();
		await Promise.all(configDirs.splice(0).map(async (dir) => await rm(dir, { recursive: true, force: true })));
	});

	async function createConfigPath(): Promise<string> {
		const dir = await mkdtemp(join(tmpdir(), "ws-secret-config-cmd-"));
		configDirs.push(dir);
		return join(dir, "config.json");
	}

	function validSecrets(dir: string): KeepassxcSecretsConfig {
		return {
			backend: "keepassxc",
			unlock: "keyfile",
			database: join(dir, "db.kdbx"),
			keyfile: join(dir, "db.keyx"),
		};
	}

	async function writeExisting(configPath: string, secrets: unknown): Promise<string> {
		const raw = JSON.stringify({ version: "1", cdpProxyPort: 9222, secrets }, null, 2);
		await writeFile(configPath, raw, "utf8");
		return raw;
	}

	async function readDocument(configPath: string): Promise<Record<string, unknown>> {
		return JSON.parse(await readFile(configPath, "utf8")) as Record<string, unknown>;
	}

	function passingBackend() {
		return { probe: async () => {} };
	}

	it("reports an unconfigured state for a missing file or missing section", async () => {
		const configPath = await createConfigPath();

		await expect(handleSecretConfigShow({ configPath })).resolves.toEqual({ success: true, configured: false });

		await writeFile(configPath, JSON.stringify({ version: "1" }), "utf8");
		await expect(handleSecretConfigShow({ configPath })).resolves.toEqual({ success: true, configured: false });
	});

	it("returns the strict configuration when present", async () => {
		const configPath = await createConfigPath();
		const dir = dirname(configPath);
		await writeExisting(configPath, validSecrets(dir));

		await expect(handleSecretConfigShow({ configPath })).resolves.toEqual({
			success: true,
			configured: true,
			config: validSecrets(dir),
		});
	});

	it("fails on a corrupted document or an invalid secrets structure", async () => {
		const configPath = await createConfigPath();
		await writeFile(configPath, "{ not json", "utf8");

		const corrupted = await handleSecretConfigShow({ configPath });
		if (corrupted.success) throw new Error("expected failure");
		expect(corrupted.error.code).toBe("SECRETS_UNAVAILABLE");

		await writeFile(configPath, JSON.stringify({ version: "1", secrets: "broken" }), "utf8");
		const invalid = await handleSecretConfigShow({ configPath });
		if (invalid.success) throw new Error("expected failure");
		expect(invalid.error.code).toBe("SECRETS_UNAVAILABLE");
	});

	it("writes the first configuration after a successful probe", async () => {
		const configPath = await createConfigPath();
		const dir = dirname(configPath);
		const probe = vi.fn(async () => {});

		const result = await handleSecretConfigSet(
			{ database: join(dir, "db.kdbx"), keyfile: join(dir, "db.keyx"), verify: true },
			{ configPath, createBackend: () => ({ probe }), detectExecutable: async () => null },
		);

		expect(result).toMatchObject({ success: true, verified: true });
		expect(probe).toHaveBeenCalledTimes(1);
		await expect(readDocument(configPath)).resolves.toEqual({
			version: "1",
			secrets: validSecrets(dir),
		});
	});

	it("keeps the original file unchanged when the probe fails", async () => {
		const configPath = await createConfigPath();
		const dir = dirname(configPath);
		const original = await writeExisting(configPath, validSecrets(dir));

		const result = await handleSecretConfigSet(
			{ database: join(dir, "next.kdbx") },
			{
				configPath,
				createBackend: () => ({
					probe: async () => {
						throw new SecretError("SECRETS_UNAVAILABLE", "probe failed");
					},
				}),
				detectExecutable: async () => null,
			},
		);

		if (result.success) throw new Error("expected failure");
		expect(result.error).toEqual({ code: "SECRETS_UNAVAILABLE", message: "probe failed" });
		expect(await readFile(configPath, "utf8")).toBe(original);
	});

	it("writes without constructing a backend when verification is skipped", async () => {
		const configPath = await createConfigPath();
		const dir = dirname(configPath);
		const createBackend = vi.fn(() => passingBackend());

		const result = await handleSecretConfigSet(
			{ database: join(dir, "db.kdbx"), keyfile: join(dir, "db.keyx"), verify: false },
			{ configPath, createBackend, detectExecutable: async () => null },
		);

		expect(result).toMatchObject({ success: true, verified: false });
		expect(createBackend).not.toHaveBeenCalled();
		await expect(readDocument(configPath)).resolves.toEqual({
			version: "1",
			secrets: validSecrets(dir),
		});
	});

	it("preserves unrelated fields and normalizes command-line paths", async () => {
		const configPath = await createConfigPath();
		const dir = dirname(configPath);
		await writeExisting(configPath, validSecrets(dir));

		await handleSecretConfigSet(
			{ database: "~/vault/db.kdbx", keyfile: "relative/db.keyx", verify: false },
			{ configPath, detectExecutable: async () => null },
		);

		await expect(readDocument(configPath)).resolves.toEqual({
			version: "1",
			cdpProxyPort: 9222,
			secrets: {
				backend: "keepassxc",
				unlock: "keyfile",
				database: join(homedir(), "vault", "db.kdbx"),
				keyfile: resolve("relative/db.keyx"),
			},
		});
	});

	it("saves a detected executable and reports it", async () => {
		const configPath = await createConfigPath();
		const dir = dirname(configPath);
		const detected = join(dir, "KeePassXC", "keepassxc-cli");
		const detectExecutable = vi.fn(async () => detected);

		const result = await handleSecretConfigSet(
			{ database: join(dir, "db.kdbx"), keyfile: join(dir, "db.keyx"), verify: false },
			{ configPath, detectExecutable },
		);

		expect(result).toMatchObject({ success: true, detectedExecutable: detected });
		expect((await readDocument(configPath)).secrets).toMatchObject({ executable: detected });
	});

	it("skips detection when an executable is explicitly cleared", async () => {
		const configPath = await createConfigPath();
		const dir = dirname(configPath);
		await writeExisting(configPath, {
			...validSecrets(dir),
			executable: join(dir, "keepassxc-cli"),
		});
		const detectExecutable = vi.fn(async () => join(dir, "detected-keepassxc-cli"));

		await handleSecretConfigSet(
			{ clearExecutable: true },
			{ configPath, createBackend: () => passingBackend(), detectExecutable },
		);

		expect(detectExecutable).not.toHaveBeenCalled();
		expect((await readDocument(configPath)).secrets).not.toHaveProperty("executable");
	});

	it("rejects mutually exclusive set and clear options without writing", async () => {
		const configPath = await createConfigPath();
		const dir = dirname(configPath);
		const original = await writeExisting(configPath, validSecrets(dir));

		const result = await handleSecretConfigSet(
			{ group: "WebSculpt", clearGroup: true },
			{ configPath, createBackend: () => passingBackend(), detectExecutable: async () => null },
		);

		if (result.success) throw new Error("expected failure");
		expect(result.error.code).toBe("SECRETS_UNAVAILABLE");
		expect(result.error.message).toContain("cannot be used together");
		expect(await readFile(configPath, "utf8")).toBe(original);
	});

	it("clears configuration idempotently", async () => {
		const configPath = await createConfigPath();
		const dir = dirname(configPath);
		await writeExisting(configPath, validSecrets(dir));

		await expect(handleSecretConfigClear({ configPath })).resolves.toEqual({ success: true, cleared: true });
		await expect(handleSecretConfigClear({ configPath })).resolves.toEqual({ success: true, cleared: false });
		await expect(readDocument(configPath)).resolves.toEqual({ version: "1", cdpProxyPort: 9222 });
	});
});
