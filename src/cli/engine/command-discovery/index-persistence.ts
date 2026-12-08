import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { INDEX_PATH } from "../../../infra/paths.js";
import type { RegistryIndex } from "../contract.js";
import { type ScanAllCommandsOptions, scanAllCommands } from "./scanner.js";

/**
 * Options for reading or rebuilding the registry index.
 *
 * Every field falls back to the production location, version, or command roots,
 * so callers that omit them keep the default behavior.
 */
export interface RegistryIndexOptions extends ScanAllCommandsOptions {
	/** Index file path; defaults to `INDEX_PATH`. */
	indexPath?: string;
	/** Version recorded in the index; defaults to the version in package.json. */
	appVersion?: string;
}

/** Reads the app version from package.json. */
export async function getAppVersion(): Promise<string> {
	const __filename = fileURLToPath(import.meta.url);
	const projectRoot = dirname(dirname(dirname(dirname(dirname(__filename)))));
	const pkgRaw = await readFile(join(projectRoot, "package.json"), "utf-8");
	const pkg = JSON.parse(pkgRaw) as { version: string };
	return pkg.version;
}

/** Reads and validates the index file, returning null on any error. */
export async function readIndex(options: RegistryIndexOptions = {}): Promise<RegistryIndex | null> {
	try {
		const raw = await readFile(options.indexPath ?? INDEX_PATH, "utf-8");
		const parsed = JSON.parse(raw) as unknown;
		if (
			typeof parsed === "object" &&
			parsed !== null &&
			"formatVersion" in parsed &&
			"appVersion" in parsed &&
			"generatedAt" in parsed &&
			"commands" in parsed &&
			Array.isArray((parsed as RegistryIndex).commands)
		) {
			return parsed as RegistryIndex;
		}
		return null;
	} catch {
		return null;
	}
}

/** Scans all commands, serializes to RegistryIndex, and writes to the configured index path. */
export async function rebuildIndex(options: RegistryIndexOptions = {}): Promise<void> {
	const commands = await scanAllCommands(options);
	const appVersion = options.appVersion ?? (await getAppVersion());
	const index: RegistryIndex = {
		formatVersion: 1,
		appVersion,
		generatedAt: new Date().toISOString(),
		commands: commands.map((c) => ({
			manifest: c.manifest,
			source: c.source,
			runtime: c.runtime,
		})),
	};
	await writeFile(options.indexPath ?? INDEX_PATH, JSON.stringify(index, null, 2), "utf-8");
}
