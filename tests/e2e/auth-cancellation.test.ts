import { spawn } from "node:child_process";
import { access, mkdir, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	createIsolatedHome,
	parseJsonOutput,
	removeTempDir,
	repoRoot,
	runCli,
	sourceCliEntry,
	tsxCliPath,
	websculptPath,
} from "./helpers/cli";

/**
 * Real two-stage Ctrl+C acceptance is only automatable on POSIX, where
 * `child.kill("SIGINT")` is delivered as a signal. Windows console Ctrl+C
 * requires an interactive terminal and is verified with
 * `tests/e2e/manual/run-sigint-probe.mjs`; unit tests cover the listener
 * semantics separately.
 */
describe.skipIf(process.platform === "win32")("auth cancellation", () => {
	const tempDirs: string[] = [];

	afterEach(async () => {
		for (const dir of tempDirs.splice(0)) {
			await removeTempDir(dir);
		}
	});

	function daemonSocketPath(): string {
		return `/tmp/websculpt-daemon-${process.getuid?.() ?? 0}.sock`;
	}

	function pipeInUse(): Promise<boolean> {
		return new Promise((resolve) => {
			const socket = createConnection(daemonSocketPath());
			socket.on("connect", () => {
				socket.destroy();
				resolve(true);
			});
			socket.on("error", () => resolve(false));
		});
	}

	async function cdpAvailable(): Promise<boolean> {
		try {
			const response = await fetch("http://127.0.0.1:9222/json/version", { signal: AbortSignal.timeout(2000) });
			return response.ok;
		} catch {
			return false;
		}
	}

	async function writeWaitingLogin(homeDir: string): Promise<void> {
		await writeFile(websculptPath(homeDir, "package.json"), JSON.stringify({ type: "module" }), "utf8");
		const actionDir = websculptPath(homeDir, "commands", "canceltest", "login");
		await mkdir(actionDir, { recursive: true });
		const manifest = {
			id: "canceltest-login",
			domain: "canceltest",
			action: "login",
			description: "Wait forever for manual verification",
			runtime: "browser",
			requiresBrowser: true,
			parameters: [{ name: "wait", type: "boolean" }],
		};
		await writeFile(join(actionDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
		await writeFile(
			join(actionDir, "command.js"),
			[
				"export default async (page, params, cwd, ctx) => {",
				'  const { writeFile } = await import("node:fs/promises");',
				'  await writeFile(process.env.WEBSCULPT_TEST_WAIT_MARKER, "waiting");',
				"  const result = await ctx.waitUntil(async () => null, { timeoutMs: 60000, intervalMs: 500 });",
				"  if (!result.ok) {",
				'    const error = new Error("manual login pending");',
				'    error.code = "MANUAL_LOGIN_REQUIRED";',
				"    error.reason = result.reason;",
				"    throw error;",
				"  }",
				"  return { loggedIn: true };",
				"};",
				"",
			].join("\n"),
			"utf8",
		);
	}

	async function runWaitingCliAndInterrupt(
		homeDir: string,
	): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
		const markerPath = join(homeDir, "waiting.marker");
		const env = {
			...process.env,
			HOME: homeDir,
			USERPROFILE: homeDir,
			WEBSCULPT_TEST_WAIT_MARKER: markerPath,
		};
		const child = spawn(process.execPath, [tsxCliPath, sourceCliEntry, "canceltest", "login", "--wait"], {
			cwd: repoRoot,
			env,
			windowsHide: true,
		});
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		const exited = new Promise<number | null>((resolve) => {
			child.on("close", (code) => resolve(code));
		});
		// Wait until the handler has entered waitUntil before interrupting.
		await waitForFile(markerPath);
		child.kill("SIGINT");
		return { exitCode: await exited, stdout, stderr };
	}

	async function waitForFile(filePath: string, timeoutMs = 30_000): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			try {
				await access(filePath);
				return;
			} catch {
				await new Promise((resolve) => setTimeout(resolve, 25));
			}
		}
		throw new Error(`Timed out waiting for ${filePath}`);
	}

	it("returns aborted output and exit 130 for a waiting login", { timeout: 120_000 }, async (ctx) => {
		if (await pipeInUse()) {
			ctx.skip("shared daemon pipe is already in use");
			return;
		}
		if (!(await cdpAvailable())) {
			ctx.skip("no CDP browser on 127.0.0.1:9222");
			return;
		}
		const homeDir = await createIsolatedHome();
		tempDirs.push(homeDir);
		await writeWaitingLogin(homeDir);

		try {
			const result = await runWaitingCliAndInterrupt(homeDir);
			expect(result.exitCode).toBe(130);
			const payload = parseJsonOutput<{ success: boolean; error?: { code: string; reason?: string } }>(
				result.stdout,
			);
			expect(payload.success).toBe(false);
			expect(payload.error).toMatchObject({ code: "MANUAL_LOGIN_REQUIRED", reason: "aborted" });
		} finally {
			await runCli(["daemon", "stop"], homeDir).catch(() => {});
		}
	});
});
