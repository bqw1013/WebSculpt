import { SECRET_FIELDS, type SecretField, type SecretsDeclaration, type ValidationDetail } from "../../types/index.js";

const SECRET_FIELD_SET = new Set<string>(SECRET_FIELDS);
/** Canonical order of secret declaration groups. */
export const SECRET_GROUP_ORDER = ["required", "optional"] as const;
const SECRET_GROUP_SET = new Set<string>(SECRET_GROUP_ORDER);

/** Returns declared credential fields in canonical `required` then `optional` order. */
export function declaredSecretFields(declaration: SecretsDeclaration | undefined): SecretField[] {
	if (!declaration) {
		return [];
	}
	return SECRET_GROUP_ORDER.flatMap((group) => declaration[group] ?? []);
}

/** Whether a declaration names at least one credential field. */
export function hasDeclaredSecretFields(declaration: SecretsDeclaration | undefined): boolean {
	return declaredSecretFields(declaration).length > 0;
}

function addError(details: ValidationDetail[], code: string, message: string): void {
	details.push({ code, message, level: "error" });
}

/**
 * Validates the optional `secrets` object of a command manifest.
 *
 * Checks structure, the `username`/`password`/`totp` field whitelist, duplicate
 * declarations across both groups, and that only browser commands declare
 * credentials. Shared by manifest validation and `secret check` so both apply
 * identical rules without re-running full source validation.
 */
export function validateSecretsDeclaration(secrets: unknown, runtime: string): ValidationDetail[] {
	const details: ValidationDetail[] = [];
	if (secrets === undefined) {
		return details;
	}

	if (runtime !== "browser") {
		addError(details, "SECRETS_RUNTIME_MISMATCH", "Only browser runtime commands may declare 'secrets'");
	}

	if (typeof secrets !== "object" || secrets === null || Array.isArray(secrets)) {
		addError(details, "INVALID_SECRETS", "Manifest 'secrets' must be an object");
		return details;
	}

	const record = secrets as Record<string, unknown>;
	for (const key of Object.keys(record)) {
		if (!SECRET_GROUP_SET.has(key)) {
			addError(details, "INVALID_SECRETS", `Manifest 'secrets' contains unsupported key "${key}"`);
		}
	}

	const seen = new Set<string>();
	for (const group of SECRET_GROUP_ORDER) {
		const value = record[group];
		if (value === undefined) {
			continue;
		}
		if (!Array.isArray(value)) {
			addError(details, "INVALID_SECRETS", `Manifest 'secrets.${group}' must be an array`);
			continue;
		}
		for (let index = 0; index < value.length; index++) {
			const field = value[index];
			if (typeof field !== "string") {
				addError(
					details,
					"INVALID_SECRETS",
					`Manifest 'secrets.${group}' element at index ${index} must be a string`,
				);
				continue;
			}
			if (!SECRET_FIELD_SET.has(field)) {
				addError(
					details,
					"INVALID_SECRET_FIELD",
					`Unsupported secret field "${field}"; allowed fields are ${SECRET_FIELDS.join(", ")}`,
				);
				continue;
			}
			if (seen.has(field)) {
				addError(details, "DUPLICATE_SECRET_FIELD", `Secret field "${field}" is declared more than once`);
				continue;
			}
			seen.add(field);
		}
	}

	return details;
}

/**
 * Narrows a manifest `secrets` value to a declaration with field arrays.
 * Structure validation must run first; this helper only copies known groups.
 */
export function normalizeSecretsDeclaration(secrets: unknown): SecretsDeclaration | undefined {
	if (typeof secrets !== "object" || secrets === null || Array.isArray(secrets)) {
		return undefined;
	}
	const record = secrets as Record<string, unknown>;
	const declaration: SecretsDeclaration = {};
	for (const group of SECRET_GROUP_ORDER) {
		const value = record[group];
		if (Array.isArray(value)) {
			declaration[group] = value.filter(
				(field): field is SecretField => typeof field === "string" && SECRET_FIELD_SET.has(field),
			);
		}
	}
	return declaration;
}
