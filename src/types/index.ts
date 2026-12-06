/** Supported execution runtimes for a command entry. */
export type CommandRuntime = "node" | "shell" | "python" | "browser";

/** Credential fields that commands may declare and read through the secrets backend. */
export const SECRET_FIELDS = ["username", "password", "totp"] as const;

/** A single credential field supported by the secrets subsystem. */
export type SecretField = (typeof SECRET_FIELDS)[number];

/** Declares which credential fields a command requires or may optionally read. */
export interface SecretsDeclaration {
	required?: SecretField[];
	optional?: SecretField[];
}

/** CLI shape of a command parameter. Omitted types keep the legacy value-option form. */
export type CommandParameterType = "string" | "boolean";

/** Defines a single parameter for an extension command. */
export interface CommandParameter {
	name: string;
	description?: string;
	required?: boolean;
	default?: string | number | boolean;
	/** Explicit CLI type; `boolean` registers a valueless flag. */
	type?: CommandParameterType;
}

/** Returns the effective CLI type; an omitted type keeps the value-option form. */
export function effectiveParameterType(parameter: CommandParameter): CommandParameterType {
	return parameter.type === "boolean" ? "boolean" : "string";
}

/** Defines the metadata and contract for a single WebSculpt command. */
export interface CommandManifest {
	id: string;
	domain: string;
	action: string;
	description: string;
	parameters?: CommandParameter[];
	/** Execution runtime. Defaults to "node" if omitted. */
	runtime?: CommandRuntime;
	/** Optional command-specific prerequisites (e.g., "Requires user login"). */
	prerequisites?: string[];
	/** Whether this command requires a browser environment. */
	requiresBrowser: boolean;
	/** Whether this command requires user authentication. */
	authRequired?: "required" | "not-required" | "unknown";
	/** Credential fields this command may read from the secrets backend. */
	secrets?: SecretsDeclaration;
}

/** A single validation detail emitted by the layered validation system. */
export interface ValidationDetail {
	code: string;
	message: string;
	level: "error" | "warning";
}
