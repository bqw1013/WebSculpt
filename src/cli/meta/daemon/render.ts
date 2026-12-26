import { formatUptime, printKeyValue } from "../../output/formatters.js";
import type { CommandSuccessBase } from "../../output/types.js";

/** Successful result of `daemon stop`. */
export interface DaemonStopResult extends CommandSuccessBase {
	message: string;
}

/** Runtime health status returned by the daemon health endpoint. */
export interface DaemonHealthStatus {
	pid: number;
	uptime: number;
	healthy: boolean;
	degraded: boolean;
	browser: {
		connected: boolean;
		lazy: boolean;
		pages: number;
	};
	sessions: {
		active: number;
		max: number;
		total: number;
	};
	resources: {
		rssMB: number;
		heapUsedMB: number;
		heapTotalMB: number;
	};
	limits: {
		commandTimeoutSec: number;
		maxConcurrentSessions: number;
		maxTotalPages: number;
		memoryWarningMB: number;
		memoryLimitMB: number;
		restartAfterExecutions: number;
	};
}

/** Successful result of `daemon status`. */
export interface DaemonStatusResult extends CommandSuccessBase {
	status: DaemonHealthStatus;
}

/** Successful result of `daemon logs`. */
export interface DaemonLogsResult extends CommandSuccessBase {
	lines: string[];
}

/** Successful result of `daemon start`. */
export interface DaemonStartResult extends CommandSuccessBase {
	message: string;
}

/** Successful result of `daemon restart`. */
export interface DaemonRestartResult extends CommandSuccessBase {
	message: string;
}

/** Prints daemon health, resource usage, and configured limits. */
export function renderDaemonStatus(result: DaemonStatusResult): void {
	const s = result.status;
	console.log("Daemon Status");
	console.log("=============");
	printKeyValue("PID:", String(s.pid));
	printKeyValue("Uptime:", formatUptime(s.uptime));
	printKeyValue("Healthy:", s.healthy ? "yes" : "no");
	printKeyValue("Degraded:", s.degraded ? "yes" : "no");
	console.log("");
	console.log("Browser");
	printKeyValue("  Connected:", s.browser.connected ? "yes" : "no");
	printKeyValue("  Pages:", String(s.browser.pages));
	console.log("");
	console.log("Sessions");
	printKeyValue("  Active:", `${s.sessions.active} / ${s.sessions.max}`);
	printKeyValue("  Total:", String(s.sessions.total));
	console.log("");
	console.log("Resources");
	printKeyValue("  RSS:", `${s.resources.rssMB} MB`);
	printKeyValue("  Heap:", `${s.resources.heapUsedMB} / ${s.resources.heapTotalMB} MB`);
	console.log("");
	console.log("Limits");
	printKeyValue("  Command timeout:", `${Math.floor(s.limits.commandTimeoutSec / 60)} min`);
	printKeyValue("  Max sessions:", String(s.limits.maxConcurrentSessions));
	printKeyValue("  Max pages:", String(s.limits.maxTotalPages));
	printKeyValue("  Restart after:", `${s.limits.restartAfterExecutions} executions`);
	if (s.degraded) {
		console.log("");
		console.log("WARNING: Daemon is degraded");
	}
}

/** Prints daemon log lines. */
export function renderDaemonLogs(result: DaemonLogsResult): void {
	for (const line of result.lines) {
		console.log(line);
	}
}

/** Prints the `daemon start` success message. */
export function renderDaemonStart(result: DaemonStartResult): void {
	console.log(result.message);
}

/** Prints the `daemon stop` success message. */
export function renderDaemonStop(result: DaemonStopResult): void {
	console.log(result.message);
}

/** Prints the `daemon restart` success message. */
export function renderDaemonRestart(result: DaemonRestartResult): void {
	console.log(result.message);
}
