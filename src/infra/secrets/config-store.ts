import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { CONFIG_FILE } from "../paths.js";
import { type KeepassxcSecretsConfig, secretsUnavailable } from "./types.js";

/**
 * Reads the complete configuration document (default: the global `config.json`)
 * without dropping unknown fields.
 *
 * Returns `null` when the file is absent. Unreadable files, invalid JSON, and
 * non-object roots raise `SECRETS_UNAVAILABLE` so a corrupted configuration is
 * never mistaken for an empty one.
 */
export async function readConfigDocument(configPath: string = CONFIG_FILE): Promise<Record<string, unknown> | null> {
	let raw: string;
	try {
		raw = await readFile(configPath, "utf-8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") {
			return null;
		}
		throw secretsUnavailable(`Unable to read the configuration at ${configPath}${code ? ` (${code})` : ""}.`);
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
	return parsed as Record<string, unknown>;
}

/**
 * Writes an already-validated `secrets` object while preserving every other
 * field. A missing document starts from `{ version: "1" }`.
 */
export async function writeSecretsConfig(
	secrets: KeepassxcSecretsConfig,
	configPath: string = CONFIG_FILE,
): Promise<void> {
	const document = (await readConfigDocument(configPath)) ?? { version: "1" };
	await writeConfigDocument({ ...document, secrets }, configPath);
}

/**
 * Removes the entire `secrets` field while preserving other fields.
 *
 * Returns `false` without touching the file when the file or field is absent.
 * Only a valid JSON object is required; an invalid `secrets` structure is
 * removed as-is so clearing stays a repair path.
 */
export async function clearSecretsConfig(configPath: string = CONFIG_FILE): Promise<boolean> {
	const document = await readConfigDocument(configPath);
	if (!document || document.secrets === undefined) {
		return false;
	}
	const rest = { ...document };
	delete rest.secrets;
	await writeConfigDocument(rest, configPath);
	return true;
}

/** Replaces the document atomically via a same-directory temporary file. */
async function writeConfigDocument(document: Record<string, unknown>, configPath: string): Promise<void> {
	const directory = dirname(configPath);
	const temporaryPath = join(directory, `.${basename(configPath)}.${randomUUID()}.tmp`);
	try {
		await mkdir(directory, { recursive: true });
		await writeFile(temporaryPath, `${JSON.stringify(document, null, 2)}\n`, "utf8");
		await rename(temporaryPath, configPath);
	} catch (error) {
		await rm(temporaryPath, { force: true }).catch(() => {});
		const code = (error as NodeJS.ErrnoException).code;
		throw secretsUnavailable(`Unable to save the configuration at ${configPath}${code ? ` (${code})` : ""}.`);
	}
}
