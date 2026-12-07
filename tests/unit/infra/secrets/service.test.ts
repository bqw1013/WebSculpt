import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSecretsService, createSecretsServiceFromBackend } from "../../../../src/infra/secrets/service.js";
import {
	type DomainReadResult,
	type KeepassxcSecretsConfig,
	type SecretEntry,
	type SecretField,
	type SecretsBackend,
	secretsUnavailable,
} from "../../../../src/infra/secrets/types.js";

interface ReadCall {
	domain: string;
	fields: SecretField[];
	signal?: AbortSignal;
}

function createFakeBackend(results: Record<string, DomainReadResult>, entries: SecretEntry[] = []) {
	const reads: ReadCall[] = [];
	let listCalls = 0;
	let probeCalls = 0;

	const backend: SecretsBackend = {
		async probe(signal) {
			probeCalls++;
			expect(signal).toBeUndefined();
		},
		async listEntries(signal) {
			listCalls++;
			expect(signal).toBeUndefined();
			return entries;
		},
		async readDomain(domain, fields, signal) {
			reads.push({ domain, fields: [...fields], signal });
			return results[domain] ?? { status: "missing", values: {}, missing: [...fields] };
		},
	};

	return {
		backend,
		reads,
		listCalls: () => listCalls,
		probeCalls: () => probeCalls,
	};
}

describe("createSecretsServiceFromBackend checkDomain", () => {
	it("reports ok when every required field is present", async () => {
		const { backend } = createFakeBackend({
			github: { status: "ok", values: { username: "u", password: "p" }, missing: [] },
		});
		const service = createSecretsServiceFromBackend(backend);

		await expect(service.checkDomain("github", ["username", "password"])).resolves.toEqual({
			domain: "github",
			status: "ok",
		});
	});

	it("reports only the required fields that are absent", async () => {
		const { backend } = createFakeBackend({
			github: { status: "ok", values: { username: "u" }, missing: ["password"] },
		});
		const service = createSecretsServiceFromBackend(backend);

		await expect(service.checkDomain("github", ["username", "password"])).resolves.toEqual({
			domain: "github",
			status: "missing",
			missing: ["password"],
		});
	});

	it("treats a duplicate record as missing with every required field", async () => {
		const { backend } = createFakeBackend({
			github: { status: "duplicate", values: {}, missing: ["username", "password"] },
		});
		const service = createSecretsServiceFromBackend(backend);

		await expect(service.checkDomain("github", ["username", "password"])).resolves.toEqual({
			domain: "github",
			status: "missing",
			missing: ["username", "password"],
		});
	});
});

describe("createSecretsServiceFromBackend checkAll", () => {
	it("checks only the required fields supplied by the caller", async () => {
		const { backend, reads, listCalls, probeCalls } = createFakeBackend({
			github: { status: "ok", values: { username: "u" }, missing: [] },
		});
		const service = createSecretsServiceFromBackend(backend);

		await service.checkAll(new Map([["github", ["username"] as SecretField[]]]));

		expect(reads).toEqual([{ domain: "github", fields: ["username"], signal: undefined }]);
		expect(probeCalls()).toBe(1);
		// Availability is verified with a probe, not by reading every entry's fields.
		expect(listCalls()).toBe(0);
	});

	it("continues checking later domains after one domain is missing", async () => {
		const { backend } = createFakeBackend({
			alpha: { status: "missing", values: {}, missing: ["username"] },
			beta: { status: "ok", values: { username: "u", password: "p" }, missing: [] },
		});
		const service = createSecretsServiceFromBackend(backend);

		await expect(
			service.checkAll(
				new Map<string, SecretField[]>([
					["beta", ["username", "password"]],
					["alpha", ["username"]],
				]),
			),
		).resolves.toEqual([
			{ domain: "alpha", status: "missing", missing: ["username"] },
			{ domain: "beta", status: "ok" },
		]);
	});

	it("stops when the backend itself is unavailable", async () => {
		let reads = 0;
		const backend: SecretsBackend = {
			async probe() {
				throw secretsUnavailable("KeePassXC could not list database entries.");
			},
			async listEntries() {
				return [];
			},
			async readDomain() {
				reads++;
				return { status: "ok", values: {}, missing: [] };
			},
		};
		const service = createSecretsServiceFromBackend(backend);

		await expect(service.checkAll(new Map([["github", ["username"] as SecretField[]]]))).rejects.toMatchObject({
			code: "SECRETS_UNAVAILABLE",
		});
		expect(reads).toBe(0);
	});
});

describe("createSecretsServiceFromBackend list and readDomain", () => {
	it("lists entries from the backend", async () => {
		const entries: SecretEntry[] = [{ domain: "github", fields: ["username", "password"] }];
		const { backend, listCalls } = createFakeBackend({}, entries);
		const service = createSecretsServiceFromBackend(backend);

		await expect(service.list()).resolves.toEqual(entries);
		expect(listCalls()).toBe(1);
	});

	it("forwards only the requested domain and fields", async () => {
		const { backend, reads } = createFakeBackend({
			github: { status: "ok", values: { totp: "123456" }, missing: [] },
		});
		const service = createSecretsServiceFromBackend(backend);
		const controller = new AbortController();

		await expect(service.readDomain("github", ["totp"], controller.signal)).resolves.toEqual({
			status: "ok",
			values: { totp: "123456" },
			missing: [],
		});
		expect(reads).toEqual([{ domain: "github", fields: ["totp"], signal: controller.signal }]);
	});
});

describe("createSecretsService", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "ws-secrets-service-"));
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("throws SECRETS_UNAVAILABLE with a configuration hint when the config file does not exist", async () => {
		await expect(createSecretsService({ configPath: join(tempDir, "absent.json") })).rejects.toMatchObject({
			code: "SECRETS_UNAVAILABLE",
			message: expect.stringContaining("websculpt secret config set"),
		});
	});

	it("throws SECRETS_UNAVAILABLE when the config has no secrets section", async () => {
		const configPath = join(tempDir, "config.json");
		writeFileSync(configPath, JSON.stringify({ theme: "dark" }), "utf8");

		await expect(createSecretsService({ configPath })).rejects.toMatchObject({
			code: "SECRETS_UNAVAILABLE",
			message: expect.stringContaining("websculpt secret config set"),
		});
	});

	it("passes the parsed config to the injected backend factory", async () => {
		const database = join(tempDir, "db.kdbx");
		const keyfile = join(tempDir, "db.keyx");
		const configPath = join(tempDir, "config.json");
		writeFileSync(
			configPath,
			JSON.stringify({ secrets: { backend: "keepassxc", unlock: "keyfile", database, keyfile } }),
			"utf8",
		);

		const received: KeepassxcSecretsConfig[] = [];
		const { backend } = createFakeBackend({});
		const service = await createSecretsService({
			configPath,
			createBackend: (config) => {
				received.push(config);
				return backend;
			},
		});

		expect(received).toEqual([{ backend: "keepassxc", unlock: "keyfile", database, keyfile }]);
		await expect(service.list()).resolves.toEqual([]);
	});
});
