import { isSecretError } from "../../../infra/secrets/types.js";
import { SECRET_FIELDS, type SecretField } from "../../../types/index.js";
import type { SecretCheckFailure } from "../../output/types.js";

/** Orders credential fields as username, password, totp regardless of input order. */
export function orderSecretFields(fields: Iterable<SecretField>): SecretField[] {
	const present = new Set(fields);
	return SECRET_FIELDS.filter((field) => present.has(field));
}

/** Compares domain names deterministically without depending on process locale. */
export function compareSecretDomains(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Converts a thrown credentials error into a normalized failure result.
 *
 * Only safe location metadata (domain/field) is copied; messages from the
 * secrets layer never contain field values.
 */
export function secretFailureResult(error: unknown): SecretCheckFailure {
	if (isSecretError(error)) {
		return {
			success: false,
			error: {
				code: error.code,
				message: error.message,
				...(error.domain === undefined ? {} : { domain: error.domain }),
				...(error.field === undefined ? {} : { field: error.field }),
			},
		};
	}
	const message = error instanceof Error ? error.message : String(error);
	return { success: false, error: { code: "SECRETS_UNAVAILABLE", message } };
}
