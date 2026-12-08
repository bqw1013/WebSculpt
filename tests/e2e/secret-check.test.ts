import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { writeInstalledCommand } from "../helpers/command-packages";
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

afterAll(async () => {
	await disposeSharedVault();
});

async function writeSecretCommand(homeDir: string, domain: string, action: string, secrets: unknown): Promise<void> {
	await writeInstalledCommand(join(homeDir, ".websculpt", "commands"), {
		domain,
		action,
		runtime: "browser",
		manifest: {
			description: `${domain} ${action}`,
			requiresBrowser: true,
			secrets,
		},
		readme: null,
		context: null,
		evidence: null,
	});
}

describe("secret check", () => {
	realVault("reports every required credential as ready", async () => {
		const homeDir = await createSecretTempDir(tempDirs);
		await useSharedVault(homeDir);
		await writeSecretsConfig(homeDir, vaultConfig(join(homeDir, "vault.kdbx"), join(homeDir, "vault.keyx")));
		await writeSecretCommand(homeDir, "github", "login", { required: ["username", "password"], optional: ["totp"] });
		await writeSecretCommand(homeDir, "reddit", "login", { required: ["username", "password"] });

		const result = await runCli(["secret", "check", "--format", "json"], homeDir);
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

	realVault("checks commands hidden by the project scope", async () => {
		const homeDir = await createSecretTempDir(tempDirs);
		const workDir = await createSecretTempDir(tempDirs);
		await useSharedVault(homeDir);
		await writeSecretsConfig(homeDir, vaultConfig(join(homeDir, "vault.kdbx"), join(homeDir, "vault.keyx")));
		await writeSecretCommand(homeDir, "github", "login", { required: ["username", "password"] });
		await mkdir(join(workDir, ".websculpt"), { recursive: true });
		await writeFile(join(workDir, ".websculpt", "scope.json"), JSON.stringify({ commands: [] }), "utf8");

		// Confirm the empty scope hides every command before checking credentials.
		const listResult = await runCli(["command", "list", "--format", "json"], homeDir, { cwd: workDir });
		const listPayload = parseJsonOutput<{ commands: unknown[] }>(listResult.stdout);
		expect(listPayload.commands).toEqual([]);

		const result = await runCli(["secret", "check", "--format", "json"], homeDir, { cwd: workDir });
		const payload = parseJsonOutput<SecretJsonResult>(result.stdout);

		expect(result.exitCode).toBe(0);
		expect(payload.results).toEqual([{ domain: "github", status: "ok" }]);
	});

	realVault("checks a positional domain that has no declared credentials", async () => {
		const homeDir = await createSecretTempDir(tempDirs);
		await useSharedVault(homeDir);
		await writeSecretsConfig(homeDir, vaultConfig(join(homeDir, "vault.kdbx"), join(homeDir, "vault.keyx")));

		const result = await runCli(["secret", "check", "github", "--format", "json"], homeDir);
		const payload = parseJsonOutput<SecretJsonResult>(result.stdout);

		expect(result.exitCode).toBe(0);
		expect(payload.results).toEqual([{ domain: "github", status: "ok" }]);
	});

	it("returns VALIDATION_ERROR and names the command for an invalid declaration", async () => {
		const homeDir = await createSecretTempDir(tempDirs);
		await writeSecretsConfig(homeDir, vaultConfig(join(homeDir, "vault.kdbx"), join(homeDir, "vault.keyx")));
		await writeSecretCommand(homeDir, "broken", "login", { required: ["bogus"] });

		const result = await runCli(["secret", "check", "--format", "json"], homeDir);
		const payload = parseJsonOutput<SecretJsonResult>(result.stdout);

		expect(result.exitCode).toBe(1);
		expect(payload.error?.code).toBe("VALIDATION_ERROR");
		expect(payload.error?.details?.[0]?.message).toContain("broken/login");
	});

	it("returns SECRETS_UNAVAILABLE for a corrupted configuration", async () => {
		const homeDir = await createSecretTempDir(tempDirs);
		const configPath = websculptPath(homeDir, "config.json");
		await mkdir(dirname(configPath), { recursive: true });
		await writeFile(configPath, JSON.stringify({ version: "1", secrets: { backend: "keepassxc" } }), "utf8");

		const result = await runCli(["secret", "check", "--format", "json"], homeDir);
		const payload = parseJsonOutput<SecretJsonResult>(result.stdout);

		expect(result.exitCode).toBe(1);
		expect(payload.error?.code).toBe("SECRETS_UNAVAILABLE");
	});

	it("returns SECRETS_UNAVAILABLE without record results when the CLI is unavailable", async () => {
		const homeDir = await createSecretTempDir(tempDirs);
		await writeFile(join(homeDir, "vault.kdbx"), "", "utf8");
		await writeFile(join(homeDir, "vault.keyx"), "", "utf8");
		await writeSecretsConfig(
			homeDir,
			vaultConfig(join(homeDir, "vault.kdbx"), join(homeDir, "vault.keyx"), join(homeDir, "missing-keepassxc-cli")),
		);
		await writeSecretCommand(homeDir, "github", "login", { required: ["username", "password"] });

		const result = await runCli(["secret", "check", "--format", "json"], homeDir);
		const payload = parseJsonOutput<SecretJsonResult>(result.stdout);

		expect(result.exitCode).toBe(1);
		expect(payload.error?.code).toBe("SECRETS_UNAVAILABLE");
		expect(payload.results).toBeUndefined();
	});
});
