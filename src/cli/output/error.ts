import type { MetaCommandError } from "./types.js";

/** Renders a failed command result with its optional validation details. */
export function renderError(result: MetaCommandError): void {
	console.log(`${result.error.code}: ${result.error.message}`);
	if ("details" in result.error && Array.isArray(result.error.details)) {
		for (const detail of result.error.details) {
			console.log(`  [${detail.level.toUpperCase()}] ${detail.code}: ${detail.message}`);
		}
	}
}
