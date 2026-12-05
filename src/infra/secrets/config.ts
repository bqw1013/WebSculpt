import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { CONFIG_FILE } from "../paths.js";
import { type KeepassxcSecretsConfig, secretsUnavailable } from "./types.js";

/**
 * Expands a leading `~` to the current user's home directory.
 * Other paths are returned unchanged so callers can enforce absolute-path rules.
 */
export function expandHomePath(value: string): string {
	if (value === "~") {
		return homedir();
	}
	if (value.startsWith("~/") || value.startsWith("~\\")) {
		return join(homedir(), value.slice(2));
	}
	return value;
}

function invalidConfig(message: string): never {
	throw secretsUnavailable(`Invalid secrets configuration: ${message}`);
}

function requirePath(record: Record<string, unknown>, key: string): string {
	const value = record[key];
	if (typeof value !== "string" || value.trim().length === 0) {
		invalidConfig(`"${key}" must be a non-empty string.`);
	}
	const expanded = expandHomePath(value);
	if (!isAbsolute(expanded)) {
		invalidConfig(`"${key}" must be an absolute path or start with "~".`);
	}
	return expanded;
}

function parseSecretsConfig(value: unknown): KeepassxcSecretsConfig {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		invalidConfig('"secrets" must be an object.');
	}
	const record = value as Record<string, unknown>;

	if (record.backend !== "keepassxc") {
		invalidConfig('"secrets.backend" must be "keepassxc".');
	}
	if (record.unlock !== "keyfile") {
		invalidConfig('"secrets.unlock" must be "keyfile".');
	}

	const config: KeepassxcSecretsConfig = {
		backend: "keepassxc",
		unlock: "keyfile",
		database: requirePath(record, "database"),
		keyfile: requirePath(record, "keyfile"),
	};

	if (record.group !== undefined) {
		if (typeof record.group !== "string" || record.group.trim().length === 0) {
			invalidConfig('"secrets.group" must be a non-empty string when present.');
		}
		config.group = record.group;
	}

	if (record.executable !== undefined) {
		config.executable = requirePath(record, "executable");
	}

	return config;
}

/**
 * Reads and strictly validates the secrets section of the global config.
 *
 * Returns `null` when the file or the `secrets` key is absent, so callers can
 * report an explicit "not configured" state. Invalid JSON, unexpected types,
 * relative paths, or unsupported enum values raise `SECRETS_UNAVAILABLE`.
 *
 * This is deliberately separate from the lenient `readConfig()` used by
 * unrelated commands.
 */
export async function readSecretsConfig(configPath: string = CONFIG_FILE): Promise<KeepassxcSecretsConfig | null> {
	let raw: string;
	try {
		raw = await readFile(configPath, "utf-8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") {
			return null;
		}
		throw secretsUnavailable(`Unable to read the secrets configuration at ${configPath}${code ? ` (${code})` : ""}.`);
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(raw) as unknown;
	} catch {
		throw secretsUnavailable(`The configuration at ${configPath} is not valid JSON.`);
	}

	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw secretsUnavailable(`The configuration at ${configPath} must be a JSON object.`);
	}

	const secrets = (parsed as Record<string, unknown>).secrets;
	if (secrets === undefined) {
		return null;
	}
	return parseSecretsConfig(secrets);
}
