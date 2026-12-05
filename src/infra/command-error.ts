/** Completion reasons carried by `MANUAL_LOGIN_REQUIRED` and `waitUntil`. */
export const MANUAL_LOGIN_REASONS = ["timeout", "aborted", "page_closed"] as const;

/** One of {@link MANUAL_LOGIN_REASONS}. */
export type ManualLoginReason = (typeof MANUAL_LOGIN_REASONS)[number];

/** Allowlisted extension fields accepted by {@link createCommandError}. */
export interface CommandErrorExtensions {
	domain?: string;
	field?: string;
	loginUrl?: string;
	reason?: ManualLoginReason;
}

/** Normalized command error shape shared by the daemon, transport, and CLI. */
export interface CommandErrorPayload extends CommandErrorExtensions {
	code: string;
	message: string;
}

type ExtensionKey = keyof CommandErrorExtensions;

interface ExtensionField {
	key: ExtensionKey;
	/** Returns the normalized value, or `undefined` when the input is not acceptable. */
	accept(value: unknown): string | undefined;
}

const MANUAL_LOGIN_REASON_SET: ReadonlySet<string> = new Set(MANUAL_LOGIN_REASONS);

function stringField(key: ExtensionKey): ExtensionField {
	return { key, accept: (value) => (typeof value === "string" ? value : undefined) };
}

function manualLoginReasonField(): ExtensionField {
	return {
		key: "reason",
		accept: (value) => (typeof value === "string" && MANUAL_LOGIN_REASON_SET.has(value) ? value : undefined),
	};
}

/**
 * Extension fields allowed per error code.
 *
 * Everything else is dropped so arbitrary Error properties never cross the
 * daemon IPC or reach structured output.
 */
const ALLOWED_EXTENSION_FIELDS: Record<string, readonly ExtensionField[]> = {
	SECRET_NOT_FOUND: [stringField("domain"), stringField("field")],
	MANUAL_LOGIN_REQUIRED: [stringField("loginUrl"), manualLoginReasonField()],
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
		for (const field of allowed) {
			const value = field.accept(record[field.key]);
			if (value !== undefined) {
				target[field.key] = value;
			}
		}
	}

	return payload;
}

/**
 * Restores an Error from an already-normalized payload.
 *
 * Extension fields are re-validated against the same allowlist, so the field
 * list has a single definition.
 */
export function commandErrorFromPayload(payload: CommandErrorPayload): Error {
	return createCommandError(payload.code, payload.message, allowlistedExtensions(payload));
}

function allowlistedExtensions(payload: CommandErrorPayload): CommandErrorExtensions {
	const allowed = ALLOWED_EXTENSION_FIELDS[payload.code];
	if (!allowed) {
		return {};
	}
	const extensions: CommandErrorExtensions = {};
	const source = payload as unknown as Record<string, unknown>;
	for (const field of allowed) {
		const value = field.accept(source[field.key]);
		if (value !== undefined) {
			(extensions as Record<ExtensionKey, string | undefined>)[field.key] = value;
		}
	}
	return extensions;
}

/** Creates an Error carrying a structured code and optional allowlisted fields. */
export function createCommandError(
	code: string,
	message: string,
	extensions: CommandErrorExtensions = {},
): Error & { code: string } & CommandErrorExtensions {
	const error = new Error(message) as Error & { code: string } & CommandErrorExtensions;
	error.code = code;
	for (const [key, value] of Object.entries(extensions) as Array<[ExtensionKey, string | undefined]>) {
		if (value !== undefined) {
			error[key] = value as never;
		}
	}
	return error;
}

/** Creates the `COMMAND_CANCELLED` error for a cooperatively cancelled command. */
export function commandCancelledError(): Error {
	return createCommandError("COMMAND_CANCELLED", "Command was cancelled");
}
