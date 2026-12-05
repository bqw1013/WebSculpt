import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createKeepassxcBackend } from "../../../../src/infra/secrets/keepassxc.js";
import { createSecretsService } from "../../../../src/infra/secrets/service.js";
import type { KeepassxcSecretsConfig, SecretField } from "../../../../src/infra/secrets/types.js";

const TOTP_IMPORT_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<KeePassFile>
  <Meta><Generator>KeePassXC</Generator></Meta>
  <Root>
    <Group>
      <UUID>AAECAwQFBgcICQoLDA0ODw==</UUID>
      <Name>WebSculpt</Name>
      <Entry>
        <UUID>AQEBAQEBAQEBAQEBAQEBAQ==</UUID>
        <String><Key>Title</Key><Value>github</Value></String>
        <String><Key>UserName</Key><Value>test-user</Value></String>
        <String><Key>Password</Key><Value>not-a-real-password</Value></String>
        <String><Key>otp</Key><Value>otpauth://totp/WebSculpt:test-user?secret=JBSWY3DPEHPK3PXP</Value></String>
      </Entry>
    </Group>
  </Root>
</KeePassFile>
`;

interface CliResult {
	status: number;
	stdout: string;
	stderr: string;
}

function runCli(args: string[]): CliResult {
	const result = spawnSync("keepassxc-cli", args, { encoding: "utf8" });
	return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function detectKeepassxc(): boolean {
	try {
		return runCli(["--version"]).status === 0;
	} catch {
		return false;
	}
}

const keepassxcAvailable = detectKeepassxc();

describe.skipIf(!keepassxcAvailable)("KeePassXC backend integration", () => {
	let tempDir: string;
	let config: KeepassxcSecretsConfig;
	let totpConfig: KeepassxcSecretsConfig | null = null;

	beforeAll(() => {
		tempDir = mkdtempSync(join(tmpdir(), "ws-keepassxc-it-"));

		const keyfile = join(tempDir, "db.keyx");
		const database = join(tempDir, "db.kdbx");
		writeFileSync(keyfile, randomBytes(32));

		expect(runCli(["db-create", "--set-key-file", keyfile, "--decryption-time", "100", database]).status).toBe(0);
		expect(runCli(["mkdir", "-q", "-k", keyfile, "--no-password", database, "WebSculpt"]).status).toBe(0);
		expect(
			runCli(["add", "-q", "-k", keyfile, "--no-password", "-u", "test-user", "-g", database, "WebSculpt/github"])
				.status,
		).toBe(0);
		expect(runCli(["add", "-q", "-k", keyfile, "--no-password", "-g", database, "WebSculpt/nouser"]).status).toBe(0);

		config = { backend: "keepassxc", unlock: "keyfile", database, keyfile, group: "WebSculpt" };

		// TOTP can only be configured through XML import, so this database is optional.
		const totpKeyfile = join(tempDir, "totp.keyx");
		const totpDatabase = join(tempDir, "totp.kdbx");
		const totpXml = join(tempDir, "totp-import.xml");
		writeFileSync(totpKeyfile, randomBytes(32));
		writeFileSync(totpXml, TOTP_IMPORT_XML, "utf8");
		const imported = runCli([
			"import",
			"-q",
			"--set-key-file",
			totpKeyfile,
			"--decryption-time",
			"100",
			totpXml,
			totpDatabase,
		]);
		if (imported.status === 0) {
			// Older CLI versions flatten imported groups to the database root.
			const rootTitles = runCli(["ls", "-q", "-k", totpKeyfile, "--no-password", totpDatabase]).stdout.split(
				/\r?\n/,
			);
			const atRoot = rootTitles.some((line) => line.trim() === "github");
			totpConfig = {
				backend: "keepassxc",
				unlock: "keyfile",
				database: totpDatabase,
				keyfile: totpKeyfile,
				...(atRoot ? {} : { group: "WebSculpt" }),
			};
		}
	});

	afterAll(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("lists direct child entries and the fields each one provides", async () => {
		const backend = createKeepassxcBackend({ config });
		const entries = await backend.listEntries();
		const sorted = [...entries].sort((left, right) => left.domain.localeCompare(right.domain));

		expect(sorted).toEqual([
			{ domain: "github", fields: ["username", "password"] },
			{ domain: "nouser", fields: ["password"] },
		]);
	});

	it("reads requested fields from a single entry", async () => {
		const backend = createKeepassxcBackend({ config });

		await expect(backend.readDomain("github", ["username", "password"])).resolves.toEqual({
			status: "ok",
			values: { username: "test-user", password: expect.any(String) },
			missing: [],
		});
	});

	it("reports an unconfigured optional TOTP field as missing", async () => {
		const backend = createKeepassxcBackend({ config });

		await expect(backend.readDomain("github", ["username", "password", "totp"])).resolves.toEqual({
			status: "ok",
			values: { username: "test-user", password: expect.any(String) },
			missing: ["totp"],
		});
	});

	it("reports a missing record without failing the backend", async () => {
		const backend = createKeepassxcBackend({ config });

		await expect(backend.readDomain("absent", ["username"])).resolves.toEqual({
			status: "missing",
			values: {},
			missing: ["username"],
		});
	});

	it("raises SECRETS_UNAVAILABLE for a wrong keyfile", async () => {
		const wrongKeyfile = join(tempDir, "wrong.keyx");
		writeFileSync(wrongKeyfile, randomBytes(32));
		const backend = createKeepassxcBackend({ config: { ...config, keyfile: wrongKeyfile } });

		await expect(backend.listEntries()).rejects.toMatchObject({ code: "SECRETS_UNAVAILABLE" });
		await expect(backend.readDomain("github", ["username"])).rejects.toMatchObject({
			code: "SECRETS_UNAVAILABLE",
		});
	});

	it("returns an empty list for a database without entries", async () => {
		const emptyKeyfile = join(tempDir, "empty.keyx");
		const emptyDatabase = join(tempDir, "empty.kdbx");
		writeFileSync(emptyKeyfile, randomBytes(32));
		expect(
			runCli(["db-create", "--set-key-file", emptyKeyfile, "--decryption-time", "100", emptyDatabase]).status,
		).toBe(0);
		const backend = createKeepassxcBackend({
			config: { backend: "keepassxc", unlock: "keyfile", database: emptyDatabase, keyfile: emptyKeyfile },
		});

		await expect(backend.listEntries()).resolves.toEqual([]);
	});

	it("raises SECRETS_UNAVAILABLE when the database file is missing", async () => {
		const backend = createKeepassxcBackend({ config: { ...config, database: join(tempDir, "missing.kdbx") } });

		await expect(backend.listEntries()).rejects.toMatchObject({ code: "SECRETS_UNAVAILABLE" });
	});

	it("checks required fields through the high-level service", async () => {
		const configPath = join(tempDir, "config.json");
		writeFileSync(configPath, JSON.stringify({ secrets: config }), "utf8");
		const service = await createSecretsService({ configPath });

		expect(await service.list()).toHaveLength(2);
		await expect(
			service.checkAll(
				new Map<string, SecretField[]>([
					["github", ["username", "password"]],
					["absent", ["username"]],
				]),
			),
		).resolves.toEqual([
			{ domain: "absent", status: "missing", missing: ["username"] },
			{ domain: "github", status: "ok" },
		]);
	});

	it("recognizes and generates a TOTP code", async (ctx) => {
		if (!totpConfig) {
			ctx.skip("keepassxc-cli import is unavailable");
			return;
		}
		const backend = createKeepassxcBackend({ config: totpConfig });

		await expect(backend.listEntries()).resolves.toEqual([
			{ domain: "github", fields: ["username", "password", "totp"] },
		]);

		const result = await backend.readDomain("github", ["username", "password", "totp"]);
		expect(result.status).toBe("ok");
		expect(result.values.username).toBe("test-user");
		expect(result.values.password).toBe("not-a-real-password");
		expect(result.values.totp).toMatch(/^\d{6}$/);
		expect(result.missing).toEqual([]);
	});
});
