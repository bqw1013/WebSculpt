import type { Page } from "playwright-core";
import { createCommandError } from "../../../infra/command-error.js";
import { createSecretRedactor, redactCommandError } from "../../../infra/secrets/redaction.js";
import type { SecretsService } from "../../../infra/secrets/service.js";
import type { BrowserCommandRequest } from "../../shared/protocol.js";
import { logEvent } from "../observability/logger.js";
import type { BrowserManager } from "./browser-manager.js";
import { type CommandContext, createCommandContext } from "./command-context.js";
import { closePageBounded, createCommandLifecycle, DEFAULT_CLOSE_TIMEOUT_MS } from "./command-lifecycle.js";
import {
	createExecutionCancellation,
	type ExecutionCancellation,
	ExecutionInterrupted,
	interruptionError,
} from "./execution-cancellation.js";
import { resolveBrowserExecutionPolicy } from "./execution-policy.js";
import { loadCommandModule } from "./module-loader.js";

const COMMAND_TIMEOUT_MS = process.env.WEBSCULPT_TEST_COMMAND_TIMEOUT_MS
	? Number(process.env.WEBSCULPT_TEST_COMMAND_TIMEOUT_MS)
	: 20 * 60 * 1000;

/** Dependencies and optional overrides for command execution. */
export interface ExecuteCommandOptions {
	/** Browser manager that owns the connection and page pool for this run. */
	browserManager: BrowserManager;
	/** Cancellation handle for this run; defaults to a fresh handle. */
	cancellation?: ExecutionCancellation;
	createSecretsService?: () => Promise<SecretsService>;
	/** Overrides the cleanup page-close bound; used by tests. */
	closeTimeoutMs?: number;
}

type BrowserCommandHandler = (
	page: Page,
	params: Record<string, string>,
	cwd?: string,
	ctx?: CommandContext,
) => Promise<unknown>;

/**
 * Normalizes command output to the JSON structure that crosses IPC.
 * Converting before redaction also covers class fields and `toJSON()` results.
 */
function toJsonCompatible(value: unknown): unknown {
	const json = JSON.stringify(value);
	return json === undefined ? undefined : (JSON.parse(json) as unknown);
}

/**
 * Dynamically imports a command module and calls its default export with an
 * attached browser page. This lets the command drive the existing Chrome
 * session connected over CDP, preserving its login state, cookies, and storage.
 * ESM module cache is managed by file modification time: unchanged files reuse
 * the cached module, modified files trigger a reload.
 *
 * One deadline, started at dequeue, bounds browser attachment, page
 * acquisition, module loading, the handler, and cleanup. Results and errors
 * are redacted before they leave this boundary. Authentication pages and the
 * pages of interrupted runs are closed within the cleanup bound instead of
 * returning to the pool.
 */
export async function executeCommand(request: BrowserCommandRequest, options: ExecuteCommandOptions): Promise<unknown> {
	const { cancellation = createExecutionCancellation() } = options;
	const policy = resolveBrowserExecutionPolicy(request.command);
	const redactor = createSecretRedactor();
	const lifecycle = createCommandLifecycle({
		cancellation,
		timeoutMs: COMMAND_TIMEOUT_MS,
		closeTimeoutMs: options.closeTimeoutMs,
	});

	let page: Page | undefined;
	let result: unknown;
	let failure: { error: unknown; interrupted: boolean } | null = null;

	try {
		lifecycle.markStage("preparing");
		// A cancelled or timed-out run must not re-acquire a page through the
		// stale-connection retry.
		const attached = await lifecycle.run(
			() =>
				options.browserManager.withBrowser(
					async (browser) => {
						const acquired = await options.browserManager.acquirePage();
						return { browser, page: acquired };
					},
					{ shouldRetry: () => cancellation.cause() === null && !lifecycle.isInterrupted() },
				),
			(late) => {
				// The run has already settled, so this close uses a fixed bound.
				void closePageBounded(late.page, DEFAULT_CLOSE_TIMEOUT_MS).then((error) => {
					if (error) {
						logCleanupFailure(error, redactor);
					}
				});
			},
		);
		page = attached.page;

		const ctx = createCommandContext({
			domain: request.command.domain,
			secrets: request.command.secrets,
			signal: cancellation.combined,
			redactor,
			page: attached.page,
			createService: options.createSecretsService,
		});

		const module = await lifecycle.run(() => loadCommandModule(request.commandPath));
		const handler = (module as Record<string, unknown>).default;
		if (typeof handler !== "function") {
			throw new Error(`Command module at ${request.commandPath} does not export a default function`);
		}

		lifecycle.markStage("handler");
		const handlerResult = await lifecycle.run(() =>
			(handler as BrowserCommandHandler)(attached.page, request.params, request.cwd, ctx),
		);
		result = redactor.redactValue(toJsonCompatible(handlerResult));
	} catch (error) {
		failure =
			error instanceof ExecutionInterrupted
				? { error: interruptionError(error, request), interrupted: true }
				: { error, interrupted: false };
	}

	lifecycle.markStage("cleanup");
	let cleanupError: Error | null = null;
	try {
		if (page) {
			// An interrupted handler may still be running, so its page must not
			// be shared with a later command.
			if (policy.pageDisposition === "close" || failure?.interrupted) {
				cleanupError = await lifecycle.closePage(page);
			} else {
				await options.browserManager.releasePage(page).catch(() => {});
			}
		}
	} finally {
		lifecycle.finish();
	}

	if (failure) {
		if (cleanupError) {
			logCleanupFailure(cleanupError, redactor);
		}
		throw redactCommandError(failure.error, redactor);
	}

	if (cleanupError) {
		logCleanupFailure(cleanupError, redactor);
		throw redactCommandError(
			createCommandError("COMMAND_EXECUTION_ERROR", `Failed to close the command page: ${cleanupError.message}`),
			redactor,
		);
	}

	return result;
}

function logCleanupFailure(error: Error, redactor: ReturnType<typeof createSecretRedactor>): void {
	logEvent("ERROR", "command_cleanup_failed", { message: redactor.redactText(error.message) });
}
