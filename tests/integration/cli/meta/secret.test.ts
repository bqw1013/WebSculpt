import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ResolvedCommand } from "../../../../src/cli/engine/contract.js";
import type { CommandRegistry } from "../../../../src/cli/engine/registry.js";
import { handleSecretCheck } from "../../../../src/cli/meta/secret/check.js";
import {
	handleSecretConfigClear,
	handleSecretConfigSet,
	handleSecretConfigShow,
} from "../../../../src/cli/meta/secret/config.js";
import { handleSecretList } from "../../../../src/cli/meta/secret/list.js";
import {
	renderSecretCheckFailureOutcome,
	renderSecretCheckSuccess,
	renderSecretConfigClear,
	renderSecretConfigSet,
	renderSecretConfigShow,
	renderSecretList,
} from "../../../../src/cli/meta/secret/render.js";
import { renderOutput } from "../../../../src/cli/output/index.js";
import {
	type KeepassxcSecretsConfig,
	type SecretEntry,
	SecretError,
	type SecretsBackend,
} from "../../../../src/infra/secrets/types.js";

const registry = {
	listAll: vi.fn<() => ResolvedCommand[]>(() => []),
	find: vi.fn<(domain: string, action: string) => ResolvedCommand | null>(() => null),
} satisfies CommandRegistry;

const tempDirs: string[] = [];

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map(async (dir) => await rm(dir, { recursive: true, force: true })));
});

beforeEach(() => {
	vi.clearAllMocks();
	registry.listAll.mockReturnValue([]);
});

async function writeSecretsConfig(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "websculpt-secret-"));
	tempDirs.push(dir);
	const configPath = join(dir, "config.json");
	await writeFile(
		configPath,
		JSON.stringify({
			version: "1",
			secrets: {
				backend: "keepassxc",
				unlock: "keyfile",
				database: join(dir, "vault.kdbx"),
				keyfile: join(dir, "vault.keyx"),
			},
		}),
		"utf8",
	);
	return configPath;
}

function buildCommand(domain: string, action: string, secrets?: unknown): ResolvedCommand {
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
		source: "user",
		runtime: "browser",
	};
}

function backendWith(
	entries: SecretEntry[],
	missingDomains: string[] = [],
	listEntries = vi.fn(async () => entries),
): (config: KeepassxcSecretsConfig) => SecretsBackend {
	return () => ({
		probe: async () => {},
		listEntries,
		readDomain: async (domain, fields) =>
			missingDomains.includes(domain)
				? { status: "missing", values: {}, missing: [...fields] }
				: { status: "ok", values: {}, missing: [] },
	});
}

describe("secret list", () => {
	it("renders sorted entries with field names as JSON", async () => {
		const configPath = await writeSecretsConfig();
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		const result = await handleSecretList({
			configPath,
			createBackend: backendWith([
				{ domain: "reddit", fields: ["password", "username"] },
				{ domain: "github", fields: ["totp", "password", "username"] },
			]),
		});
		renderOutput(result, "json", renderSecretList);

		expect(JSON.parse(String(logSpy.mock.calls[0]?.[0]))).toEqual({
			success: true,
			backend: "keepassxc",
			entries: [
				{ domain: "github", fields: ["username", "password", "totp"] },
				{ domain: "reddit", fields: ["username", "password"] },
			],
		});
		logSpy.mockRestore();
	});

	it("reports a corrupted configuration as SECRETS_UNAVAILABLE", async () => {
		const dir = await mkdtemp(join(tmpdir(), "websculpt-secret-"));
		tempDirs.push(dir);
		const configPath = join(dir, "config.json");
		await writeFile(configPath, "{ not json", "utf8");
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		const result = await handleSecretList({ configPath });
		renderOutput(result, "json", renderSecretList);

		const payload = JSON.parse(String(logSpy.mock.calls[0]?.[0]));
		expect(payload.success).toBe(false);
		expect(payload.error.code).toBe("SECRETS_UNAVAILABLE");
		expect(process.exitCode).toBe(1);
		process.exitCode = undefined;
		logSpy.mockRestore();
	});

	it("renders an explicit message for an empty backend", async () => {
		const configPath = await writeSecretsConfig();
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		renderOutput(await handleSecretList({ configPath, createBackend: backendWith([]) }), "human", renderSecretList);

		expect(logSpy).toHaveBeenCalledWith("No credential entries found in the configured KeePassXC database.");
		logSpy.mockRestore();
	});
});

