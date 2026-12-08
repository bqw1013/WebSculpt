import { access, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { USER_COMMANDS_DIR } from "../../../infra/paths.js";
import type { CommandManifest } from "../../../types/index.js";
import { normalizeRuntime, resolveEntryFile } from "../../runtime/index.js";
import { RESERVED_DOMAINS, type ResolvedCommand } from "../contract.js";
import { getBuiltinCommandsDir } from "../paths.js";

/**
 * Scans a command root for `<domain>/<action>` packages that contain a manifest
 * and runtime entry file, skipping reserved domains.
 */
export async function scanCommands(baseDir: string, source: "user" | "builtin"): Promise<ResolvedCommand[]> {
	const results: ResolvedCommand[] = [];
	try {
		const domainDirs = await readdir(baseDir, { withFileTypes: true });
		for (const domainDir of domainDirs) {
			if (!domainDir.isDirectory()) continue;
			if (RESERVED_DOMAINS.has(domainDir.name)) continue;
			const domainPath = join(baseDir, domainDir.name);
			const actionDirs = await readdir(domainPath, { withFileTypes: true });
			for (const actionDir of actionDirs) {
				if (!actionDir.isDirectory()) continue;
				const actionPath = join(domainPath, actionDir.name);
				const manifestPath = join(actionPath, "manifest.json");
				try {
					await access(manifestPath);
					const raw = await readFile(manifestPath, "utf-8");
					const manifest = JSON.parse(raw) as CommandManifest;
					// Skip manifests that lack required identity fields
					if (typeof manifest.domain !== "string" || typeof manifest.action !== "string") {
						continue;
					}
					const runtime = normalizeRuntime(manifest.runtime);
					const entryFile = resolveEntryFile(runtime);
					const commandPath = join(actionPath, entryFile);
					await access(commandPath);
					results.push({ manifest, commandPath, source, runtime });
				} catch {
					// Skip directories that are missing a manifest or command file.
				}
			}
		}
	} catch {
		// The base directory may not exist yet (e.g. no user commands).
	}
	return results;
}

/** Optional command roots for a full scan; omitted values use the production locations. */
export interface ScanAllCommandsOptions {
	/** User command library; defaults to `USER_COMMANDS_DIR`. */
	userCommandsDir?: string;
	/** Packaged builtin directory; defaults to `getBuiltinCommandsDir()`. */
	builtinDir?: string;
}

/**
 * Scans both user and builtin directories and returns resolved commands sorted
 * by domain then action. User commands take precedence over builtins with the
 * same domain/action.
 */
export async function scanAllCommands(options: ScanAllCommandsOptions = {}): Promise<ResolvedCommand[]> {
	const userCommands = await scanCommands(options.userCommandsDir ?? USER_COMMANDS_DIR, "user");
	const builtinDir = options.builtinDir ?? getBuiltinCommandsDir();
	const builtinCommands = await scanCommands(builtinDir, "builtin");

	// Merge by domain/action so that user commands override builtins.
	const merged = new Map<string, ResolvedCommand>();
	for (const command of builtinCommands) {
		merged.set(`${command.manifest.domain}/${command.manifest.action}`, command);
	}
	for (const command of userCommands) {
		merged.set(`${command.manifest.domain}/${command.manifest.action}`, command);
	}

	return [...merged.values()].sort((a, b) => {
		const domainOrder = a.manifest.domain.localeCompare(b.manifest.domain);
		if (domainOrder !== 0) return domainOrder;
		return a.manifest.action.localeCompare(b.manifest.action);
	});
}
