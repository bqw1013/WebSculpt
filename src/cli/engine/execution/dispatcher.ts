import { pathToFileURL } from "node:url";
import { ensureDaemonClient } from "../../../daemon/client/index.js";
import { type BrowserCommandRequest, isManualLoginWait } from "../../../daemon/shared/protocol.js";
import type { CommandManifest } from "../../../types/index.js";
import { normalizeRuntime } from "../../runtime/index.js";

function buildParams(manifest: CommandManifest, args: Record<string, string>): Record<string, string> {
	const params: Record<string, string> = {};
	for (const param of manifest.parameters || []) {
		const key = param.name;
		if (args[key] !== undefined) {
			params[key] = args[key];
		} else if (param.default !== undefined) {
			params[key] = String(param.default);
		} else if (param.type === "boolean") {
			params[key] = "false";
		}
	}
	return params;
}

function buildBrowserRequest(
	manifest: CommandManifest,
	commandPath: string,
	params: Record<string, string>,
): BrowserCommandRequest {
	const command: BrowserCommandRequest["command"] = {
		domain: manifest.domain,
		action: manifest.action,
	};
	if (manifest.secrets !== undefined) {
		command.secrets = manifest.secrets;
	}
	return { commandPath, params, cwd: process.cwd(), command };
}

/**
 * Executes a Node.js command module via dynamic ESM import.
 * The import URL includes a cache-busting query so ESM does not reuse a stale module during development.
 */
async function runNodeCommand(commandPath: string, params: Record<string, string>): Promise<unknown> {
	const module = await import(`${pathToFileURL(commandPath).href}?t=${Date.now()}`);
	const handler = module.default || module.command || module;

	if (typeof handler !== "function") {
		throw new Error(`Command module at ${commandPath} does not export a function`);
	}

	return await handler(params);
}

/**
 * Infrastructure error codes that should be surfaced to the user as-is.
 */
const INFRASTRUCTURE_CODES = new Set(["DAEMON_START_FAILED", "DAEMON_UNREACHABLE", "BROWSER_ATTACH_REQUIRED"]);

/**
 * Executes a browser runtime command via the websculpt-daemon.
 */
async function runPlaywrightDaemonCommand(request: BrowserCommandRequest, signal?: AbortSignal): Promise<unknown> {
	try {
		const client = await ensureDaemonClient();
		return signal ? await client.run(request, { signal }) : await client.run(request);
	} catch (err) {
		const execErr = err as Error & { code?: string };
		const code = execErr.code;

		// Infrastructure errors are surfaced as-is.
		if (code && INFRASTRUCTURE_CODES.has(code)) {
			throw err;
		}

		// Socket fallback timeout: the daemon never answered, so there is no
		// structured COMMAND_TIMEOUT payload to preserve.
		if (code === "SOCKET_TIMEOUT") {
			const error = new Error("Command execution timed out waiting for the daemon response.");
			(error as Error & { code: string }).code = "TIMEOUT";
			throw error;
		}

		// If the error carries a structured code, preserve it directly.
		if (code && typeof code === "string") {
			throw err;
		}

		// Fallback: generic command execution error.
		const fallbackError = new Error(execErr.message ?? "");
		(fallbackError as Error & { code: string }).code = "COMMAND_EXECUTION_ERROR";
		throw fallbackError;
	}
}

/**
 * Installs the two-stage SIGINT handler used while a `login --wait` runs.
 *
 * The first Ctrl+C aborts `signal`, which asks the daemon for a cooperative
 * cancel while the CLI keeps waiting for the structured result. The second
 * exits immediately with code 130, which closes the socket and triggers the
 * daemon's disconnect cancellation. The caller must call `dispose` when the
 * command settles so listeners never accumulate.
 */
export function installWaitCancellation(): { signal: AbortSignal; dispose: () => void } {
	const controller = new AbortController();
	let interrupted = false;
	const onSigint = (): void => {
		if (!interrupted) {
			interrupted = true;
			controller.abort();
			return;
		}
		process.exit(130);
	};
	process.on("SIGINT", onSigint);
	return {
		signal: controller.signal,
		dispose: () => {
			process.off("SIGINT", onSigint);
		},
	};
}

/**
 * Dispatches command execution based on the manifest runtime.
 * New runtimes can be supported by adding cases here without touching the rest of the system.
 */
export async function runCommand(
	manifest: CommandManifest,
	commandPath: string,
	args: Record<string, string>,
): Promise<unknown> {
	const runtime = normalizeRuntime(manifest.runtime);
	const params = buildParams(manifest, args);

	switch (runtime) {
		case "node":
			return await runNodeCommand(commandPath, params);
		case "browser": {
			const request = buildBrowserRequest(manifest, commandPath, params);
			if (!isManualLoginWait(manifest.action, params)) {
				return await runPlaywrightDaemonCommand(request);
			}
			const wait = installWaitCancellation();
			try {
				return await runPlaywrightDaemonCommand(request, wait.signal);
			} finally {
				wait.dispose();
			}
		}
		default:
			throw new Error(`Unsupported runtime "${runtime}" for command ${manifest.id}`);
	}
}
