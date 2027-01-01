import { renderError } from "./error.js";
import { printJson } from "./formatters.js";
import type { CommandFailureBase, CommandSuccessBase, MetaCommandError, OutputFormat } from "./types.js";

/**
 * Renders a command result as human-readable text or JSON.
 *
 * Human output delegates successful results to `renderSuccess` and failed results
 * to `renderFailure` or the default error renderer. Failed results set the process
 * exit code to 1 in both formats.
 */
export function renderOutput<
	TSuccess extends CommandSuccessBase,
	TFailure extends CommandFailureBase = MetaCommandError,
>(
	result: TSuccess | TFailure,
	format: OutputFormat,
	renderSuccess: (result: TSuccess) => void,
	renderFailure?: (result: TFailure) => void,
): void {
	if (format === "json") {
		printJson(result);
		if (!result.success) {
			process.exitCode = 1;
		}
		return;
	}

	if (!result.success) {
		if (renderFailure) {
			renderFailure(result);
		} else {
			renderError(result);
		}
		process.exitCode = 1;
		return;
	}

	renderSuccess(result);
}
