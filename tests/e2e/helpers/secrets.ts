import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { afterEach, it } from "vitest";
import { createIsolatedHome, removeTempDir, websculptPath } from "./cli";
import { keepassxcAvailable } from "./keepassxc-vault";

/** Test marker for real-vault cases; skipped when KeePassXC is not installed. */
export const realVault = keepassxcAvailable ? it : it.skip;

/** JSON envelope shared by the secret subcommands. */
export interface SecretJsonResult {
	success: boolean;
	backend?: string;
	entries?: Array<{ domain: string; fields: string[] }>;
	results?: Array<{ domain: string; status: string; code?: string; missing?: string[] }>;
	configured?: boolean;
	config?: {
		backend: string;
		unlock: string;
		database: string;
		keyfile: string;
		group?: string;
		executable?: string;
	};
	verified?: boolean;
	detectedExecutable?: string;
	cleared?: boolean;
	error?: {
		code: string;
		message: string;
		details?: Array<{ code: string; message: string; level: string }>;
	};
}

/**
 * Registers per-test cleanup for temporary directories and returns the list.
 *
 * @returns Array the caller pushes created directories into; cleanup runs after each test
 */
export function useSecretTempDirs(): string[] {
	const tempDirs: string[] = [];
	afterEach(async () => {
		await Promise.all(tempDirs.splice(0).map(async (dirPath) => await removeTempDir(dirPath)));
	});
	return tempDirs;
}

/**
 * Creates an isolated temporary directory and tracks it for cleanup.
 *
 * @param tempDirs - List returned by {@link useSecretTempDirs}
 */
export async function createSecretTempDir(tempDirs: string[]): Promise<string> {
	const dir = await createIsolatedHome();
	tempDirs.push(dir);
	return dir;
}

/** Writes a config document with the given `secrets` section. */
export async function writeSecretsConfig(homeDir: string, secrets: unknown): Promise<void> {
	const configPath = websculptPath(homeDir, "config.json");
	await mkdir(dirname(configPath), { recursive: true });
	await writeFile(configPath, JSON.stringify({ version: "1", secrets }, null, 2), "utf8");
}

/** Builds a keyfile-only KeePassXC configuration pointing at the given files. */
export function vaultConfig(database: string, keyfile: string, executable?: string): Record<string, unknown> {
	return {
		backend: "keepassxc",
		unlock: "keyfile",
		database,
		keyfile,
		...(executable === undefined ? {} : { executable }),
	};
}
