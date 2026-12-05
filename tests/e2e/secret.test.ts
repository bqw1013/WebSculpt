import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createIsolatedHome, parseJsonOutput, removeTempDir, runSourceCli, websculptPath } from "./helpers/cli";

const keepassxcAvailable = spawnSync("keepassxc-cli", ["--version"], { encoding: "utf8" }).status === 0;
// Tests that need a real unlock are skipped when KeePassXC is not installed.
const realVault = keepassxcAvailable ? it : it.skip;

interface SecretJsonResult {
	success: boolean;
	backend?: string;
	entries?: Array<{ domain: string; fields: string[] }>;
	results?: Array<{ domain: string; status: string; code?: string; missing?: string[] }>;
	error?: {
		code: string;
		message: string;
		details?: Array<{ code: string; message: string; level: string }>;
	};
}

const tempDirs: string[] = [];

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map(async (dirPath) => await removeTempDir(dirPath)));
});

async function createHome(): Promise<string> {
	const homeDir = await createIsolatedHome();
	tempDirs.push(homeDir);
	return homeDir;
}

async function createWorkDir(): Promise<string> {
	const workDir = await createIsolatedHome();
	tempDirs.push(workDir);
	return workDir;
}

function runKeepassxcCli(args: string[]): void {
	const result = spawnSync("keepassxc-cli", args, { encoding: "utf8" });
	if (result.status !== 0) {
		throw new Error(`keepassxc-cli ${args.join(" ")} failed: ${result.stderr}`);
	}
}

async function createVault(dir: string, domains: Array<{ domain: string; withPassword?: boolean }>): Promise<void> {
	const database = join(dir, "vault.kdbx");
	const keyfile = join(dir, "vault.keyx");
	const data = randomBytes(32).toString("hex");
	await writeFile(
		keyfile,
		`<?xml version="1.0" encoding="UTF-8"?>\n<KeyFile><Meta><Version>1.00</Version></Meta><Key><Data>${data}</Data></Key></KeyFile>\n`,
		"utf8",
	);
	runKeepassxcCli(["db-create", "-q", "--set-key-file", keyfile, database]);
	for (const entry of domains) {
		const addArgs = ["add", "-q", "-k", keyfile, "--no-password", "-u", `user-${entry.domain}`];
		if (entry.withPassword !== false) addArgs.push("--generate");
		addArgs.push(database, entry.domain);
		runKeepassxcCli(addArgs);
	}
}

async function writeConfig(homeDir: string, secrets: unknown): Promise<void> {
	const configPath = websculptPath(homeDir, "config.json");
	await mkdir(dirname(configPath), { recursive: true });
	await writeFile(configPath, JSON.stringify({ version: "1", secrets }, null, 2), "utf8");
}

async function writeUserCommand(homeDir: string, domain: string, action: string, secrets: unknown): Promise<void> {
	const commandDir = websculptPath(homeDir, "commands", domain, action);
	await mkdir(commandDir, { recursive: true });
	await writeFile(
		join(commandDir, "manifest.json"),
		JSON.stringify(
			{
				id: `${domain}-${action}`,
				domain,
				action,
				description: `${domain} ${action}`,
				runtime: "browser",
				requiresBrowser: true,
				secrets,
			},
			null,
			2,
		),
		"utf8",
	);
	await writeFile(
		join(commandDir, "command.js"),
		"export default async function() { return { ok: true }; }\n",
		"utf8",
	);
}

function vaultConfig(database: string, keyfile: string, executable?: string): Record<string, unknown> {
	return {
		backend: "keepassxc",
		unlock: "keyfile",
		database,
		keyfile,
		...(executable === undefined ? {} : { executable }),
	};
}

