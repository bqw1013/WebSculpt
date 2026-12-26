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

/** Read-only view of one isolated command registry instance. */
export interface CommandRegistry {
	/** Returns a copy of all resolved commands, evicting entries missing on disk. */
	listAll(): ResolvedCommand[];
	/** Finds the effective command for a domain/action pair, preferring user commands over builtins. */
	find(domain: string, action: string): ResolvedCommand | null;
}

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
 * Loads commands from the index, rebuilding when it is missing, corrupted,
 * written by another app version, or out of sync with packaged builtins.
 *
 * Reuse compares only packaged builtins; user-command content is not revalidated.
 */
async function loadRegistryCommands(options: LoadRegistryOptions): Promise<ResolvedCommand[]> {
	const appVersion = options.appVersion ?? (await getAppVersion());
	const index = await readIndex(options);
	if (index && index.appVersion === appVersion) {
		const builtinScanned = await scanCommands(options.builtinDir ?? getBuiltinCommandsDir(), "builtin");
		if (!hasBuiltinRegistryDrift(index.commands, builtinScanned)) {
			return index.commands.map((entry) => toResolvedCommand(entry, options));
		}
	}
	const commands = await scanAllCommands(options);
	await rebuildIndex(options);
	return commands;
}

/**
 * Creates an isolated command registry and loads its initial commands.
 *
 * @param options - Index path, app version, and command roots used for the initial load and lazy rebuilds
 */
export async function createCommandRegistry(options: LoadRegistryOptions = {}): Promise<CommandRegistry> {
	const instanceOptions: LoadRegistryOptions = { ...options };
	let commands = await loadRegistryCommands(instanceOptions);

	/** Rewrites the index after a lazy eviction; a failed rewrite is recovered on next startup. */
	function rebuildIndexAfterEviction(): void {
		rebuildIndex(instanceOptions).catch(() => {});
	}

	return {
		listAll(): ResolvedCommand[] {
			const valid = commands.filter((command) => existsSync(command.commandPath));
			if (valid.length !== commands.length) {
				commands = valid;
				rebuildIndexAfterEviction();
			}
			return [...valid];
		},
		find(domain: string, action: string): ResolvedCommand | null {
			const candidates = [
				commands.find(
					(command) =>
						command.manifest.domain === domain && command.manifest.action === action && command.source === "user",
				),
				commands.find(
					(command) =>
						command.manifest.domain === domain &&
						command.manifest.action === action &&
						command.source === "builtin",
				),
			];
			for (const candidate of candidates) {
				if (!candidate) continue;
				if (existsSync(candidate.commandPath)) return candidate;
				commands = commands.filter((command) => command !== candidate);
				rebuildIndexAfterEviction();
			}
			return null;
		},
	};
}
