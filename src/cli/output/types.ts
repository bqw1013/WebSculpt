import type { ValidationDetail } from "../../types/index.js";

/** Output format for meta command results. */
export type OutputFormat = "human" | "json";

/** Base shape shared by successful meta command results. */
export interface CommandSuccessBase {
	success: true;
}

/** Normalized error result returned by meta command handlers on failure. */
export interface MetaCommandError {
	success: false;
	error: {
		code: string;
		message: string;
	};
}

/** Result shape for a command validation error with structured details. */
export interface ValidationErrorResult extends MetaCommandError {
	error: {
		code: "VALIDATION_ERROR";
		message: string;
		details: ValidationDetail[];
	};
}
