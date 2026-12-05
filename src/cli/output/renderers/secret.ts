import type { MetaCommandResult, SecretCheckFailure, SecretCheckSuccess, SecretListResult } from "../types.js";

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
