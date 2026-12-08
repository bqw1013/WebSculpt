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
