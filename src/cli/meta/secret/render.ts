import type { KeepassxcSecretsConfig } from "../../../infra/secrets/types.js";
import type { SecretField } from "../../../types/index.js";
import { renderError } from "../../output/error.js";
import type { MetaCommandError } from "../../output/types.js";

/** Result shape for a successful `secret list`; values are never included. */
export interface SecretListResult {
	success: true;
	backend: "keepassxc";
	entries: Array<{
		domain: string;
		fields: SecretField[];
	}>;
}

/** A single domain outcome from `secret check`. */
export interface SecretCheckEntry {
	domain: string;
	status: "ok" | "missing";
	code?: string;
	missing?: SecretField[];
}

/** Result shape for a fully passing `secret check`. */
export interface SecretCheckSuccess {
	success: true;
	backend: "keepassxc";
	results: Array<{
		domain: string;
		status: "ok";
	}>;
}

/** Normalized failure returned by a secret command; location metadata is optional. */
export interface SecretCommandFailure extends MetaCommandError {
	error: {
		code: string;
		message: string;
		domain?: string;
		field?: SecretField;
	};
}

/**
 * Result shape for a failed `secret check`.
 * `backend` and `results` are present when per-domain results are available.
 */
export interface SecretCheckFailure extends SecretCommandFailure {
	backend?: "keepassxc";
	results?: SecretCheckEntry[];
}

/** Result shape for `secret config`; `config` is present only when configured. */
export type SecretConfigShowResult =
	| { success: true; configured: false }
	| { success: true; configured: true; config: KeepassxcSecretsConfig };

/** Result shape for a successful `secret config set`; never includes credential values. */
export interface SecretConfigSetResult {
	success: true;
	config: KeepassxcSecretsConfig;
	/** True when the configuration passed a probe before writing; false when verification was skipped. */
	verified: boolean;
	/** Absolute path filled in by automatic detection, when one was found. */
	detectedExecutable?: string;
}

/** Result shape for a successful `secret config clear`; `cleared` reports whether anything changed. */
export interface SecretConfigClearResult {
	success: true;
	cleared: boolean;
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

/** Prints the backend readiness line followed by one `ok` line per domain. */
export function renderSecretCheckSuccess(result: SecretCheckSuccess): void {
	console.log(`backend: ${result.backend} (ready)`);
	for (const entry of result.results) {
		console.log(`  ${entry.domain}: ok`);
	}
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

/** Renders a secret-check failure, delegating errors without per-domain results to the shared renderer. */
export function renderSecretCheckFailureOutcome(result: SecretCheckFailure | MetaCommandError): void {
	if ("results" in result) {
		renderSecretCheckFailure(result);
		return;
	}
	renderError(result);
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

/** Prints whether a configuration was removed or was already absent. */
export function renderSecretConfigClear(result: SecretConfigClearResult): void {
	console.log(`secrets: ${result.cleared ? "cleared" : "nothing to clear"}`);
}