describe("secret check", () => {
	it("renders a ready backend and per-domain results in human mode", async () => {
		const configPath = await writeSecretsConfig();
		registry.listAll.mockReturnValue([buildCommand("github", "login", { required: ["username", "password"] })]);
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		const result = await handleSecretCheck(registry, undefined, {
			configPath,
			createBackend: backendWith([{ domain: "github", fields: ["username", "password"] }]),
		});
		renderOutput(result, "human", renderSecretCheckSuccess, renderSecretCheckFailureOutcome);

		expect(registry.listAll).toHaveBeenCalled();
		expect(logSpy).toHaveBeenNthCalledWith(1, "backend: keepassxc (ready)");
		expect(logSpy).toHaveBeenNthCalledWith(2, "  github: ok");
		logSpy.mockRestore();
	});

	it("keeps other results when one domain is missing", async () => {
		const configPath = await writeSecretsConfig();
		registry.listAll.mockReturnValue([
			buildCommand("github", "login", { required: ["username"] }),
			buildCommand("reddit", "login", { required: ["username", "password"] }),
		]);
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		const result = await handleSecretCheck(registry, undefined, {
			configPath,
			createBackend: backendWith([{ domain: "github", fields: ["username"] }], ["reddit"]),
		});
		renderOutput(result, "human", renderSecretCheckSuccess, renderSecretCheckFailureOutcome);

		expect(logSpy).toHaveBeenNthCalledWith(1, "SECRET_NOT_FOUND: Missing required credentials for 1 domain: reddit");
		expect(logSpy).toHaveBeenNthCalledWith(2, "  github: ok");
		expect(logSpy).toHaveBeenNthCalledWith(3, "  reddit: missing (username, password)");
		expect(process.exitCode).toBe(1);
		process.exitCode = undefined;
		logSpy.mockRestore();
	});

	it("returns VALIDATION_ERROR without reading the backend for an invalid declaration", async () => {
		const configPath = await writeSecretsConfig();
		registry.listAll.mockReturnValue([buildCommand("broken", "login", { required: ["bogus"] })]);
		const listEntries = vi.fn(async () => [] as SecretEntry[]);
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		const result = await handleSecretCheck(registry, undefined, {
			configPath,
			createBackend: backendWith([], [], listEntries),
		});
		renderOutput(result, "human", renderSecretCheckSuccess, renderSecretCheckFailureOutcome);

		expect(logSpy).toHaveBeenNthCalledWith(
			1,
			"VALIDATION_ERROR: Invalid secrets declaration(s) in 1 command(s): broken/login",
		);
		expect(listEntries).not.toHaveBeenCalled();
		logSpy.mockRestore();
	});

	it("verifies a filtered domain that has no declaration", async () => {
		const configPath = await writeSecretsConfig();
		registry.listAll.mockReturnValue([]);
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		const result = await handleSecretCheck(registry, "github", {
			configPath,
			createBackend: backendWith([]),
		});
		renderOutput(result, "human", renderSecretCheckSuccess, renderSecretCheckFailureOutcome);

		expect(logSpy).toHaveBeenNthCalledWith(1, "backend: keepassxc (ready)");
		expect(logSpy).toHaveBeenNthCalledWith(2, "  github: ok");
		logSpy.mockRestore();
	});
});

