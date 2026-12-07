import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createKeepassxcBackend, type KeepassxcRunner } from "../../../../src/infra/secrets/keepassxc.js";
import { KeePassxcProcessError, type KeepassxcProcessResult } from "../../../../src/infra/secrets/process.js";
import type { KeepassxcSecretsConfig } from "../../../../src/infra/secrets/types.js";

interface FakeEntry {
	username?: string;
	password?: string;
	totp?: boolean;
}

type RunOptions = Parameters<KeepassxcRunner>[0];

let tempDir: string;
let databasePath: string;
let keyfilePath: string;

beforeEach(() => {
	tempDir = mkdtempSync(join(tmpdir(), "ws-secrets-keepassxc-"));
	// The backend pre-checks both files before invoking the CLI.
	databasePath = join(tempDir, "db.kdbx");
	keyfilePath = join(tempDir, "db.keyx");
	writeFileSync(databasePath, "", "utf8");
	writeFileSync(keyfilePath, "", "utf8");
});

afterEach(() => {
	rmSync(tempDir, { recursive: true, force: true });
});

function ok(stdout: string): KeepassxcProcessResult {
	return { stdout, stderr: "", exitCode: 0 };
}

function createConfig(overrides: Partial<KeepassxcSecretsConfig> = {}): KeepassxcSecretsConfig {
	return {
		backend: "keepassxc",
		unlock: "keyfile",
		database: databasePath,
		keyfile: keyfilePath,
		...overrides,
	};
}

/**
 * Simulates the subset of keepassxc-cli output the backend parses.
 * The last argument of every `show` command is the entry path.
 */
function createFakeRunner(titles: string[], entries: Record<string, FakeEntry>, totpCode = "123456") {
	const calls: RunOptions[] = [];

	const run: KeepassxcRunner = async (options: RunOptions): Promise<KeepassxcProcessResult> => {
		calls.push(options);
		const { args } = options;
		if (args[0] === "ls") {
			return ok(`${titles.join("\r\n")}\r\n`);
		}

		const entryPath = args[args.length - 1] ?? "";
		const entry = entries[entryPath] ?? {};

		if (args.includes("--all")) {
			const lines = [`Title: ${entryPath}`, `UserName: ${entry.username ?? ""}`, "Password: PROTECTED"];
			if (entry.totp) {
				lines.push("otp: otpauth://totp/Example?secret=JBSWY3DPEHPK3PXP");
			}
			return ok(`${lines.join("\r\n")}\r\n`);
		}

		if (args.includes("-t")) {
			return ok(`${totpCode}\r\n`);
		}

		const fields: string[] = [];
		for (let index = 0; index < args.length - 1; index++) {
			if (args[index] === "-a") {
				const field = args[index + 1];
				if (field) fields.push(field);
			}
		}
		const values = fields.map((field) => (field === "username" ? (entry.username ?? "") : (entry.password ?? "")));
		return ok(`${values.join("\r\n")}\r\n`);
	};

	return { calls, run };
}

describe("createKeepassxcBackend listEntries", () => {
	it("lists direct child entries with their available fields and skips groups", async () => {
		const { run } = createFakeRunner(["github", "nouser", "Nested/"], {
			github: { username: "test-user", password: "pw", totp: true },
			nouser: { password: "pw2" },
		});
		const backend = createKeepassxcBackend({ config: createConfig(), run });

		await expect(backend.listEntries()).resolves.toEqual([
			{ domain: "github", fields: ["username", "password", "totp"] },
			{ domain: "nouser", fields: ["password"] },
		]);
	});

	it("does not report TOTP when `show --all` has no otp attribute", async () => {
		const { run } = createFakeRunner(["plain"], { plain: { username: "u", password: "p" } });
		const backend = createKeepassxcBackend({ config: createConfig(), run });

		await expect(backend.listEntries()).resolves.toEqual([{ domain: "plain", fields: ["username", "password"] }]);
	});

	it("treats the localized empty-group marker as no entries", async () => {
		const { run } = createFakeRunner(["[空]"], {});
		const backend = createKeepassxcBackend({ config: createConfig(), run });

		await expect(backend.listEntries()).resolves.toEqual([]);
	});

	it("probes availability without reading entry fields", async () => {
		const { calls, run } = createFakeRunner(["github"], { github: { username: "u", password: "p" } });
		const backend = createKeepassxcBackend({ config: createConfig(), run });

		await expect(backend.probe()).resolves.toBeUndefined();
		expect(calls.map((call) => call.args[0])).toEqual(["ls"]);
	});

	it("prefixes listed entries with the configured group", async () => {
		const { calls, run } = createFakeRunner(["github"], { "WebSculpt/github": { username: "u", password: "p" } });
		const backend = createKeepassxcBackend({ config: createConfig({ group: "WebSculpt" }), run });

		await expect(backend.listEntries()).resolves.toEqual([{ domain: "github", fields: ["username", "password"] }]);

		const lsCall = calls.find((call) => call.args[0] === "ls");
		expect(lsCall?.args).toContain("WebSculpt");
		const showCall = calls.find((call) => call.args.includes("-a"));
		expect(showCall?.args.at(-1)).toBe("WebSculpt/github");
	});
});

