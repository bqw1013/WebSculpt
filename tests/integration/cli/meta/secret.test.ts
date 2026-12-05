import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ResolvedCommand } from "../../../../src/cli/engine/contract.js";
import type { KeepassxcSecretsConfig, SecretEntry, SecretsBackend } from "../../../../src/infra/secrets/types.js";

const mocks = vi.hoisted(() => ({
	listAllCommands: vi.fn<() => ResolvedCommand[]>(),
}));

vi.mock("../../../../src/cli/engine/registry.js", () => ({
	listAllCommands: mocks.listAllCommands,
}));

import { handleSecretCheck } from "../../../../src/cli/meta/secret/check.js";
import { handleSecretList } from "../../../../src/cli/meta/secret/list.js";
import { renderOutput } from "../../../../src/cli/output.js";

const tempDirs: string[] = [];

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map(async (dir) => await rm(dir, { recursive: true, force: true })));
});

beforeEach(() => {
	vi.clearAllMocks();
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
		renderOutput(result, "json");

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
		renderOutput(result, "json");

		const payload = JSON.parse(String(logSpy.mock.calls[0]?.[0]));
		expect(payload.success).toBe(false);
		expect(payload.error.code).toBe("SECRETS_UNAVAILABLE");
		expect(process.exitCode).toBe(1);
		process.exitCode = undefined;
		logSpy.mockRestore();
	});
});

describe("secret check", () => {
	it("renders a ready backend and per-domain results in human mode", async () => {
		const configPath = await writeSecretsConfig();
		mocks.listAllCommands.mockReturnValue([buildCommand("github", "login", { required: ["username", "password"] })]);
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		const result = await handleSecretCheck(undefined, {
			configPath,
			createBackend: backendWith([{ domain: "github", fields: ["username", "password"] }]),
		});
		renderOutput(result, "human");

		expect(logSpy).toHaveBeenNthCalledWith(1, "backend: keepassxc (ready)");
		expect(logSpy).toHaveBeenNthCalledWith(2, "  github: ok");
		logSpy.mockRestore();
	});

	it("keeps other results when one domain is missing", async () => {
		const configPath = await writeSecretsConfig();
		mocks.listAllCommands.mockReturnValue([
			buildCommand("github", "login", { required: ["username"] }),
			buildCommand("reddit", "login", { required: ["username", "password"] }),
		]);
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		const result = await handleSecretCheck(undefined, {
			configPath,
			createBackend: backendWith([{ domain: "github", fields: ["username"] }], ["reddit"]),
		});
		renderOutput(result, "human");

		expect(logSpy).toHaveBeenNthCalledWith(1, "SECRET_NOT_FOUND: Missing required credentials for 1 domain: reddit");
		expect(logSpy).toHaveBeenNthCalledWith(2, "  github: ok");
		expect(logSpy).toHaveBeenNthCalledWith(3, "  reddit: missing (username, password)");
		expect(process.exitCode).toBe(1);
		process.exitCode = undefined;
		logSpy.mockRestore();
	});

	it("returns VALIDATION_ERROR without reading the backend for an invalid declaration", async () => {
		const configPath = await writeSecretsConfig();
		mocks.listAllCommands.mockReturnValue([buildCommand("broken", "login", { required: ["bogus"] })]);
		const listEntries = vi.fn(async () => [] as SecretEntry[]);
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		const result = await handleSecretCheck(undefined, {
			configPath,
			createBackend: backendWith([], [], listEntries),
		});
		renderOutput(result, "human");

		expect(logSpy).toHaveBeenNthCalledWith(
			1,
			"VALIDATION_ERROR: Invalid secrets declaration(s) in 1 command(s): broken/login",
		);
		expect(listEntries).not.toHaveBeenCalled();
		logSpy.mockRestore();
	});

	it("verifies a filtered domain that has no declaration", async () => {
		const configPath = await writeSecretsConfig();
		mocks.listAllCommands.mockReturnValue([]);
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		const result = await handleSecretCheck("github", {
			configPath,
			createBackend: backendWith([]),
		});
		renderOutput(result, "human");

		expect(logSpy).toHaveBeenNthCalledWith(1, "backend: keepassxc (ready)");
		expect(logSpy).toHaveBeenNthCalledWith(2, "  github: ok");
		logSpy.mockRestore();
	});
});
