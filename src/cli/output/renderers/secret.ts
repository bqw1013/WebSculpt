import { SECRET_GROUP_ORDER } from "../../../infra/secrets/declaration.js";
import type { KeepassxcSecretsConfig } from "../../../infra/secrets/types.js";
import type { SecretsDeclaration } from "../../../types/index.js";
import type {
	MetaCommandResult,
	SecretCheckFailure,
	SecretCheckSuccess,
	SecretConfigClearResult,
	SecretConfigSetResult,
	SecretConfigShowResult,
	SecretListResult,
} from "../types.js";

/**
 * Formats a secrets declaration as indented `required` and `optional` lines.
 *
 * Groups always render as `required` then `optional`, with an empty group as `-`.
 * Malformed input is tolerated because raw manifests are not schema-validated here:
 * non-array groups render as empty and non-string entries are dropped.
 */
export function formatSecretDeclarationLines(secrets: SecretsDeclaration): string[] {
	return SECRET_GROUP_ORDER.map((group) => {
		const value: unknown = secrets[group];
		const fields = Array.isArray(value) ? value.filter((field): field is string => typeof field === "string") : [];
		return `  ${group}: ${fields.length > 0 ? fields.join(", ") : "-"}`;
	});
}

/** Matches a successful `secret list` result. */
export function isSecretListResult(r: MetaCommandResult): r is SecretListResult {
	return r.success && "backend" in r && "entries" in r && Array.isArray((r as SecretListResult).entries);
}

/** Prints one `<domain>: <fields>` line per entry, or an explicit empty message. */
export function renderSecretList(result: SecretListResult): void {
	if (result.entries.length === 0) {
		console.log("No credential entries found in the configured KeePassXC database.");
		return;
	}
	for (const entry of result.entries) {
		console.log(`${entry.domain}: ${entry.fields.join(", ")}`);
	}
}

/** Matches a fully passing `secret check` result. */
export function isSecretCheckSuccess(r: MetaCommandResult): r is SecretCheckSuccess {
	return r.success && "backend" in r && "results" in r && Array.isArray((r as SecretCheckSuccess).results);
}

/** Prints the backend readiness line followed by one `ok` line per domain. */
export function renderSecretCheckSuccess(result: SecretCheckSuccess): void {
	console.log(`backend: ${result.backend} (ready)`);
	for (const entry of result.results) {
		console.log(`  ${entry.domain}: ok`);
	}
}

/** Matches a `secret check` failure that carries per-domain results. */
export function isSecretCheckFailure(r: MetaCommandResult): r is SecretCheckFailure {
	return !r.success && "backend" in r && "results" in r && Array.isArray((r as SecretCheckFailure).results);
}

/** Prints the error line followed by each domain's status and missing fields. */
export function renderSecretCheckFailure(result: SecretCheckFailure): void {
	console.log(`${result.error.code}: ${result.error.message}`);
	for (const entry of result.results ?? []) {
		if (entry.status === "missing") {
			const missing = entry.missing && entry.missing.length > 0 ? ` (${entry.missing.join(", ")})` : "";
			console.log(`  ${entry.domain}: missing${missing}`);
		} else {
			console.log(`  ${entry.domain}: ok`);
		}
	}
}

/** Formats the persisted configuration fields shared by show and set output. */
function formatSecretsConfigLines(config: KeepassxcSecretsConfig): string[] {
	return [
		`backend: ${config.backend}`,
		`unlock: ${config.unlock}`,
		`database: ${config.database}`,
		`keyfile: ${config.keyfile}`,
		...(config.group === undefined ? [] : [`group: ${config.group}`]),
		...(config.executable === undefined ? [] : [`executable: ${config.executable}`]),
	];
}

/** Matches a successful `secret config` result. */
export function isSecretConfigShowResult(r: MetaCommandResult): r is SecretConfigShowResult {
	return r.success && "configured" in r;
}

/** Prints the saved configuration or an actionable not-configured message. */
export function renderSecretConfigShow(result: SecretConfigShowResult): void {
	if (!result.configured) {
		console.log("secrets: not configured");
		console.log('Run "websculpt secret config set --database <path> --keyfile <path>" to configure it.');
		return;
	}
	for (const line of formatSecretsConfigLines(result.config)) {
		console.log(line);
	}
}

/** Matches a successful `secret config set` result. */
export function isSecretConfigSetResult(r: MetaCommandResult): r is SecretConfigSetResult {
	return r.success && "verified" in r && "config" in r;
}

/** Prints the write confirmation, any detected executable, and the saved configuration. */
export function renderSecretConfigSet(result: SecretConfigSetResult): void {
	console.log(`secrets: saved (${result.verified ? "verified" : "verification skipped"})`);
	if (result.detectedExecutable !== undefined) {
		console.log(`detected executable: ${result.detectedExecutable}`);
	}
	for (const line of formatSecretsConfigLines(result.config)) {
		console.log(line);
	}
}

/** Matches a successful `secret config clear` result. */
export function isSecretConfigClearResult(r: MetaCommandResult): r is SecretConfigClearResult {
	return r.success && "cleared" in r;
}

/** Prints whether a configuration was removed or was already absent. */
export function renderSecretConfigClear(result: SecretConfigClearResult): void {
	console.log(`secrets: ${result.cleared ? "cleared" : "nothing to clear"}`);
}