describe("secret list", () => {
	realVault("renders sorted domains and field names in human mode", async () => {
		const homeDir = await createHome();
		await createVault(homeDir, [{ domain: "github" }, { domain: "reddit" }]);
		await writeConfig(homeDir, vaultConfig(join(homeDir, "vault.kdbx"), join(homeDir, "vault.keyx")));

		const result = await runSourceCli(["secret", "list"], homeDir);

		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain("github: username, password");
		expect(result.stdout).toContain("reddit: username, password");
	});

	realVault("renders an empty database as no entries", async () => {
		const homeDir = await createHome();
		await createVault(homeDir, []);
		await writeConfig(homeDir, vaultConfig(join(homeDir, "vault.kdbx"), join(homeDir, "vault.keyx")));

		const human = await runSourceCli(["secret", "list"], homeDir);
		const json = await runSourceCli(["secret", "list", "--format", "json"], homeDir);
		const payload = parseJsonOutput<SecretJsonResult>(json.stdout);

		expect(human.exitCode).toBe(0);
		expect(human.stdout.trim()).toBe("No credential entries found in the configured KeePassXC database.");
		expect(payload).toEqual({ success: true, backend: "keepassxc", entries: [] });
	});

	realVault("renders the same entries as JSON without values", async () => {
		const homeDir = await createHome();
		await createVault(homeDir, [{ domain: "reddit" }, { domain: "github" }]);
		await writeConfig(homeDir, vaultConfig(join(homeDir, "vault.kdbx"), join(homeDir, "vault.keyx")));

		const result = await runSourceCli(["secret", "list", "--format", "json"], homeDir);
		const payload = parseJsonOutput<SecretJsonResult>(result.stdout);

		expect(result.exitCode).toBe(0);
		expect(payload).toEqual({
			success: true,
			backend: "keepassxc",
			entries: [
				{ domain: "github", fields: ["username", "password"] },
				{ domain: "reddit", fields: ["username", "password"] },
			],
		});
	});

	it("returns SECRETS_UNAVAILABLE when secrets are not configured", async () => {
		const homeDir = await createHome();

		const result = await runSourceCli(["secret", "list", "--format", "json"], homeDir);
		const payload = parseJsonOutput<SecretJsonResult>(result.stdout);

		expect(result.exitCode).toBe(1);
		expect(payload.success).toBe(false);
		expect(payload.error?.code).toBe("SECRETS_UNAVAILABLE");
	});

	it("returns SECRETS_UNAVAILABLE for a corrupted configuration", async () => {
		const homeDir = await createHome();
		const configPath = websculptPath(homeDir, "config.json");
		await mkdir(dirname(configPath), { recursive: true });
		await writeFile(configPath, "{ not json", "utf8");

		const result = await runSourceCli(["secret", "list", "--format", "json"], homeDir);
		const payload = parseJsonOutput<SecretJsonResult>(result.stdout);

		expect(result.exitCode).toBe(1);
		expect(payload.error?.code).toBe("SECRETS_UNAVAILABLE");
	});

	it("returns SECRETS_UNAVAILABLE when keepassxc-cli is unavailable", async () => {
		const homeDir = await createHome();
		await writeFile(join(homeDir, "vault.kdbx"), "", "utf8");
		await writeFile(join(homeDir, "vault.keyx"), "", "utf8");
		await writeConfig(
			homeDir,
			vaultConfig(join(homeDir, "vault.kdbx"), join(homeDir, "vault.keyx"), join(homeDir, "missing-keepassxc-cli")),
		);

		const result = await runSourceCli(["secret", "list", "--format", "json"], homeDir);
		const payload = parseJsonOutput<SecretJsonResult>(result.stdout);

		expect(result.exitCode).toBe(1);
		expect(payload.error?.code).toBe("SECRETS_UNAVAILABLE");
	});
});

