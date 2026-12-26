import { mkdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getDaemonStateDir, getSocketPath } from "../shared/paths.js";
import { DAEMON_LIMITS } from "./config/limits.js";
import { createBrowserManager } from "./executor/browser-manager.js";
import { degraded, restartPending, setRestartPending, startMemoryMonitoring } from "./executor/memory-monitor.js";
import { createSocketServer, getExecutionCount } from "./executor/socket-server.js";
import { createGracefulShutdown } from "./graceful-shutdown.js";
import { initLogger, logEvent } from "./observability/logger.js";
import { recordPeakPages, recordPeakRss } from "./observability/metrics.js";

export { DAEMON_LIMITS } from "./config/limits.js";

async function main(): Promise<void> {
	const browserManager = createBrowserManager();
	let server: ReturnType<typeof createSocketServer> | undefined;
	const shutdown = createGracefulShutdown({ browserManager, getServer: () => server });

	const stateDir = getDaemonStateDir();
	await mkdir(stateDir, { recursive: true });

	initLogger();
	logEvent("INFO", "daemon_start", { pid: process.pid, socketPath: getSocketPath() });

	const socketPath = getSocketPath();

	// Clean up an existing Unix domain socket file to avoid EADDRINUSE.
	if (process.platform !== "win32") {
		try {
			await unlink(socketPath);
		} catch {
			// Ignore if the socket file does not exist.
		}
	}

	server = createSocketServer(socketPath, {
		browserManager,
		onStop: () => shutdown.shutdown("stop"),
		onActivity: () => {
			if (getExecutionCount() >= DAEMON_LIMITS.restartAfterExecutions) {
				setRestartPending(true);
			}
			recordPeakPages(browserManager.getOpenPageCount());
			recordPeakRss(Math.round(process.memoryUsage().rss / 1024 / 1024));
		},
		isRestartPending: () => restartPending,
		isDegraded: () => degraded,
	});

	startMemoryMonitoring(
		() => shutdown.emergencyShutdown(),
		() => browserManager.drainPagePool(),
		() => browserManager.getOpenPageCount(),
	);

	// Persist daemon state so CLI processes can discover this instance.
	// On Windows the CLI launcher (WScript.Shell COM object) cannot obtain
	// the child PID, so the daemon writes its own state file.
	const state = { pid: process.pid, socketPath };
	await writeFile(join(stateDir, "daemon.json"), JSON.stringify(state, null, 2), "utf-8");

	server.on("error", (err: NodeJS.ErrnoException) => {
		if (err.code === "EADDRINUSE") {
			console.error("Socket already in use, another daemon instance is running. Exiting.");
			process.exit(0);
		}
		console.error("Server error:", err);
		void shutdown.shutdown("error");
	});

	// Graceful shutdown on termination signals.
	process.on("SIGTERM", () => void shutdown.shutdown("signal"));
	process.on("SIGINT", () => void shutdown.shutdown("signal"));

	// Uncaught exceptions are logged and the daemon keeps running instead of
	// crashing the shared process. A single request-level error — including a
	// command bug that leaks an unhandled exception — must not take down every
	// concurrent session. The browser page pool can be rebuilt and the error is
	// observable via daemon.log.
	process.on("uncaughtException", (err) => {
		console.error("Uncaught exception:", err);
		logEvent("ERROR", "daemon_uncaught_exception", {
			message: err.message,
			stack: err.stack,
		});
	});

	// Unhandled rejections are logged and the daemon keeps running instead of
	// crashing. Node's default (throw mode) would crash the process; this
	// handler deliberately overrides it because the previous
	// graceful-shutdown-on-any-rejection let one command's fire-and-forget
	// promise (e.g. a stray page.waitForResponse that was never awaited) kill
	// the whole daemon and sever every concurrent browser session.
	process.on("unhandledRejection", (reason) => {
		console.error("Unhandled rejection:", reason);
		logEvent("ERROR", "daemon_unhandled_rejection", {
			message: (reason as Error)?.message ?? String(reason),
			stack: (reason as Error)?.stack,
		});
	});
}

main().catch((err) => {
	console.error("Daemon failed to start:", err);
	process.exit(1);
});
