import { type CommandErrorPayload, createCommandError } from "../../infra/command-error.js";
import { normalizeSecretsDeclaration, validateSecretsDeclaration } from "../../infra/secrets/declaration.js";
import type { SecretsDeclaration } from "../../types/index.js";

export interface SocketRequest {
	id: number;
	method: string;
	params?: Record<string, unknown>;
}

export interface SocketResponse {
	id: number;
	result?: unknown;
	error?: CommandErrorPayload;
}

/**
 * Execution request for a browser command.
 *
 * Carries only manifest-derived metadata. Credential values, secrets
 * configuration, and unlock material never travel over the IPC channel.
 */
export interface BrowserCommandRequest {
	commandPath: string;
	params: Record<string, string>;
	cwd?: string;
	command: {
		domain: string;
		action: string;
		/** Fields the command is authorized to read from the secrets backend. */
		secrets?: SecretsDeclaration;
	};
}

function invalidParams(message: string): Error {
	return createCommandError("INVALID_PARAMS", message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseParams(input: unknown): Record<string, string> {
	if (input === undefined) {
		return {};
	}
	if (!isRecord(input)) {
		throw invalidParams("'params' must be an object");
	}
	const params: Record<string, string> = {};
	for (const [key, value] of Object.entries(input)) {
		if (typeof value !== "string") {
			throw invalidParams(`'params.${key}' must be a string`);
		}
		params[key] = value;
	}
	return params;
}

function parseCommand(input: unknown): BrowserCommandRequest["command"] {
	if (!isRecord(input)) {
		throw invalidParams("Missing or invalid 'command' in params");
	}
	const { domain, action } = input;
	if (typeof domain !== "string" || domain.length === 0) {
		throw invalidParams("Missing or invalid 'command.domain' in params");
	}
	if (typeof action !== "string" || action.length === 0) {
		throw invalidParams("Missing or invalid 'command.action' in params");
	}

	const command: BrowserCommandRequest["command"] = { domain, action };
	if (input.secrets !== undefined) {
		if (!isRecord(input.secrets)) {
			throw invalidParams("'command.secrets' must be an object");
		}
		const details = validateSecretsDeclaration(input.secrets, "browser");
		const errors = details.filter((detail) => detail.level === "error");
		if (errors.length > 0) {
			throw invalidParams(errors.map((detail) => detail.message).join("; "));
		}
		command.secrets = normalizeSecretsDeclaration(input.secrets);
	}
	return command;
}

/**
 * Validates untrusted IPC input into a {@link BrowserCommandRequest}.
 *
 * The TypeScript type is not a substitute for validation at the socket
 * boundary. Any structural or declaration violation raises `INVALID_PARAMS`.
 */
export function parseBrowserCommandRequest(input: unknown): BrowserCommandRequest {
	if (!isRecord(input)) {
		throw invalidParams("Run request params must be an object");
	}
	const { commandPath, cwd } = input;
	if (typeof commandPath !== "string" || commandPath.length === 0) {
		throw invalidParams("Missing or invalid 'commandPath' in params");
	}
	if (cwd !== undefined && typeof cwd !== "string") {
		throw invalidParams("'cwd' must be a string when present");
	}

	const request: BrowserCommandRequest = {
		commandPath,
		params: parseParams(input.params),
		command: parseCommand(input.command),
	};
	if (cwd !== undefined) {
		request.cwd = cwd;
	}
	return request;
}

/**
 * Validates the params of a `cancel` request and returns the target run ID.
 * The target must belong to the same connection; that check happens server-side.
 */
export function parseCancelRequestParams(input: unknown): number {
	if (!isRecord(input) || typeof input.requestId !== "number" || !Number.isInteger(input.requestId)) {
		throw invalidParams("'params.requestId' must be an integer");
	}
	return input.requestId;
}

/**
 * True when a browser command runs a manual login in waiting mode.
 *
 * Both the CLI (two-stage SIGINT) and the daemon (cancellation mapping) must
 * agree on this rule, so it is defined once for both processes.
 */
export function isManualLoginWait(action: string, params: Record<string, string>): boolean {
	return action === "login" && params.wait === "true";
}

/**
 * Splits a buffer into complete lines and returns the remaining incomplete buffer.
 */
export function splitLines(buffer: string): [string[], string] {
	const lines = buffer.split("\n");
	const remainder = lines.pop() ?? "";
	return [lines, remainder];
}