describe("secret check", () => {
	realVault("reports every required credential as ready", async () => {
		const homeDir = await createHome();
		await createVault(homeDir, [{ domain: "github" }, { domain: "reddit" }]);
		await writeConfig(homeDir, vaultConfig(join(homeDir, "vault.kdbx"), join(homeDir, "vault.keyx")));
		await writeUserCommand(homeDir, "github", "login", { required: ["username", "password"], optional: ["totp"] });
		await writeUserCommand(homeDir, "reddit", "login", { required: ["username", "password"] });

		const result = await runSourceCli(["secret", "check", "--format", "json"], homeDir);
		const payload = parseJsonOutput<SecretJsonResult>(result.stdout);

		expect(result.exitCode).toBe(0);
		expect(payload).toEqual({
			success: true,
			backend: "keepassxc",
			results: [
				{ domain: "github", status: "ok" },
				{ domain: "reddit", status: "ok" },
			],
		});
	});

	realVault("renders the backend readiness and per-domain status", async () => {
		const homeDir = await createHome();
		await createVault(homeDir, [{ domain: "github" }]);
		await writeConfig(homeDir, vaultConfig(join(homeDir, "vault.kdbx"), join(homeDir, "vault.keyx")));
		await writeUserCommand(homeDir, "github", "login", { required: ["username", "password"] });

		const result = await runSourceCli(["secret", "check"], homeDir);

		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain("backend: keepassxc (ready)");
		expect(result.stdout).toContain("  github: ok");
	});

	realVault("checks commands excluded by the project scope", async () => {
		const homeDir = await createHome();
		const workDir = await createWorkDir();
		await createVault(homeDir, [{ domain: "github" }]);
		await writeConfig(homeDir, vaultConfig(join(homeDir, "vault.kdbx"), join(homeDir, "vault.keyx")));
		await writeUserCommand(homeDir, "github", "login", { required: ["username", "password"] });
		await mkdir(join(workDir, ".websculpt"), { recursive: true });
		await writeFile(join(workDir, ".websculpt", "scope.json"), JSON.stringify({ commands: [] }), "utf8");

		// Confirm the empty scope hides every command before checking credentials.
		const listResult = await runSourceCli(["command", "list", "--format", "json"], homeDir, { cwd: workDir });
		const listPayload = parseJsonOutput<{ commands: unknown[] }>(listResult.stdout);
		expect(listPayload.commands).toEqual([]);

		const result = await runSourceCli(["secret", "check", "--format", "json"], homeDir, { cwd: workDir });
		const payload = parseJsonOutput<SecretJsonResult>(result.stdout);

		expect(result.exitCode).toBe(0);
		expect(payload.results).toEqual([{ domain: "github", status: "ok" }]);
	});

	realVault("reports a missing record while keeping other results", async () => {
		const homeDir = await createHome();
		await createVault(homeDir, [{ domain: "github" }]);
		await writeConfig(homeDir, vaultConfig(join(homeDir, "vault.kdbx"), join(homeDir, "vault.keyx")));
		await writeUserCommand(homeDir, "github", "login", { required: ["username", "password"] });
		await writeUserCommand(homeDir, "reddit", "login", { required: ["username", "password"] });

		const result = await runSourceCli(["secret", "check", "--format", "json"], homeDir);
		const payload = parseJsonOutput<SecretJsonResult>(result.stdout);

		expect(result.exitCode).toBe(1);
		expect(payload.success).toBe(false);
		expect(payload.error?.code).toBe("SECRET_NOT_FOUND");
		expect(payload.error?.message).toBe("Missing required credentials for 1 domain: reddit");
		expect(payload.results).toEqual([
			{ domain: "github", status: "ok" },
			{ domain: "reddit", status: "missing", code: "SECRET_NOT_FOUND", missing: ["username", "password"] },
		]);
	});

	realVault("reports a missing required field of an existing record", async () => {
		const homeDir = await createHome();
		await createVault(homeDir, [{ domain: "github", withPassword: false }]);
		await writeConfig(homeDir, vaultConfig(join(homeDir, "vault.kdbx"), join(homeDir, "vault.keyx")));
		await writeUserCommand(homeDir, "github", "login", { required: ["username", "password"] });

		const result = await runSourceCli(["secret", "check"], homeDir);

		expect(result.exitCode).toBe(1);
		expect(result.stdout).toContain("  github: missing (password)");
	});

	realVault("checks a filtered domain that has no declaration", async () => {
		const homeDir = await createHome();
		await createVault(homeDir, [{ domain: "github" }]);
		await writeConfig(homeDir, vaultConfig(join(homeDir, "vault.kdbx"), join(homeDir, "vault.keyx")));

		const result = await runSourceCli(["secret", "check", "github", "--format", "json"], homeDir);
		const payload = parseJsonOutput<SecretJsonResult>(result.stdout);

		expect(result.exitCode).toBe(0);
		expect(payload.results).toEqual([{ domain: "github", status: "ok" }]);
	});

	it("returns VALIDATION_ERROR and names the command for an invalid declaration", async () => {
		const homeDir = await createHome();
		await writeConfig(homeDir, vaultConfig(join(homeDir, "vault.kdbx"), join(homeDir, "vault.keyx")));
		await writeUserCommand(homeDir, "broken", "login", { required: ["bogus"] });

		const result = await runSourceCli(["secret", "check", "--format", "json"], homeDir);
		const payload = parseJsonOutput<SecretJsonResult>(result.stdout);

		expect(result.exitCode).toBe(1);
		expect(payload.error?.code).toBe("VALIDATION_ERROR");
		expect(payload.error?.details?.[0]?.message).toContain("broken/login");
	});

	it("returns SECRETS_UNAVAILABLE for a corrupted configuration", async () => {
		const homeDir = await createHome();
		const configPath = websculptPath(homeDir, "config.json");
		await mkdir(dirname(configPath), { recursive: true });
		await writeFile(configPath, JSON.stringify({ version: "1", secrets: { backend: "keepassxc" } }), "utf8");

		const result = await runSourceCli(["secret", "check", "--format", "json"], homeDir);
		const payload = parseJsonOutput<SecretJsonResult>(result.stdout);

		expect(result.exitCode).toBe(1);
		expect(payload.error?.code).toBe("SECRETS_UNAVAILABLE");
	});

	it("returns SECRETS_UNAVAILABLE without record results when the CLI is unavailable", async () => {
		const homeDir = await createHome();
		await writeFile(join(homeDir, "vault.kdbx"), "", "utf8");
		await writeFile(join(homeDir, "vault.keyx"), "", "utf8");
		await writeConfig(
			homeDir,
			vaultConfig(join(homeDir, "vault.kdbx"), join(homeDir, "vault.keyx"), join(homeDir, "missing-keepassxc-cli")),
		);
		await writeUserCommand(homeDir, "github", "login", { required: ["username", "password"] });

		const result = await runSourceCli(["secret", "check", "--format", "json"], homeDir);
		const payload = parseJsonOutput<SecretJsonResult>(result.stdout);

		expect(result.exitCode).toBe(1);
		expect(payload.error?.code).toBe("SECRETS_UNAVAILABLE");
		expect(payload.results).toBeUndefined();
	});
});
