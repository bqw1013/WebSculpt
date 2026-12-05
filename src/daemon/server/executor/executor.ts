import type { Page } from "playwright-core";
import { createCommandError } from "../../../infra/command-error.js";
import { createSecretRedactor, redactCommandError } from "../../../infra/secrets/redaction.js";
import type { SecretsService } from "../../../infra/secrets/service.js";
import type { BrowserCommandRequest } from "../../shared/protocol.js";
import { acquirePage, releasePage, withBrowser } from "./browser-manager.js";
import { type CommandContext, createCommandContext } from "./command-context.js";
import { resolveBrowserExecutionPolicy } from "./execution-policy.js";
import { loadCommandModule } from "./module-loader.js";

const COMMAND_TIMEOUT_MS = process.env.WEBSCULPT_TEST_COMMAND_TIMEOUT_MS
	? Number(process.env.WEBSCULPT_TEST_COMMAND_TIMEOUT_MS)
	: 20 * 60 * 1000; // 20 minutes

/** Test seam for the secrets service factory. */
export interface ExecuteCommandOptions {
	createSecretsService?: () => Promise<SecretsService>;
}

type BrowserCommandHandler = (
	page: Page,
	params: Record<string, string>,
	cwd?: string,
	ctx?: CommandContext,
) => Promise<unknown>;

function createTimeoutError(): Error {
	return createCommandError("COMMAND_TIMEOUT", "Command execution timed out");
}

function createClientDisconnectedError(): Error {
	return createCommandError("CLIENT_DISCONNECTED", "Client disconnected before command completed");
}

/**
 * Normalizes command output to the JSON structure that crosses IPC.
 * Converting before redaction also covers class fields and `toJSON()` results.
 */
function toJsonCompatible(value: unknown): unknown {
	const json = JSON.stringify(value);
	return json === undefined ? undefined : (JSON.parse(json) as unknown);
}

/**
 * Dynamically imports a command module and executes its default export
 * inside a browser page. This preserves the user's login state, cookies, and
 * storage from the existing Chrome session connected over CDP. ESM module
 * cache is managed by file modification time: unchanged files reuse the cached
 * module, modified files trigger a reload.
 *
 * Every execution gets its own redactor and command context. Results and
 * errors are redacted before they leave this boundary. The page is disposed in
 * `finally` according to the resolved execution policy, so login pages never
 * enter the reusable pool even on timeout or client disconnect.
 *
 * A 20-minute safety timeout is enforced: if the handler has not completed
 * within that window, the page is forcibly closed so the session slot is
 * released and the daemon does not leak resources.
 */
export async function executeCommand(
	request: BrowserCommandRequest,
	signal?: AbortSignal,
	options: ExecuteCommandOptions = {},
): Promise<unknown> {
	const policy = resolveBrowserExecutionPolicy(request.command);
	const redactor = createSecretRedactor();
	const ctx = createCommandContext({
		domain: request.command.domain,
		secrets: request.command.secrets,
		signal,
		redactor,
		createService: options.createSecretsService,
	});

	return withBrowser(async () => {
		let page: Page | undefined;
		let timeoutHandle: NodeJS.Timeout | null = null;
		let abortHandler: (() => void) | null = null;
		let timedOut = false;

		try {
			page = await acquirePage();
			if (signal?.aborted) {
				throw createClientDisconnectedError();
			}

			let rejectDeadline: (error: Error) => void = () => {};
			const deadline = new Promise<never>((_resolve, reject) => {
				rejectDeadline = reject;
			});

			abortHandler = () => {
				page?.close().catch(() => {});
				rejectDeadline(createClientDisconnectedError());
			};
			signal?.addEventListener("abort", abortHandler, { once: true });

			timeoutHandle = setTimeout(() => {
				timedOut = true;
				page?.close().catch(() => {});
				rejectDeadline(createTimeoutError());
			}, COMMAND_TIMEOUT_MS);

			const module = await Promise.race([loadCommandModule(request.commandPath), deadline]);
			if (timedOut) {
				throw createTimeoutError();
			}
			const handler = (module as Record<string, unknown>).default;

			if (typeof handler !== "function") {
				throw new Error(`Command module at ${request.commandPath} does not export a default function`);
			}

			const execution = Promise.resolve((handler as BrowserCommandHandler)(page, request.params, request.cwd, ctx));
			// The deadline may settle the race first; swallow the handler's later rejection.
			execution.catch(() => {});

			const result = await Promise.race([execution, deadline]);
			if (signal?.aborted) {
				throw createClientDisconnectedError();
			}
			if (timedOut) {
				throw createTimeoutError();
			}
			return redactor.redactValue(toJsonCompatible(result));
		} catch (err) {
			if (signal?.aborted) {
				throw createClientDisconnectedError();
			}
			if (timedOut) {
				throw createTimeoutError();
			}
			throw redactCommandError(err, redactor);
		} finally {
			if (timeoutHandle) {
				clearTimeout(timeoutHandle);
			}
			if (abortHandler) {
				signal?.removeEventListener("abort", abortHandler);
			}
			if (page) {
				if (policy.pageDisposition === "close") {
					await page.close().catch(() => {});
				} else {
					await releasePage(page).catch(() => {});
				}
			}
		}
	});
}
