import { printKeyValue } from "../../output/formatters.js";
import type { CommandSuccessBase } from "../../output/types.js";

/** Successful result of a scope command that reports a status message. */
export interface ScopeMessageResult extends CommandSuccessBase {
	message: string;
}

/** Successful result of `scope init`. */
export type ScopeInitResult = ScopeMessageResult;

/** Successful result of `scope add`. */
export type ScopeAddResult = ScopeMessageResult;

/** Successful result of `scope remove`. */
export type ScopeRemoveResult = ScopeMessageResult;

/** Successful result of `scope destroy`. */
export type ScopeDestroyResult = ScopeMessageResult;

/** Successful result of `scope show` that lists the configured commands. */
export interface ScopeShowResult extends CommandSuccessBase {
	scopeCommands: Array<{
		command: string;
		valid: boolean;
	}>;
}

/** Successful result of `scope show`, including the no-scope message variant. */
export type ScopeShowSuccess = ScopeShowResult | ScopeMessageResult;

/** Prints a scope command's status message. */
export function renderScopeMessage(result: ScopeMessageResult): void {
	console.log(result.message);
}

/** Prints configured scoped commands or the message explaining that no scope exists. */
export function renderScopeShowResult(result: ScopeShowSuccess): void {
	if ("message" in result) {
		renderScopeMessage(result);
		return;
	}

	if (result.scopeCommands.length === 0) {
		console.log("No commands configured in scope.");
		return;
	}

	console.log("Scoped commands:");
	for (const entry of result.scopeCommands) {
		const status = entry.valid ? "valid" : "missing";
		printKeyValue(`  ${entry.command}:`, status);
	}
}
