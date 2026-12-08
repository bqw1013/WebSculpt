import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createIsolatedHome, removeTempDir } from "./cli.js";

/** Whether a real `keepassxc-cli` is available for the E2E suite. */
export const keepassxcAvailable = spawnSync("keepassxc-cli", ["--version"], { encoding: "utf8" }).status === 0;

/** Runs `keepassxc-cli` and throws with its stderr when it fails. */
export function runKeepassxcCli(args: string[]): void {
	const result = spawnSync("keepassxc-cli", args, { encoding: "utf8" });
	if (result.status !== 0) {
		throw new Error(`keepassxc-cli ${args.join(" ")} failed: ${result.stderr}`);
	}
}

/** Creates a keyfile-only database at `dir/vault.kdbx` with one entry per domain. */
export async function createVault(
	dir: string,
	domains: Array<{ domain: string; withPassword?: boolean }>,
): Promise<void> {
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

let sharedVaultDir: Promise<string> | undefined;

/**
 * Copies the standard github+reddit keyfile-only vault into an isolated home.
 *
 * The template is created once per test-file process and never mutated, so each
 * test receives an independent copy while repeated `db-create`/`add`
 * subprocesses are avoided.
 */
export async function useSharedVault(homeDir: string): Promise<void> {
	sharedVaultDir ??= (async () => {
		const dir = await createIsolatedHome();
		await createVault(dir, [{ domain: "github" }, { domain: "reddit" }]);
		return dir;
	})();
	const templateDir = await sharedVaultDir;
	await copyFile(join(templateDir, "vault.kdbx"), join(homeDir, "vault.kdbx"));
	await copyFile(join(templateDir, "vault.keyx"), join(homeDir, "vault.keyx"));
}

/** Removes the shared template vault, if one was created. */
export async function disposeSharedVault(): Promise<void> {
	if (sharedVaultDir !== undefined) {
		await removeTempDir(await sharedVaultDir);
		sharedVaultDir = undefined;
	}
}
