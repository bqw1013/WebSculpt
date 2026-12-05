export type { SecretField, SecretsDeclaration } from "../../types/index.js";

import type { SecretField } from "../../types/index.js";

/**
 * Strictly validated KeePassXC secrets configuration from `~/.websculpt/config.json`.
 * All paths are expanded absolute paths by the time this object is produced.
 */
export interface KeepassxcSecretsConfig {
	backend: "keepassxc";
	database: string;
	unlock: "keyfile";
	keyfile: string;
	/** Optional group whose direct children are searched. Defaults to the database root. */
	group?: string;
	/** Optional absolute path to the KeePassXC CLI. Defaults to `keepassxc-cli` on PATH. */
	executable?: string;
}

/** A database entry and the credential fields it currently provides. */
export interface SecretEntry {
	domain: string;
	fields: SecretField[];
}

/** Credential values read from a single entry; missing or empty fields are omitted. */
export type SecretFieldValues = Partial<Record<SecretField, string>>;

/**
 * Result of reading a domain entry.
 *
 * `status` distinguishes "database unlocked but no usable record" cases, so
 * callers never mistake a missing entry for an unavailable backend.
 */
export interface DomainReadResult {
	status: "ok" | "missing" | "duplicate";
	values: SecretFieldValues;
	/** Requested fields that are absent or empty in the entry. */
	missing: SecretField[];
}

/** Narrow backend interface implemented by the KeePassXC adapter. */
export interface SecretsBackend {
	/** Verifies that the database unlocks without reading any entry fields. */
	probe(signal?: AbortSignal): Promise<void>;
	/** Lists every direct child entry and its available credential fields. */
	listEntries(signal?: AbortSignal): Promise<SecretEntry[]>;
	/** Reads the requested fields from the single entry matching `domain`. */
	readDomain(domain: string, fields: SecretField[], signal?: AbortSignal): Promise<DomainReadResult>;
}

/** Error codes produced by the secrets subsystem. */
export type SecretErrorCode = "SECRETS_UNAVAILABLE" | "SECRET_NOT_FOUND";

/** Safe location details carried by {@link SecretError}; never includes values. */
export interface SecretErrorDetails {
	domain?: string;
	field?: SecretField;
}

/** Structured error raised by secrets configuration, backend, or service code. */
export class SecretError extends Error {
	readonly code: SecretErrorCode;
	readonly domain?: string;
	readonly field?: SecretField;

	constructor(code: SecretErrorCode, message: string, details: SecretErrorDetails = {}) {
		super(message);
		this.name = "SecretError";
		this.code = code;
		this.domain = details.domain;
		this.field = details.field;
	}
}

/** Type guard for {@link SecretError}. */
export function isSecretError(error: unknown): error is SecretError {
	return error instanceof SecretError;
}

/** Creates a `SECRETS_UNAVAILABLE` error. */
export function secretsUnavailable(message: string): SecretError {
	return new SecretError("SECRETS_UNAVAILABLE", message);
}

/** Creates a `SECRET_NOT_FOUND` error carrying safe domain/field location metadata. */
export function secretNotFound(message: string, details: SecretErrorDetails = {}): SecretError {
	return new SecretError("SECRET_NOT_FOUND", message, details);
}
