/** Placeholder used for redacted secret values. */
export const REDACTED_VALUE = "***";

const SENSITIVE_KEY_SET = new Set(["password", "totp"]);

/** Execution-scoped redactor that masks values actually loaded during a command. */
export interface SecretRedactor {
	/** Registers a non-empty secret value to mask in subsequent output. */
	register(value: string): void;
	/** Replaces every registered secret occurrence in a string. */
	redactText(text: string): string;
	/** Recursively masks secrets in structured data and obvious secret fields. */
	redactValue(value: unknown): unknown;
}

function isPlainObject(value: object): boolean {
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

/**
 * Creates an execution-scoped redactor.
 *
 * Only values explicitly registered on this instance are replaced, so
 * concurrent commands never widen each other's replacement scope. Empty
 * values are ignored to avoid masking every occurrence of nothing.
 */
export function createSecretRedactor(): SecretRedactor {
	const secrets = new Set<string>();

	function redactText(text: string): string {
		if (secrets.size === 0) return text;
		const values = [...secrets].sort((left, right) => right.length - left.length);
		let result = text;
		for (const secret of values) {
			result = result.split(secret).join(REDACTED_VALUE);
		}
		return result;
	}

	function redactValue(value: unknown): unknown {
		if (typeof value === "string") {
			return redactText(value);
		}
		if (Array.isArray(value)) {
			return value.map((item) => redactValue(item));
		}
		// Command results cross IPC as JSON, so only plain objects and arrays are
		// traversed; class instances, Maps, and Buffers are left untouched.
		if (value !== null && typeof value === "object" && isPlainObject(value)) {
			const result: Record<string, unknown> = {};
			for (const [key, nested] of Object.entries(value)) {
				const isSensitiveKey = SENSITIVE_KEY_SET.has(key.toLowerCase());
				if (isSensitiveKey && nested !== undefined && nested !== null && nested !== "") {
					result[key] = REDACTED_VALUE;
				} else {
					result[key] = redactValue(nested);
				}
			}
			return result;
		}
		return value;
	}

	return {
		register(value) {
			if (value.length > 0) {
				secrets.add(value);
			}
		},
		redactText,
		redactValue,
	};
}

/**
 * Returns a copy of an error with its message and custom properties redacted.
 * Structured codes and allowlisted location fields are preserved for the shared
 * error normalizer to filter.
 */
export function redactCommandError(error: unknown, redactor: SecretRedactor): Error {
	const original = error instanceof Error ? error : new Error(String(error));
	const redacted = new Error(redactor.redactText(original.message)) as Error & Record<string, unknown>;
	if (original.name !== "Error") {
		redacted.name = original.name;
	}
	for (const key of Object.keys(original)) {
		const value = (original as unknown as Record<string, unknown>)[key];
		redacted[key] = typeof value === "string" ? redactor.redactText(value) : redactor.redactValue(value);
	}
	return redacted;
}
