import type { ValidationDetail } from "../../types/index.js";

/** Output format for command results. */
export type OutputFormat = "human" | "json";

/** Base shape shared by successful command results. */
export interface CommandSuccessBase {
	success: true;
}

/** Base shape shared by failed command results. */
export interface CommandFailureBase {
	success: false;
	error: {
		code: string;
		message: string;
	};
}

/** Normalized error result returned by meta command handlers on failure. */
export interface MetaCommandError extends CommandFailureBase {}

/** Result shape for a command validation error with structured details. */
export interface ValidationErrorResult extends MetaCommandError {
	error: {
		code: "VALIDATION_ERROR";
		message: string;
		details: ValidationDetail[];
	};
}
