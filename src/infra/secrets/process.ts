import { type ChildProcessByStdio, spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import type { Readable } from "node:stream";

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
const CLI_NAME = "keepassxc-cli";

/** Why a KeePassXC child process run failed to produce a normal completion. */
export type ProcessFailureReason =
	| "aborted"
	| "executable_missing"
	| "file_missing"
	| "output_limit"
	| "spawn_error"
	| "timeout";

/** Error raised when a KeePassXC child process cannot run to completion. */
export class KeePassxcProcessError extends Error {
	readonly reason: ProcessFailureReason;
	/** Configured executable path reported for `executable_missing`; absent for a PATH lookup. */
	readonly executable?: string;

	constructor(reason: ProcessFailureReason, message: string, executable?: string) {
		super(message);
		this.name = "KeePassxcProcessError";
		this.reason = reason;
		this.executable = executable;
	}
}

/** Type guard for {@link KeePassxcProcessError}. */
export function isKeePassxcProcessError(error: unknown): error is KeePassxcProcessError {
	return error instanceof KeePassxcProcessError;
}

/** Options for a single KeePassXC CLI invocation. */
export interface RunKeepassxcOptions {
	/** Absolute CLI path, or `undefined` to resolve `keepassxc-cli` from PATH. */
	executable?: string;
	/** Argument array passed without a shell. */
	args: string[];
	timeoutMs?: number;
	maxOutputBytes?: number;
	signal?: AbortSignal;
	/** Child environment override, used by tests to isolate PATH lookup. */
	env?: NodeJS.ProcessEnv;
}

/** Completed child process output. A non-zero exit is returned, not thrown. */
export interface KeepassxcProcessResult {
	stdout: string;
	stderr: string;
	exitCode: number;
}

/**
 * Verifies that a configured path is a readable regular file before spawning.
 * Throws a `file_missing` error instead of relying on CLI error text.
 */
export function assertReadableFile(path: string, label: string): void {
	try {
		if (!statSync(path).isFile()) {
			throw new Error("not a regular file");
		}
		accessSync(path, constants.R_OK);
	} catch {
		throw new KeePassxcProcessError("file_missing", `Unable to read ${label} at ${path}.`);
	}
}

function missingExecutableError(executable: string | undefined): KeePassxcProcessError {
	if (executable === undefined) {
		return new KeePassxcProcessError("executable_missing", `KeePassXC CLI "${CLI_NAME}" was not found on PATH.`);
	}
	return new KeePassxcProcessError("executable_missing", `KeePassXC CLI not found at ${executable}.`, executable);
}

/**
 * Runs `keepassxc-cli` as a short-lived child process.
 *
 * The process never uses a shell, receives no stdin, is killed on timeout,
 * output-size overflow, or abort, and never writes secrets into its arguments.
 */
export async function runKeepassxc(options: RunKeepassxcOptions): Promise<KeepassxcProcessResult> {
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
	const executable = options.executable ?? CLI_NAME;

	if (options.signal?.aborted) {
		throw new KeePassxcProcessError("aborted", "KeePassXC execution was cancelled.");
	}

	if (options.executable) {
		try {
			assertReadableFile(options.executable, "the KeePassXC CLI");
		} catch {
			// An unusable configured executable is a missing CLI, not a vault-file problem.
			throw missingExecutableError(options.executable);
		}
	}

	return await new Promise<KeepassxcProcessResult>((resolve, reject) => {
		let child: ChildProcessByStdio<null, Readable, Readable>;
		try {
			child = spawn(executable, options.args, {
				shell: false,
				stdio: ["ignore", "pipe", "pipe"],
				windowsHide: true,
				...(options.env === undefined ? {} : { env: options.env }),
			});
		} catch {
			reject(new KeePassxcProcessError("spawn_error", `Unable to start KeePassXC CLI "${executable}".`));
			return;
		}

		let stdout = "";
		let stderr = "";
		let outputBytes = 0;
		let settled = false;

		const finish = (callback: () => void): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			options.signal?.removeEventListener("abort", onAbort);
			callback();
		};

		const terminate = (reason: ProcessFailureReason, message: string): void => {
			finish(() => {
				child.kill();
				reject(new KeePassxcProcessError(reason, message));
			});
		};

		const timer = setTimeout(() => {
			terminate("timeout", "KeePassXC did not finish within the allowed time.");
		}, timeoutMs);

		const onAbort = (): void => {
			terminate("aborted", "KeePassXC execution was cancelled.");
		};
		options.signal?.addEventListener("abort", onAbort, { once: true });

		const append = (chunk: string): boolean => {
			outputBytes += Buffer.byteLength(chunk);
			if (outputBytes > maxOutputBytes) {
				terminate("output_limit", "KeePassXC produced more output than allowed.");
				return false;
			}
			return true;
		};

		child.stdout.setEncoding("utf-8");
		child.stderr.setEncoding("utf-8");
		child.stdout.on("data", (chunk: string) => {
			if (append(chunk)) stdout += chunk;
		});
		child.stderr.on("data", (chunk: string) => {
			if (append(chunk)) stderr += chunk;
		});

		child.on("error", (error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") {
				finish(() => reject(missingExecutableError(options.executable)));
				return;
			}
			finish(() =>
				reject(new KeePassxcProcessError("spawn_error", `Unable to start KeePassXC CLI "${executable}".`)),
			);
		});

		child.on("close", (exitCode: number | null) => {
			finish(() => resolve({ stdout, stderr, exitCode: exitCode ?? 1 }));
		});
	});
}
