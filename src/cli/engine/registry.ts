import { existsSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import {
	getAppVersion,
	type RegistryIndexOptions,
	readIndex,
	rebuildIndex,
} from "./command-discovery/index-persistence.js";
import { scanAllCommands, scanCommands } from "./command-discovery/scanner.js";
import { type RegistryIndex, type ResolvedCommand, toResolvedCommand } from "./contract.js";
import { getBuiltinCommandsDir } from "./paths.js";

/** Options for loading the registry from a specific index file and command roots. */
export type LoadRegistryOptions = RegistryIndexOptions;

let cachedCommands: ResolvedCommand[] | null = null;
/** Options of the last load, reused by lazy index rebuilds after eviction. */
let activeOptions: LoadRegistryOptions = {};

/** Returns the stable `domain/action` identity of a command entry. */
function commandKey(entry: { manifest: { domain: string; action: string } }): string {
	return `${entry.manifest.domain}/${entry.manifest.action}`;
}

/**
 * Detects drift between packaged builtin commands and the cached index.
 *
 * A packaged builtin shadowed by an indexed user command is ignored because the
 * user command is the effective entry. Every other packaged builtin must match
 * its indexed manifest and runtime, and the index must not contain a builtin
 * that is no longer packaged. Any difference means the index must be rebuilt.
 */
export function hasBuiltinRegistryDrift(
	indexedEntries: RegistryIndex["commands"],
	scannedBuiltins: ResolvedCommand[],
): boolean {
	const userKeys = new Set<string>();
	const indexedBuiltins: RegistryIndex["commands"] = [];
	for (const entry of indexedEntries) {
		if (entry.source === "user") {
			userKeys.add(commandKey(entry));
		} else {
			indexedBuiltins.push(entry);
		}
	}
	const indexedByKey = new Map(indexedBuiltins.map((entry) => [commandKey(entry), entry]));

	for (const scanned of scannedBuiltins) {
		const key = commandKey(scanned);
		if (userKeys.has(key)) {
			continue;
		}
		const indexed = indexedByKey.get(key);
		if (!indexed) {
			return true;
		}
		if (indexed.runtime !== scanned.runtime || !isDeepStrictEqual(indexed.manifest, scanned.manifest)) {
			return true;
		}
	}

	const scannedKeys = new Set(scannedBuiltins.map(commandKey));
	return indexedBuiltins.some((entry) => !scannedKeys.has(commandKey(entry)));
}

/**
 * Loads the registry from the index, rebuilding when it is missing, corrupted,
 * written by another app version, or out of sync with packaged builtins.
 *
 * Reuse compares only packaged builtins; user-command content is not revalidated.
 */
export async function loadRegistry(options: LoadRegistryOptions = {}): Promise<void> {
	activeOptions = options;
	const appVersion = options.appVersion ?? (await getAppVersion());
	const index = await readIndex(options);
	if (index && index.appVersion === appVersion) {
		const builtinScanned = await scanCommands(options.builtinDir ?? getBuiltinCommandsDir(), "builtin");
		if (!hasBuiltinRegistryDrift(index.commands, builtinScanned)) {
			cachedCommands = index.commands.map((entry) => toResolvedCommand(entry, options));
			return;
		}
	}
	cachedCommands = await scanAllCommands(options);
	await rebuildIndex(options);
}

/** Clears the in-memory registry cache and the loaded path overrides. */
export function clearRegistryCache(): void {
	cachedCommands = null;
	activeOptions = {};
}

/** Rewrites the index after a lazy eviction; a failed rewrite is recovered on next startup. */
function rebuildIndexAfterEviction(): void {
	rebuildIndex(activeOptions).catch(() => {});
}

/**
 * Returns all cached commands, evicting entries whose entry file disappeared and
 * scheduling an index rebuild in the background.
 */
export function listAllCommands(): ResolvedCommand[] {
	if (!cachedCommands) {
		throw new Error("Registry not loaded. Call loadRegistry() first.");
	}
	const stale: ResolvedCommand[] = [];
	const valid = cachedCommands.filter((c) => {
		if (existsSync(c.commandPath)) return true;
		stale.push(c);
		return false;
	});
	if (stale.length > 0) {
		cachedCommands = valid;
		rebuildIndexAfterEviction();
	}
	return [...valid];
}

/**
 * Finds a single command by domain and action from the in-memory cache.
 * User commands take precedence over built-ins.
 * Stale entries missing on disk are evicted lazily.
 */
export function findCommand(domain: string, action: string): ResolvedCommand | null {
	if (!cachedCommands) {
		throw new Error("Registry not loaded. Call loadRegistry() first.");
	}
	const candidates = [
		cachedCommands.find((c) => c.manifest.domain === domain && c.manifest.action === action && c.source === "user"),
		cachedCommands.find(
			(c) => c.manifest.domain === domain && c.manifest.action === action && c.source === "builtin",
		),
	];
	for (const candidate of candidates) {
		if (!candidate) continue;
		if (existsSync(candidate.commandPath)) return candidate;
		cachedCommands = cachedCommands.filter((c) => c !== candidate);
		rebuildIndexAfterEviction();
	}
	return null;
}
