import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseJsonOutput, runCli, websculptPath } from "./helpers/cli";
import { disposeSharedVault, useSharedVault } from "./helpers/keepassxc-vault";
import {
	createSecretTempDir,
	realVault,
	type SecretJsonResult,
	useSecretTempDirs,
	vaultConfig,
	writeSecretsConfig,
} from "./helpers/secrets";

const tempDirs = useSecretTempDirs();

const FAKE_KEEPASSXC_SOURCE = [
	'const path = require("node:path");',
	"const command = path.basename(process.argv[1]);",
	'if (command === "ls") {',
	'	process.stdout.write("github\\nreddit\\n");',
	"	process.exit(0);",
	"}",
	'if (command === "show") {',
	"	const args = process.argv.slice(2);",
	'	if (args.includes("--all")) {',
	'		process.stdout.write("Title: entry\\nNotes: no otp configured\\n");',
	"		process.exit(0);",
	"	}",
	"	const fields = [];",
	"	for (let index = 0; index < args.length - 1; index++) {",
	'		if (args[index] === "-a") fields.push(args[index + 1]);',
	"	}",
	"	const domain = args[args.length - 1];",
	"	for (const field of fields) {",
	'		process.stdout.write(field + "-" + domain + "\\n");',
	"	}",
	"	process.exit(0);",
	"}",
].join("\n");

afterAll(async () => {
	await disposeSharedVault();
});

describe("secret list", () => {
	realVault("returns installed entries as JSON without secret values", async () => {
		const homeDir = await createSecretTempDir(tempDirs);
		await useSharedVault(homeDir);
		await writeSecretsConfig(homeDir, vaultConfig(join(homeDir, "vault.kdbx"), join(homeDir, "vault.keyx")));

		const result = await runCli(["secret", "list", "--format", "json"], homeDir);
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

	it("renders sorted domains and field names in human mode", async () => {
		const homeDir = await createSecretTempDir(tempDirs);
		const database = join(homeDir, "vault.kdbx");
		const keyfile = join(homeDir, "vault.keyx");
		await writeFile(database, "", "utf8");
		await writeFile(keyfile, "", "utf8");
		const { executable, env } = await installFakeKeepassxc(homeDir);
		await writeSecretsConfig(homeDir, vaultConfig(database, keyfile, executable));

		const result = await runCli(["secret", "list"], homeDir, { env });

		expect(result.exitCode).toBe(0);
		expect(result.stdout.trim()).toBe("github: username, password\nreddit: username, password");
	});

	it("returns SECRETS_UNAVAILABLE when secrets are not configured", async () => {
		const homeDir = await createSecretTempDir(tempDirs);

		const result = await runCli(["secret", "list", "--format", "json"], homeDir);
		const payload = parseJsonOutput<SecretJsonResult>(result.stdout);

		expect(result.exitCode).toBe(1);
		expect(payload.success).toBe(false);
		expect(payload.error?.code).toBe("SECRETS_UNAVAILABLE");
	});

	it("returns SECRETS_UNAVAILABLE for a corrupted configuration", async () => {
		const homeDir = await createSecretTempDir(tempDirs);
		const configPath = websculptPath(homeDir, "config.json");
		await mkdir(dirname(configPath), { recursive: true });
		await writeFile(configPath, "{ not json", "utf8");

		const result = await runCli(["secret", "list", "--format", "json"], homeDir);
		const payload = parseJsonOutput<SecretJsonResult>(result.stdout);

		expect(result.exitCode).toBe(1);
		expect(payload.error?.code).toBe("SECRETS_UNAVAILABLE");
	});

	it("returns SECRETS_UNAVAILABLE when keepassxc-cli is unavailable", async () => {
		const homeDir = await createSecretTempDir(tempDirs);
		await writeFile(join(homeDir, "vault.kdbx"), "", "utf8");
		await writeFile(join(homeDir, "vault.keyx"), "", "utf8");
		await writeSecretsConfig(
			homeDir,
			vaultConfig(join(homeDir, "vault.kdbx"), join(homeDir, "vault.keyx"), join(homeDir, "missing-keepassxc-cli")),
		);

		const result = await runCli(["secret", "list", "--format", "json"], homeDir);
		const payload = parseJsonOutput<SecretJsonResult>(result.stdout);

		expect(result.exitCode).toBe(1);
		expect(payload.error?.code).toBe("SECRETS_UNAVAILABLE");
	});
});

/**
 * Installs a platform-neutral fake KeePassXC command backed by the Node executable.
 *
 * The preload only handles child invocations whose first argument is `ls` or `show`,
 * leaving the CLI process itself untouched.
 */
async function installFakeKeepassxc(homeDir: string): Promise<{ executable: string; env: NodeJS.ProcessEnv }> {
	const stubPath = join(homeDir, "fake-keepassxc.cjs");
	await writeFile(stubPath, FAKE_KEEPASSXC_SOURCE, "utf8");
	return {
		executable: process.execPath,
		env: { NODE_OPTIONS: `--require "${stubPath.replaceAll("\\", "/")}"` },
	};
}