describe("secret config", () => {
	async function createConfigPath(): Promise<string> {
		const dir = await mkdtemp(join(tmpdir(), "websculpt-secret-config-"));
		tempDirs.push(dir);
		return join(dir, "config.json");
	}

	it("writes a first configuration with --no-verify in human mode", async () => {
		const configPath = await createConfigPath();
		const dir = dirname(configPath);
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		const result = await handleSecretConfigSet(
			{ database: join(dir, "vault.kdbx"), keyfile: join(dir, "vault.keyx"), verify: false },
			{ configPath, detectExecutable: async () => null },
		);
		renderOutput(result, "human", renderSecretConfigSet);

		expect(logSpy).toHaveBeenNthCalledWith(1, "secrets: saved (verification skipped)");
		expect(logSpy).toHaveBeenNthCalledWith(2, "backend: keepassxc");
		expect(logSpy).toHaveBeenNthCalledWith(3, "unlock: keyfile");
		const document = JSON.parse(await readFile(configPath, "utf8")) as Record<string, unknown>;
		expect(document.version).toBe("1");
		logSpy.mockRestore();
	});

	it("renders a saved configuration", async () => {
		const configPath = await writeSecretsConfig();
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		const result = await handleSecretConfigShow({ configPath });
		renderOutput(result, "human", renderSecretConfigShow);

		const dir = dirname(configPath);
		expect(logSpy).toHaveBeenNthCalledWith(1, "backend: keepassxc");
		expect(logSpy).toHaveBeenNthCalledWith(2, "unlock: keyfile");
		expect(logSpy).toHaveBeenNthCalledWith(3, `database: ${join(dir, "vault.kdbx")}`);
		expect(logSpy).toHaveBeenNthCalledWith(4, `keyfile: ${join(dir, "vault.keyx")}`);
		logSpy.mockRestore();
	});

	it("renders an actionable message when unconfigured", async () => {
		const configPath = await createConfigPath();
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		renderOutput(await handleSecretConfigShow({ configPath }), "human", renderSecretConfigShow);

		expect(logSpy).toHaveBeenNthCalledWith(1, "secrets: not configured");
		expect(logSpy).toHaveBeenNthCalledWith(
			2,
			'Run "websculpt secret config set --database <path> --keyfile <path>" to configure it.',
		);
		logSpy.mockRestore();
	});

	it("clears idempotently", async () => {
		const configuredPath = await writeSecretsConfig();
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		renderOutput(await handleSecretConfigClear({ configPath: configuredPath }), "human", renderSecretConfigClear);
		renderOutput(await handleSecretConfigClear({ configPath: configuredPath }), "human", renderSecretConfigClear);

		expect(logSpy).toHaveBeenNthCalledWith(1, "secrets: cleared");
		expect(logSpy).toHaveBeenNthCalledWith(2, "secrets: nothing to clear");
		logSpy.mockRestore();
	});

	it("keeps the file unchanged when the probe fails", async () => {
		const configPath = await writeSecretsConfig();
		const original = await readFile(configPath, "utf8");
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		const result = await handleSecretConfigSet(
			{ database: join(dirname(configPath), "other.kdbx") },
			{
				configPath,
				createBackend: () => ({
					probe: async () => {
						throw new SecretError("SECRETS_UNAVAILABLE", "probe failed");
					},
				}),
			},
		);
		renderOutput(result, "json", renderSecretConfigSet);

		const payload = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as { success: boolean; error: { code: string } };
		expect(payload.success).toBe(false);
		expect(payload.error.code).toBe("SECRETS_UNAVAILABLE");
		expect(process.exitCode).toBe(1);
		process.exitCode = undefined;
		expect(await readFile(configPath, "utf8")).toBe(original);
		logSpy.mockRestore();
	});

	it("fails on a corrupted configuration without overwriting it", async () => {
		const configPath = await createConfigPath();
		const corrupted = "{ not json";
		await writeFile(configPath, corrupted, "utf8");
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		const result = await handleSecretConfigClear({ configPath });
		renderOutput(result, "human", renderSecretConfigClear);

		expect(logSpy).toHaveBeenNthCalledWith(1, expect.stringContaining("SECRETS_UNAVAILABLE"));
		expect(process.exitCode).toBe(1);
		process.exitCode = undefined;
		expect(await readFile(configPath, "utf8")).toBe(corrupted);
		logSpy.mockRestore();
	});
});
