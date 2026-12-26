import type { ValidationDetail } from "../../../../types/index.js";

/**
 * Appends an error-level validation detail to the shared result list.
 *
 * @param details Shared list receiving validation details.
 * @param code Stable validation issue code.
 * @param message Human-readable validation message.
 */
export function addValidationError(details: ValidationDetail[], code: string, message: string): void {
	details.push({ code, message, level: "error" });
}

/**
 * Appends a warning-level validation detail to the shared result list.
 *
 * @param details Shared list receiving validation details.
 * @param code Stable validation issue code.
 * @param message Human-readable validation message.
 */
export function addValidationWarning(details: ValidationDetail[], code: string, message: string): void {
	details.push({ code, message, level: "warning" });
}
