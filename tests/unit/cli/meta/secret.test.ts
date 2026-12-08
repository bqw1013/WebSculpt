import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ResolvedCommand } from "../../../../src/cli/engine/contract.js";
import { buildSecretRequirements } from "../../../../src/cli/meta/secret/check.js";
import { handleSecretConfigSet, handleSecretConfigShow } from "../../../../src/cli/meta/secret/config.js";
import type { KeepassxcSecretsConfig } from "../../../../src/infra/secrets/types.js";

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

describe("buildSecretRequirements", () => {
	it("keeps user commands over overridden builtins and merges required fields per domain", () => {
		const { requirements, invalidCommands } = buildSecretRequirements([
			buildCommand("github", "login", { required: ["username"] }, "builtin"),
			buildCommand("github", "login", { required: ["password"] }, "user"),
			buildCommand("github", "status", { required: ["totp"], optional: ["username"] }),
		]);

		expect(invalidCommands).toEqual([]);
		expect(requirements).toEqual(new Map([["github", ["password", "totp"]]]));
	});

	it("checks required fields but ignores optional ones", () => {
		const { requirements } = buildSecretRequirements([
			buildCommand("github", "login", { required: ["username"], optional: ["totp"] }),
		]);

		expect(requirements).toEqual(new Map([["github", ["username"]]]));
	});

	it("skips domains that only declare optional fields", () => {
		const { requirements } = buildSecretRequirements([buildCommand("github", "login", { optional: ["totp"] })]);

		expect(requirements).toEqual(new Map());
	});

	it.each([
		["an object", {}],
		["a number", 42],
		["a boolean", true],
		["a string", "password"],
	])("reports an invalid declaration instead of crashing when required is %s", (_name, required) => {
		const { requirements, invalidCommands } = buildSecretRequirements([
			buildCommand("broken", "login", { required }),
		]);

		expect(invalidCommands).toEqual(["broken/login"]);
		expect(requirements.size).toBe(0);
	});

	it("reports an invalid declaration for a null secrets value", () => {
		const { invalidCommands } = buildSecretRequirements([buildCommand("broken", "login", null)]);

		expect(invalidCommands).toEqual(["broken/login"]);
	});

	it("reports an invalid declaration on a filtered domain", () => {
		const { invalidCommands } = buildSecretRequirements(
			[buildCommand("github", "login", { required: { password: true } })],
			"github",
		);

		expect(invalidCommands).toEqual(["github/login"]);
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
});
