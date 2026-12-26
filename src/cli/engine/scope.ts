import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Scope, ScopeConfig } from "../types/scope.js";
import type { ResolvedCommand } from "./contract.js";
import type { CommandRegistry } from "./registry.js";

const SCOPE_FILE_NAME = "scope.json";
const SCOPE_DIR_NAME = ".websculpt";

/**
 * Walks upward from `cwd` to locate the nearest `.websculpt/scope.json`.
 * Returns the absolute path if found, or `null` if no scope exists in the path.
 */
export function findScope(cwd: string): string | null {
	let current = cwd;
	while (true) {
		const scopePath = join(current, SCOPE_DIR_NAME, SCOPE_FILE_NAME);
		if (existsSync(scopePath)) {
			return scopePath;
		}
		const parent = dirname(current);
		if (parent === current) {
			break;
		}
		current = parent;
	}
	return null;
}

/**
 * Parses and validates a `scope.json` file.
 * Returns the resolved scope or throws if the file is malformed.
 */
export async function readScope(scopePath: string): Promise<Scope> {
	const raw = await readFile(scopePath, "utf8");
	const parsed = JSON.parse(raw) as unknown;
	if (!isScopeConfig(parsed)) {
		throw new Error(`Invalid scope config at ${scopePath}`);
	}
	return { path: scopePath, config: parsed };
}

/**
 * Serializes a scope config to disk.
 */
export async function writeScope(scopePath: string, scope: ScopeConfig): Promise<void> {
	await mkdir(dirname(scopePath), { recursive: true });
	await writeFile(scopePath, `${JSON.stringify(scope, null, 2)}\n`, "utf8");
}

/**
 * Filters `commands` against the whitelist of the nearest `.websculpt/scope.json`
 * above `cwd`.
 *
 * Returns `commands` unchanged when no scope exists or its contents do not have
 * the expected shape, so callers degrade to full visibility. An unparsable file
 * throws. Whitelist entries that have no matching command are omitted.
 *
 * @param commands - Resolved commands to filter, typically the loaded registry
 * @param cwd - Directory whose ancestors are searched for the nearest scope
 */
export function filterCommandsByScope(commands: ResolvedCommand[], cwd: string): ResolvedCommand[] {
	const scopePath = findScope(cwd);
	if (!scopePath) {
		return commands;
	}
	// Synchronously read the scope file; callers may be synchronous.
	const raw = readFileSync(scopePath, "utf8");
	const parsed = JSON.parse(raw) as unknown;
	if (!isScopeConfig(parsed)) {
		return commands;
	}
	const whitelist = new Set(parsed.commands);
	return commands.filter((command) => whitelist.has(`${command.manifest.domain}/${command.manifest.action}`));
}

/**
 * Filters the registry's commands against the nearest active scope's whitelist.
 * Without a scope, or with one whose shape is invalid, every command is
 * returned; whitelist entries without an installed command are dropped.
 *
 * @param registry - Command registry providing the resolved command set
 * @param cwd - Directory whose ancestors are searched for the nearest scope
 */
export function listScopedCommands(registry: CommandRegistry, cwd: string): ResolvedCommand[] {
	return filterCommandsByScope(registry.listAll(), cwd);
}

function isScopeConfig(value: unknown): value is ScopeConfig {
	return (
		typeof value === "object" &&
		value !== null &&
		"commands" in value &&
		Array.isArray((value as ScopeConfig).commands) &&
		(value as ScopeConfig).commands.every((c) => typeof c === "string")
	);
}
