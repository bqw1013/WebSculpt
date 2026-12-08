import { spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface CliRunResult {
	exitCode: number | null;
	stderr: string;
	stdout: string;
}

export interface CliRunOptions {
	cwd?: string;
	/** Extra environment overrides, applied after the isolated home settings. */
	env?: NodeJS.ProcessEnv;
}

const helperDir = fileURLToPath(new URL(".", import.meta.url));
export const repoRoot = resolve(helperDir, "..", "..", "..");
export const tsxCliPath = join(repoRoot, "node_modules", "tsx", "dist", "cli.mjs");
export const sourceCliEntry = join(repoRoot, "src", "cli", "index.ts");
export const builtCliEntry = join(repoRoot, "dist", "cli", "index.js");

function createHomeEnv(homeDir: string): NodeJS.ProcessEnv {
	const parsedPath = parse(homeDir);
	const drive = /^[A-Za-z]:/.exec(parsedPath.root)?.[0];

	return {
		HOME: homeDir,
		HOMEDRIVE: drive,
		HOMEPATH: drive ? homeDir.slice(drive.length) : homeDir,
		USERPROFILE: homeDir,
	};
}

/**
 * Creates an isolated home directory so each CLI test can control its own ~/.websculpt state.
 */
export async function createIsolatedHome(): Promise<string> {
	return await mkdtemp(join(tmpdir(), "websculpt-e2e-"));
}

/**
 * Removes a temporary directory tree created for a CLI test.
 *
 * Windows can keep a directory busy for a moment after the process that used it
 * exits, so removal retries the platform's transient EBUSY/EPERM conditions.
 */
export async function removeTempDir(dirPath: string): Promise<void> {
	await rm(dirPath, { force: true, recursive: true, maxRetries: 5, retryDelay: 100 });
}

/**
 * Returns a path inside the CLI's user data directory for a specific fake home.
 */
export function websculptPath(homeDir: string, ...parts: string[]): string {
	return join(homeDir, ".websculpt", ...parts);
}

/**
 * Executes the source-form CLI through tsx and captures its process result.
 */
export async function runSourceCli(
	args: string[],
	homeDir: string,
	options: CliRunOptions = {},
): Promise<CliRunResult> {
	return await spawnCli([tsxCliPath, sourceCliEntry], args, homeDir, options);
}

/**
 * Executes the delivered CLI artifact and captures its process result.
 *
 * The built entry point is what users receive, and running it exercises the
 * packaged builtin assets instead of the source tree. `runCli` verifies the
 * artifact is newer than the TypeScript sources so a stale build cannot pass
 * silently; rebuild with `npm run build` when the check fails. Set
 * `WEBSCULPT_E2E_CLI=source` to run the tsx source entry instead.
 */
export async function runCli(args: string[], homeDir: string, options: CliRunOptions = {}): Promise<CliRunResult> {
	if (process.env.WEBSCULPT_E2E_CLI === "source") {
		return await runSourceCli(args, homeDir, options);
	}
	await assertBuiltCliFresh();
	return await spawnCli([builtCliEntry], args, homeDir, options);
}

async function spawnCli(
	entryArgs: string[],
	args: string[],
	homeDir: string,
	options: CliRunOptions,
): Promise<CliRunResult> {
	const cliEnv: NodeJS.ProcessEnv = {
		...process.env,
		...createHomeEnv(homeDir),
		...options.env,
	};

	return await new Promise<CliRunResult>((resolveResult, reject) => {
		const child = spawn(process.execPath, [...entryArgs, ...args], {
			cwd: options.cwd ?? repoRoot,
			env: cliEnv,
			windowsHide: true,
		});

		let stdout = "";
		let stderr = "";

		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");

		child.stdout.on("data", (chunk: string) => {
			stdout += chunk;
		});

		child.stderr.on("data", (chunk: string) => {
			stderr += chunk;
		});

		child.on("error", reject);
		child.on("close", (exitCode) => {
			resolveResult({
				exitCode,
				stderr,
				stdout,
			});
		});
	});
}

let freshnessCheck: Promise<void> | null = null;

function assertBuiltCliFresh(): Promise<void> {
	freshnessCheck ??= (async () => {
		const built = await stat(builtCliEntry).catch(() => null);
		if (built === null) {
			throw new Error(`Built CLI not found at ${builtCliEntry}. Run "npm run build" before the e2e suite.`);
		}
		const newestSource = Math.max(
			await newestMtime(join(repoRoot, "src")),
			(await stat(join(repoRoot, "package.json"))).mtimeMs,
		);
		if (newestSource > built.mtimeMs) {
			throw new Error(`Built CLI at ${builtCliEntry} is older than the sources. Run "npm run build".`);
		}
	})();
	return freshnessCheck;
}

async function newestMtime(dirPath: string): Promise<number> {
	const entries = await readdir(dirPath, { withFileTypes: true });
	const times = await Promise.all(
		entries.map(async (entry) => {
			const fullPath = join(dirPath, entry.name);
			return entry.isDirectory() ? await newestMtime(fullPath) : (await stat(fullPath)).mtimeMs;
		}),
	);
	return times.reduce((newest, time) => Math.max(newest, time), 0);
}

/**
 * Parses a CLI stdout payload that is expected to be a single JSON document.
 */
export function parseJsonOutput<T>(stdout: string): T {
	return JSON.parse(stdout.trim()) as T;
}

/**
 * Reads and parses a JSON file from disk.
 */
export async function readJsonFile<T>(filePath: string): Promise<T> {
	const raw = await readFile(filePath, "utf8");
	return JSON.parse(raw) as T;
}
