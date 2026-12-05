import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { expandHomePath, readSecretsConfig } from "../../../../src/infra/secrets/config.js";
import { SecretError } from "../../../../src/infra/secrets/types.js";

let tempDir: string;

beforeEach(async () => {
	tempDir = await mkdtemp(join(tmpdir(), "ws-secrets-config-"));
});

afterEach(async () => {
	await rm(tempDir, { recursive: true, force: true });
});

async function writeConfig(value: unknown): Promise<string> {
	const configPath = join(tempDir, "config.json");
	await writeFile(configPath, JSON.stringify(value), "utf8");
	return configPath;
}

async function writeRawConfig(raw: string): Promise<string> {
	const configPath = join(tempDir, "config.json");
	await writeFile(configPath, raw, "utf8");
	return configPath;
}

function validSecrets(): Record<string, unknown> {
	return {
		backend: "keepassxc",
		unlock: "keyfile",
		database: join(tempDir, "db.kdbx"),
		keyfile: join(tempDir, "db.keyx"),
	};
}

async function expectUnavailable(promise: Promise<unknown>): Promise<Error> {
	const error = await promise.then(
		() => {
			throw new Error("expected the promise to reject with SECRETS_UNAVAILABLE");
		},
		(reason: unknown) => reason,
	);
	expect(error).toBeInstanceOf(SecretError);
	expect((error as SecretError).code).toBe("SECRETS_UNAVAILABLE");
	return error as Error;
}

describe("expandHomePath", () => {
	it("expands a leading tilde to the home directory", () => {
		expect(expandHomePath("~")).toBe(homedir());
		expect(expandHomePath("~/db.kdbx")).toBe(join(homedir(), "db.kdbx"));
		expect(expandHomePath("~\\db.kdbx")).toBe(join(homedir(), "db.kdbx"));
	});

	it("returns absolute and relative paths unchanged", () => {
		const absolute = join(tempDir, "db.kdbx");
		expect(expandHomePath(absolute)).toBe(absolute);
		expect(expandHomePath("relative/db.kdbx")).toBe("relative/db.kdbx");
	});
});

describe("readSecretsConfig", () => {
	it("accepts a keyfile config and expands ~ in both paths", async () => {
		const configPath = await writeConfig({
			secrets: {
				backend: "keepassxc",
				unlock: "keyfile",
				database: "~/vault/db.kdbx",
				keyfile: "~/.keys/db.keyx",
			},
		});

		await expect(readSecretsConfig(configPath)).resolves.toEqual({
			backend: "keepassxc",
			unlock: "keyfile",
			database: join(homedir(), "vault", "db.kdbx"),
			keyfile: join(homedir(), ".keys", "db.keyx"),
		});
	});

	it("accepts optional group and executable alongside absolute paths", async () => {
		const executable = join(tempDir, "keepassxc-cli");
		const configPath = await writeConfig({ secrets: { ...validSecrets(), group: "WebSculpt", executable } });

		await expect(readSecretsConfig(configPath)).resolves.toEqual({
			...validSecrets(),
			group: "WebSculpt",
			executable,
		});
	});

	it("treats a missing config file as not configured", async () => {
		await expect(readSecretsConfig(join(tempDir, "absent.json"))).resolves.toBeNull();
	});

	it("treats a config without a secrets section as not configured", async () => {
		const configPath = await writeConfig({ theme: "dark" });
		await expect(readSecretsConfig(configPath)).resolves.toBeNull();
	});

	it("rejects invalid JSON", async () => {
		const configPath = await writeRawConfig('{"secrets": {');
		const error = await expectUnavailable(readSecretsConfig(configPath));
		expect(error.message).toContain("not valid JSON");
	});

	it("rejects a config whose root is not an object", async () => {
		const configPath = await writeRawConfig("[]");
		await expectUnavailable(readSecretsConfig(configPath));
	});

	it.each([
		["a string", "keepassxc"],
		["an array", []],
		["null", null],
	])("rejects secrets that is %s", async (_label, secrets) => {
		const configPath = await writeConfig({ secrets });
		await expectUnavailable(readSecretsConfig(configPath));
	});

	it("rejects an unsupported backend", async () => {
		const configPath = await writeConfig({ secrets: { ...validSecrets(), backend: "bitwarden" } });
		const error = await expectUnavailable(readSecretsConfig(configPath));
		expect(error.message).toContain('"secrets.backend"');
	});

	it("rejects an unsupported unlock mode", async () => {
		const configPath = await writeConfig({ secrets: { ...validSecrets(), unlock: "password" } });
		const error = await expectUnavailable(readSecretsConfig(configPath));
		expect(error.message).toContain('"secrets.unlock"');
	});

	it.each([
		["database is a number", { database: 42 }],
		["database is empty", { database: "   " }],
		["keyfile is null", { keyfile: null }],
		["group is empty", { group: "" }],
		["group is not a string", { group: 7 }],
		["executable is not a string", { executable: true }],
	])("rejects invalid field types: %s", async (_label, overrides) => {
		const configPath = await writeConfig({ secrets: { ...validSecrets(), ...overrides } });
		await expectUnavailable(readSecretsConfig(configPath));
	});

	it.each([
		["database", { database: "relative/db.kdbx" }],
		["keyfile", { keyfile: "relative/db.keyx" }],
		["executable", { executable: "keepassxc-cli" }],
	])("rejects a relative %s path", async (field, overrides) => {
		const configPath = await writeConfig({ secrets: { ...validSecrets(), ...overrides } });
		const error = await expectUnavailable(readSecretsConfig(configPath));
		expect(error.message).toContain(`"${field}"`);
	});

	it("does not leak credential values into the error message", async () => {
		const configPath = await writeConfig({
			secrets: {
				...validSecrets(),
				database: "relative/db.kdbx",
				password: "hunter2-secret",
			},
		});

		const error = await expectUnavailable(readSecretsConfig(configPath));
		expect(error.message).not.toContain("hunter2-secret");
	});
});
