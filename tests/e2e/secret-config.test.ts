import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseJsonOutput, runCli, websculptPath } from "./helpers/cli";
import { disposeSharedVault, useSharedVault } from "./helpers/keepassxc-vault";
import { createSecretTempDir, realVault, type SecretJsonResult, useSecretTempDirs } from "./helpers/secrets";

const tempDirs = useSecretTempDirs();

afterAll(async () => {
	await disposeSharedVault();
});

describe("secret config", () => {
	realVault(
		"configures, inspects, and clears a vault end to end",
		// Six CLI launches plus vault setup exceed the default timeout under full-suite load.
		{ timeout: 60_000 },
		async () => {
			const homeDir = await createSecretTempDir(tempDirs);
			await useSharedVault(homeDir);
			const database = join(homeDir, "vault.kdbx");
			const keyfile = join(homeDir, "vault.keyx");

			const set = await runCli(
				["-f", "json", "secret", "config", "set", "--database", database, "--keyfile", keyfile],
				homeDir,
			);
			const setPayload = parseJsonOutput<SecretJsonResult>(set.stdout);
			expect(set.exitCode).toBe(0);
			expect(setPayload).toMatchObject({
				success: true,
				verified: true,
				config: { backend: "keepassxc", unlock: "keyfile", database, keyfile },
			});

			const show = await runCli(["-f", "json", "secret", "config"], homeDir);
			expect(parseJsonOutput<SecretJsonResult>(show.stdout)).toMatchObject({
				success: true,
				configured: true,
				config: { database, keyfile },
			});

			const list = await runCli(["-f", "json", "secret", "list"], homeDir);
			expect(list.exitCode).toBe(0);

			const check = await runCli(["-f", "json", "secret", "check"], homeDir);
			expect(check.exitCode).toBe(0);
			expect(parseJsonOutput<SecretJsonResult>(check.stdout)).toMatchObject({ success: true, results: [] });

			const clear = await runCli(["-f", "json", "secret", "config", "clear"], homeDir);
			expect(clear.exitCode).toBe(0);
			expect(parseJsonOutput<SecretJsonResult>(clear.stdout)).toEqual({ success: true, cleared: true });

			const showAfterClear = await runCli(["-f", "json", "secret", "config"], homeDir);
			expect(parseJsonOutput<SecretJsonResult>(showAfterClear.stdout)).toEqual({ success: true, configured: false });
		},
	);

	it("merges incremental updates and clears optional fields without re-detecting a discoverable executable", async () => {
		const homeDir = await createSecretTempDir(tempDirs);
		const database = join(homeDir, "missing.kdbx");
		const keyfile = join(homeDir, "missing.keyx");

		await runCli(
			[
				"secret",
				"config",
				"set",
				"--database",
				database,
				"--keyfile",
				keyfile,
				"--group",
				"WebSculpt",
				"--executable",
				join(homeDir, "keepassxc-cli"),
				"--no-verify",
			],
			homeDir,
		);

		// Put a discoverable CLI on PATH so a regressed detector would write it back.
		const binDir = await createSecretTempDir(tempDirs);
		const fakeExecutable = join(binDir, process.platform === "win32" ? "keepassxc-cli.EXE" : "keepassxc-cli");
		await writeFile(fakeExecutable, "", "utf8");
		if (process.platform !== "win32") {
			await chmod(fakeExecutable, 0o755);
		}

		const updated = await runCli(
			["-f", "json", "secret", "config", "set", "--clear-group", "--clear-executable", "--no-verify"],
			homeDir,
			{ env: { PATH: binDir } },
		);
		const payload = parseJsonOutput<SecretJsonResult>(updated.stdout);

		expect(updated.exitCode).toBe(0);
		expect(payload.config).toMatchObject({ database, keyfile });
		expect(payload.config?.group).toBeUndefined();
		expect(payload.config?.executable).toBeUndefined();
	});

	it("clears an invalid secrets section while preserving other fields", async () => {
		const homeDir = await createSecretTempDir(tempDirs);
		const configPath = websculptPath(homeDir, "config.json");
		await mkdir(dirname(configPath), { recursive: true });
		await writeFile(configPath, JSON.stringify({ version: "1", cdpProxyPort: 9222, secrets: "broken" }), "utf8");

		const clear = await runCli(["-f", "json", "secret", "config", "clear"], homeDir);

		expect(clear.exitCode).toBe(0);
		expect(parseJsonOutput<SecretJsonResult>(clear.stdout)).toEqual({ success: true, cleared: true });
		expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual({ version: "1", cdpProxyPort: 9222 });
	});

	it("does not overwrite a corrupted configuration", async () => {
		const homeDir = await createSecretTempDir(tempDirs);
		const configPath = websculptPath(homeDir, "config.json");
		await mkdir(dirname(configPath), { recursive: true });
		const corrupted = "{ not json";
		await writeFile(configPath, corrupted, "utf8");

		const set = await runCli(
			[
				"-f",
				"json",
				"secret",
				"config",
				"set",
				"--database",
				join(homeDir, "db.kdbx"),
				"--keyfile",
				join(homeDir, "db.keyx"),
				"--no-verify",
			],
			homeDir,
		);
		expect(set.exitCode).toBe(1);
		expect(parseJsonOutput<SecretJsonResult>(set.stdout).error?.code).toBe("SECRETS_UNAVAILABLE");
		expect(await readFile(configPath, "utf8")).toBe(corrupted);

		const show = await runCli(["-f", "json", "secret", "config"], homeDir);
		expect(show.exitCode).toBe(1);
		expect(await readFile(configPath, "utf8")).toBe(corrupted);
	});
});
