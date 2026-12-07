import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { CONFIG_FILE } from "../paths.js";
import { readConfigDocument } from "./config-store.js";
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

/**
 * Resolves a path supplied on the command line.
 *
 * Expands a leading `~`, then resolves ordinary relative paths against the
 * current working directory. Only command-line input is normalized; paths
 * already stored in the configuration keep the strict read rules below.
 */
export function normalizeCommandLinePath(value: string): string {
	return resolve(expandHomePath(value));
}

function invalidConfig(message: string): never {
	throw secretsUnavailable(`Invalid secrets configuration: ${message}`);
}

function invalidInput(message: string): never {
	throw secretsUnavailable(`Invalid secret config set arguments: ${message}`);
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

/**
 * Validates an unknown value as a complete `secrets` object and returns the
 * normalized configuration.
 *
 * Paths may use `~` but must otherwise be absolute; relative paths are rejected
 * so the daemon never reinterprets them against a different working directory.
 */
export function validateSecretsConfig(value: unknown): KeepassxcSecretsConfig {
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
	const document = await readConfigDocument(configPath);
	if (!document || document.secrets === undefined) {
		return null;
	}
	return validateSecretsConfig(document.secrets);
}

/** Explicit set/clear operations accepted by `secret config set`. */
export interface SecretsConfigUpdate {
	database?: string;
	keyfile?: string;
	group?: string;
	executable?: string;
	clearGroup?: boolean;
	clearExecutable?: boolean;
}

function pickPath(key: string, updated: string | undefined, existing: string | undefined): string | undefined {
	if (updated === undefined) {
		return existing;
	}
	if (updated.trim().length === 0) {
		invalidInput(`"${key}" must be a non-empty string.`);
	}
	return normalizeCommandLinePath(updated);
}

/**
 * Builds the next `secrets` configuration from the existing one and explicit
 * set/clear operations, then re-validates it with the strict rules.
 *
 * The first configuration requires both `database` and `keyfile` and always
 * writes the fixed backend/unlock pair. Later calls merge only the provided
 * fields so unrelated settings survive; `clearGroup`/`clearExecutable` remove
 * optional fields. Command-line paths are normalized before validation.
 */
export function mergeSecretsConfig(
	existing: KeepassxcSecretsConfig | null,
	update: SecretsConfigUpdate,
): KeepassxcSecretsConfig {
	if (update.group !== undefined && update.clearGroup) {
		invalidInput('"--group" and "--clear-group" cannot be used together.');
	}
	if (update.executable !== undefined && update.clearExecutable) {
		invalidInput('"--executable" and "--clear-executable" cannot be used together.');
	}
	if (!existing && (update.database === undefined || update.keyfile === undefined)) {
		invalidInput('The first "secret config set" requires both "--database" and "--keyfile".');
	}

	const candidate: Record<string, unknown> = {
		backend: "keepassxc",
		unlock: "keyfile",
		database: pickPath("database", update.database, existing?.database),
		keyfile: pickPath("keyfile", update.keyfile, existing?.keyfile),
	};

	const group = update.clearGroup ? undefined : (update.group ?? existing?.group);
	if (group !== undefined) {
		candidate.group = group;
	}

	const executable = update.clearExecutable
		? undefined
		: pickPath("executable", update.executable, existing?.executable);
	if (executable !== undefined) {
		candidate.executable = executable;
	}

	return validateSecretsConfig(candidate);
}
