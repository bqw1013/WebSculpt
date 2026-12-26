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

	// Log uncaught exceptions and unhandled rejections without terminating the
	// daemon; one request's stray failure must not sever every concurrent session.
	process.on("uncaughtException", (err) => {
		console.error("Uncaught exception:", err);
		logEvent("ERROR", "daemon_uncaught_exception", {
			message: err.message,
			stack: err.stack,
		});
	});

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
