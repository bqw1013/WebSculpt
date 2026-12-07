import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	clearSecretsConfig,
	readConfigDocument,
	writeSecretsConfig,
} from "../../../../src/infra/secrets/config-store.js";
import { type KeepassxcSecretsConfig, SecretError } from "../../../../src/infra/secrets/types.js";

const faults = vi.hoisted(() => ({ failWrite: false, failRename: false }));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	const write = actual.writeFile as unknown as (path: string, data: string, options?: unknown) => Promise<void>;
	return {
		...actual,
		writeFile: async (path: string, data: string, options?: unknown) => {
			if (faults.failWrite) throw new Error("injected write failure");
			return await write(path, data, options);
		},
		rename: async (from: string, to: string) => {
			if (faults.failRename) throw new Error("injected rename failure");
			return await actual.rename(from, to);
		},
	};
});

let tempDir: string;
let configPath: string;

beforeEach(async () => {
	tempDir = await mkdtemp(join(tmpdir(), "ws-secrets-store-"));
	configPath = join(tempDir, "config.json");
	faults.failWrite = false;
	faults.failRename = false;
});

afterEach(async () => {
	await rm(tempDir, { recursive: true, force: true });
});

function secrets(overrides: Partial<KeepassxcSecretsConfig> = {}): KeepassxcSecretsConfig {
	return {
		backend: "keepassxc",
		unlock: "keyfile",
		database: join(tempDir, "db.kdbx"),
		keyfile: join(tempDir, "db.keyx"),
		...overrides,
	};
}

async function readDocument(): Promise<Record<string, unknown>> {
	return JSON.parse(await readFile(configPath, "utf8")) as Record<string, unknown>;
}

async function expectUnavailable(promise: Promise<unknown>): Promise<void> {
	const error = await promise.then(
		() => {
			throw new Error("expected the promise to reject with SECRETS_UNAVAILABLE");
		},
		(reason: unknown) => reason,
	);
	expect(error).toBeInstanceOf(SecretError);
	expect((error as SecretError).code).toBe("SECRETS_UNAVAILABLE");
}

describe("readConfigDocument", () => {
	it("returns null for an absent file", async () => {
		await expect(readConfigDocument(configPath)).resolves.toBeNull();
	});

	it("rejects invalid JSON and non-object roots", async () => {
		await writeFile(configPath, "{ not json", "utf8");
		await expectUnavailable(readConfigDocument(configPath));

		await writeFile(configPath, "[]", "utf8");
		await expectUnavailable(readConfigDocument(configPath));
	});
});

describe("writeSecretsConfig", () => {
	it("initializes version 1 when the file does not exist", async () => {
		await writeSecretsConfig(secrets(), configPath);

		await expect(readDocument()).resolves.toEqual({ version: "1", secrets: secrets() });
		expect(await readdir(tempDir)).toEqual(["config.json"]);
	});

	it("preserves unrelated fields and replaces the secrets section", async () => {
		await writeFile(
			configPath,
			JSON.stringify({ version: "1", cdpProxyPort: 9222, secrets: { ...secrets(), group: "Old" } }),
			"utf8",
		);

		await writeSecretsConfig(secrets({ group: "New" }), configPath);

		await expect(readDocument()).resolves.toEqual({
			version: "1",
			cdpProxyPort: 9222,
			secrets: secrets({ group: "New" }),
		});
	});

	it("does not overwrite a corrupted file", async () => {
		const corrupted = '{"secrets": {';
		await writeFile(configPath, corrupted, "utf8");

		await expectUnavailable(writeSecretsConfig(secrets(), configPath));

		expect(await readFile(configPath, "utf8")).toBe(corrupted);
		expect(await readdir(tempDir)).toEqual(["config.json"]);
	});

	it("leaves the original file unchanged when writing fails", async () => {
		const original = JSON.stringify({ version: "1", cdpProxyPort: 9222 });
		await writeFile(configPath, original, "utf8");
		faults.failWrite = true;

		await expectUnavailable(writeSecretsConfig(secrets(), configPath));

		expect(await readFile(configPath, "utf8")).toBe(original);
		expect(await readdir(tempDir)).toEqual(["config.json"]);
	});

	it("leaves the original file unchanged and removes the temporary file when rename fails", async () => {
		const original = JSON.stringify({ version: "1", cdpProxyPort: 9222 });
		await writeFile(configPath, original, "utf8");
		faults.failRename = true;

		await expectUnavailable(writeSecretsConfig(secrets(), configPath));

		expect(await readFile(configPath, "utf8")).toBe(original);
		expect(await readdir(tempDir)).toEqual(["config.json"]);
	});
});

describe("clearSecretsConfig", () => {
	it("removes only the secrets field and reports the change", async () => {
		await writeFile(configPath, JSON.stringify({ version: "1", cdpProxyPort: 9222, secrets: secrets() }), "utf8");

		await expect(clearSecretsConfig(configPath)).resolves.toBe(true);
		await expect(readDocument()).resolves.toEqual({ version: "1", cdpProxyPort: 9222 });
	});

	it("removes a structurally invalid secrets section", async () => {
		await writeFile(configPath, JSON.stringify({ version: "1", secrets: "broken" }), "utf8");

		await expect(clearSecretsConfig(configPath)).resolves.toBe(true);
		await expect(readDocument()).resolves.toEqual({ version: "1" });
	});

	it("does not create a file when nothing is configured", async () => {
		await expect(clearSecretsConfig(configPath)).resolves.toBe(false);
		expect(await readdir(tempDir)).toEqual([]);
	});

	it("does not rewrite a file without a secrets section", async () => {
		const original = JSON.stringify({ version: "1", cdpProxyPort: 9222 });
		await writeFile(configPath, original, "utf8");

		await expect(clearSecretsConfig(configPath)).resolves.toBe(false);
		expect(await readFile(configPath, "utf8")).toBe(original);
	});

	it("does not clear a corrupted file", async () => {
		const corrupted = "{ not json";
		await writeFile(configPath, corrupted, "utf8");

		await expectUnavailable(clearSecretsConfig(configPath));
		expect(await readFile(configPath, "utf8")).toBe(corrupted);
	});
});
