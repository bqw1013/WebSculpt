/** Normalized command error shape shared by the daemon, transport, and CLI. */
export interface CommandErrorPayload {
	code: string;
	message: string;
	domain?: string;
	field?: string;
}

/**
 * Extension fields allowed per error code.
 *
 * Everything else is dropped so arbitrary Error properties never cross the
 * daemon IPC or reach structured output.
 */
const ALLOWED_EXTENSION_FIELDS: Record<string, readonly string[]> = {
	SECRET_NOT_FOUND: ["domain", "field"],
};

/**
 * Converts any thrown value into the shared command error payload.
 *
 * The message and code are preserved as-is; only explicitly allowlisted
 * extension fields are copied. Secret redaction happens before this function
 * runs.
 */
export function normalizeCommandError(error: unknown): CommandErrorPayload {
	const message = error instanceof Error ? error.message : String(error);
	const rawCode = error instanceof Error ? (error as Error & { code?: unknown }).code : undefined;
	const code = typeof rawCode === "string" ? rawCode : "COMMAND_EXECUTION_ERROR";
	const payload: CommandErrorPayload = { code, message };

	const allowed = ALLOWED_EXTENSION_FIELDS[code];
	if (allowed && error !== null && typeof error === "object") {
		const record = error as Record<string, unknown>;
		const target = payload as unknown as Record<string, unknown>;
		for (const key of allowed) {
			const value = record[key];
			if (typeof value === "string") {
				target[key] = value;
			}
		}
	}

	return payload;
}

/** Creates an Error carrying a structured code and optional allowlisted fields. */
export function createCommandError(
	code: string,
	message: string,
	extensions: { domain?: string; field?: string } = {},
): Error & { code: string; domain?: string; field?: string } {
	const error = new Error(message) as Error & { code: string; domain?: string; field?: string };
	error.code = code;
	if (extensions.domain !== undefined) error.domain = extensions.domain;
	if (extensions.field !== undefined) error.field = extensions.field;
	return error;
}