describe("createKeepassxcBackend readDomain", () => {
	it("parses static fields in the requested order from CRLF output", async () => {
		const { run } = createFakeRunner(["github"], { github: { username: "test-user", password: "pw" } });
		const backend = createKeepassxcBackend({ config: createConfig(), run });

		await expect(backend.readDomain("github", ["password", "username"])).resolves.toEqual({
			status: "ok",
			values: { password: "pw", username: "test-user" },
			missing: [],
		});
	});

	it("omits empty fields and reports them as missing", async () => {
		const { run } = createFakeRunner(["nouser"], { nouser: { password: "pw" } });
		const backend = createKeepassxcBackend({ config: createConfig(), run });

		await expect(backend.readDomain("nouser", ["username", "password"])).resolves.toEqual({
			status: "ok",
			values: { password: "pw" },
			missing: ["username"],
		});
	});

	it("rejects multi-line attribute values instead of truncating them", async () => {
		const run: KeepassxcRunner = async ({ args }) => {
			if (args[0] === "ls") {
				return ok("github\r\n");
			}
			return ok("test-user\r\nline1\r\nline2\r\n");
		};
		const backend = createKeepassxcBackend({ config: createConfig(), run });

		await expect(backend.readDomain("github", ["username", "password"])).rejects.toMatchObject({
			code: "SECRETS_UNAVAILABLE",
		});
	});

	it("reports a missing record without touching other entries", async () => {
		const { run } = createFakeRunner(["github"], { github: { username: "u", password: "p" } });
		const backend = createKeepassxcBackend({ config: createConfig(), run });

		await expect(backend.readDomain("absent", ["username", "password"])).resolves.toEqual({
			status: "missing",
			values: {},
			missing: ["username", "password"],
		});
	});

	it("reports duplicate titles instead of choosing one", async () => {
		const { run } = createFakeRunner(["dup", "dup"], { dup: { username: "u", password: "p" } });
		const backend = createKeepassxcBackend({ config: createConfig(), run });

		await expect(backend.readDomain("dup", ["username"])).resolves.toEqual({
			status: "duplicate",
			values: {},
			missing: ["username"],
		});
	});

	it("treats an unconfigured optional TOTP as missing without affecting other fields", async () => {
		const { run } = createFakeRunner(["plain"], { plain: { username: "u", password: "p" } });
		const backend = createKeepassxcBackend({ config: createConfig(), run });

		await expect(backend.readDomain("plain", ["username", "password", "totp"])).resolves.toEqual({
			status: "ok",
			values: { username: "u", password: "p" },
			missing: ["totp"],
		});
	});

	it("generates a TOTP code when the entry has an otp attribute", async () => {
		const { calls, run } = createFakeRunner(
			["github"],
			{ github: { username: "u", password: "p", totp: true } },
			"654321",
		);
		const backend = createKeepassxcBackend({ config: createConfig(), run });

		await expect(backend.readDomain("github", ["username", "password", "totp"])).resolves.toEqual({
			status: "ok",
			values: { username: "u", password: "p", totp: "654321" },
			missing: [],
		});

		const totpCall = calls.find((call) => call.args.includes("-t"));
		expect(totpCall?.args).toBeDefined();
	});

	it("raises SECRETS_UNAVAILABLE for malformed output", async () => {
		const run: KeepassxcRunner = async (options) => {
			if (options.args[0] === "ls") return ok("github\r\n");
			return ok("");
		};
		const backend = createKeepassxcBackend({ config: createConfig(), run });

		await expect(backend.readDomain("github", ["username", "password"])).rejects.toMatchObject({
			code: "SECRETS_UNAVAILABLE",
		});
	});

	it("raises SECRETS_UNAVAILABLE on a non-zero exit without exposing raw output", async () => {
		const run: KeepassxcRunner = async () => ({
			stdout: "RAW-STDOUT-SECRET",
			stderr: "RAW-STDERR-SECRET",
			exitCode: 1,
		});
		const backend = createKeepassxcBackend({ config: createConfig(), run });

		const error = await backend.readDomain("github", ["username"]).catch((reason: unknown) => reason);

		expect(error).toMatchObject({ code: "SECRETS_UNAVAILABLE" });
		const message = (error as Error).message;
		expect(message).not.toContain("RAW-STDOUT-SECRET");
		expect(message).not.toContain("RAW-STDERR-SECRET");
	});

	it("raises SECRETS_UNAVAILABLE when the database or keyfile is unreadable", async () => {
		const { run } = createFakeRunner([], {});
		const missingDatabase = createKeepassxcBackend({
			config: createConfig({ database: join(tempDir, "missing.kdbx") }),
			run,
		});
		const missingKeyfile = createKeepassxcBackend({
			config: createConfig({ keyfile: join(tempDir, "missing.keyx") }),
			run,
		});

		await expect(missingDatabase.listEntries()).rejects.toMatchObject({
			code: "SECRETS_UNAVAILABLE",
			message: expect.stringContaining("KeePassXC database"),
		});
		await expect(missingKeyfile.listEntries()).rejects.toMatchObject({
			code: "SECRETS_UNAVAILABLE",
			message: expect.stringContaining("KeePassXC keyfile"),
		});
	});

	it("reports a missing configured executable as SECRETS_UNAVAILABLE with a config suggestion", async () => {
		const executable = join(tempDir, "absent-keepassxc-cli");
		const run: KeepassxcRunner = async () => {
			throw new KeePassxcProcessError("executable_missing", "missing", executable);
		};
		const backend = createKeepassxcBackend({ config: createConfig({ executable }), run });

		const error = await backend.probe().catch((reason: unknown) => reason);

		expect(error).toMatchObject({ code: "SECRETS_UNAVAILABLE" });
		const message = (error as Error).message;
		expect(message).toContain(`"${executable}"`);
		expect(message).toContain("secret config set --executable");
	});

	it("reports a PATH miss with the detected installation in the message", async () => {
		const detected = join(tempDir, "KeePassXC", "keepassxc-cli");
		const run: KeepassxcRunner = async () => {
			throw new KeePassxcProcessError("executable_missing", "missing");
		};
		const backend = createKeepassxcBackend({
			config: createConfig(),
			run,
			detectExecutable: async () => detected,
		});

		const error = await backend.probe().catch((reason: unknown) => reason);

		expect(error).toMatchObject({ code: "SECRETS_UNAVAILABLE" });
		const message = (error as Error).message;
		expect(message).toContain("was not found on PATH");
		expect(message).toContain(`secret config set --executable "${detected}"`);
	});

	it("reports a PATH miss without a suggestion when no installation is detected", async () => {
		const run: KeepassxcRunner = async () => {
			throw new KeePassxcProcessError("executable_missing", "missing");
		};
		const backend = createKeepassxcBackend({
			config: createConfig(),
			run,
			detectExecutable: async () => null,
		});

		const error = await backend.probe().catch((reason: unknown) => reason);

		expect(error).toMatchObject({ code: "SECRETS_UNAVAILABLE" });
		expect((error as Error).message).toContain('Install KeePassXC or run "websculpt secret config set --executable');
	});

	it("mentions the master password, keyfile, and group on a non-zero exit without raw output", async () => {
		const run: KeepassxcRunner = async () => ({
			stdout: "RAW-STDOUT-SECRET",
			stderr: "RAW-STDERR-SECRET",
			exitCode: 1,
		});
		const backend = createKeepassxcBackend({ config: createConfig(), run });

		const error = await backend.probe().catch((reason: unknown) => reason);

		expect(error).toMatchObject({ code: "SECRETS_UNAVAILABLE" });
		const message = (error as Error).message;
		expect(message).toContain("master password");
		expect(message).toContain("keyfile");
		expect(message).toContain("group");
		expect(message).not.toContain("RAW-STDOUT-SECRET");
		expect(message).not.toContain("RAW-STDERR-SECRET");
	});
});

describe("createKeepassxcBackend arguments", () => {
	it("always disables the password key and never passes credential values as arguments", async () => {
		const { calls, run } = createFakeRunner(["github"], {
			github: { username: "test-user", password: "not-a-real-password", totp: true },
		});
		const backend = createKeepassxcBackend({ config: createConfig(), run });

		await backend.listEntries();
		await backend.readDomain("github", ["username", "password", "totp"]);

		const allArgs = calls.flatMap((call) => call.args);
		expect(calls.every((call) => call.args.includes("--no-password"))).toBe(true);
		expect(calls.every((call) => call.args.includes("-k"))).toBe(true);
		expect(calls.every((call) => call.args.includes(keyfilePath))).toBe(true);
		expect(allArgs).not.toContain("not-a-real-password");
		expect(allArgs.join(" ")).not.toContain("not-a-real-password");
	});
});
