import { unlinkSync } from "node:fs";
import { unlink } from "node:fs/promises";
import type { Server } from "node:net";
import { join } from "node:path";
import { getDaemonStateDir } from "../shared/paths.js";
import type { BrowserManager } from "./executor/browser-manager.js";
import { stopMemoryMonitoring } from "./executor/memory-monitor.js";
import { closeLogger, logEvent } from "./observability/logger.js";
import { flushMetrics } from "./observability/metrics.js";

/** Dependencies required to create a graceful shutdown controller. */
export interface GracefulShutdownOptions {
	/** Browser manager whose connection and page pool are closed on shutdown. */
	browserManager: BrowserManager;
	/** Returns the server socket to close, if it has been created. */
	getServer: () => Pick<Server, "close"> | undefined;
}

/** Coordinates graceful and memory-emergency daemon shutdown. */
export interface GracefulShutdownController {
	/** Runs the graceful shutdown sequence, ignoring reentrant calls. */
	shutdown(reason?: string): Promise<void>;
	/** Exits for a memory emergency while sharing the graceful shutdown guard. */
	emergencyShutdown(): void;
}

/**
 * Creates a shutdown controller bound to one daemon instance.
 *
 * @param options Browser manager and server getter used by the shutdown sequence.
 */
export function createGracefulShutdown({
	browserManager,
	getServer,
}: GracefulShutdownOptions): GracefulShutdownController {
	let isShuttingDown = false;

	async function shutdown(reason: string = "stop"): Promise<void> {
		if (isShuttingDown) {
			return;
		}
		isShuttingDown = true;

		try {
			stopMemoryMonitoring();

			logEvent("INFO", "daemon_shutdown", { reason });

			// Flush metrics before cleanup so the session summary is persisted.
			await flushMetrics(reason);

			// Delete state file first so stale PID is never left on disk,
			// regardless of which subsequent step hangs or fails.
			try {
				await unlink(join(getDaemonStateDir(), "daemon.json"));
			} catch {
				// Ignore if the state file does not exist or is not writable.
			}

			try {
				await browserManager.closeBrowser();
			} catch {
				// Ignore browser close errors during shutdown.
			}
			try {
				getServer()?.close(() => {
					process.exit(0);
				});
			} catch {
				// Ignore server close errors.
			}
			closeLogger();
			// Force exit if server close hangs.
			setTimeout(() => process.exit(0), 5000);
		} finally {
			isShuttingDown = false;
		}
	}

	function emergencyShutdown(): void {
		if (isShuttingDown) {
			return;
		}
		isShuttingDown = true;

		try {
			unlinkSync(join(getDaemonStateDir(), "daemon.json"));
		} catch {
			// Ignore errors during emergency cleanup.
		}
		logEvent("ERROR", "daemon_shutdown", { reason: "memory_emergency" });
		process.exit(1);
	}

	return { shutdown, emergencyShutdown };
}
