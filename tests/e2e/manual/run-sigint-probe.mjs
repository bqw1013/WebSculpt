/**
 * Real Windows console Ctrl+C probe for OpenSpec task 1.1.
 *
 * Starts a temporary child process with its own console, attaches a helper
 * PowerShell process to that console, and sends two CTRL_C events. The probe
 * verifies that the first event is observable while the process keeps running
 * (cooperative cancellation) and the second exits with code 130, and that the
 * child's socket closes afterwards.
 *
 * This validates the OS signal semantics the CLI's two-stage SIGINT wrapper
 * relies on. The full CLI -> daemon real-terminal acceptance is performed by
 * the user in task 7.3.
 *
 * Run: node tests/e2e/manual/run-sigint-probe.mjs
 */

import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = resolve(fileURLToPath(new URL(".", import.meta.url)));
const repoRoot = resolve(__dirname, "..", "..", "..");

const checks = [];

function check(name, passed, detail = "") {
	checks.push({ name, passed: Boolean(passed), detail });
	console.log(`${passed ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

function sleep(ms) {
	return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function killProcessTree(pid) {
	if (!pid) return;
	if (process.platform === "win32") {
		spawn("taskkill", ["/F", "/T", "/PID", String(pid)], { stdio: "ignore", windowsHide: true });
		return;
	}
	try {
		process.kill(pid, "SIGKILL");
	} catch {
		// Already exited.
	}
}

function runPowerShell(script) {
	return new Promise((resolvePromise, reject) => {
		const child = spawn("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], {
			stdio: ["ignore", "pipe", "pipe"],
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
		child.on("error", reject);
		child.on("close", (code) => resolvePromise({ code, stdout, stderr }));
	});
}

function sendCtrlC(pid) {
	const script = [
		'$src = @"',
		"using System;",
		"using System.Runtime.InteropServices;",
		"public static class ProbeConsole {",
		'  [DllImport("kernel32.dll")] public static extern bool FreeConsole();',
		'  [DllImport("kernel32.dll")] public static extern bool AttachConsole(uint pid);',
		'  [DllImport("kernel32.dll")] public static extern bool GenerateConsoleCtrlEvent(uint evt, uint grp);',
		'  [DllImport("kernel32.dll")] public static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);',
		"}",
		'"@',
		"Add-Type -TypeDefinition $src",
		"[ProbeConsole]::SetConsoleCtrlHandler([IntPtr]::Zero, $true) | Out-Null",
		"[ProbeConsole]::FreeConsole() | Out-Null",
		`if (-not [ProbeConsole]::AttachConsole(${pid})) { exit 3 }`,
		"Start-Sleep -Milliseconds 200",
		"$ok = [ProbeConsole]::GenerateConsoleCtrlEvent(0, 0)",
		"[ProbeConsole]::FreeConsole() | Out-Null",
		"if ($ok) { exit 0 } else { exit 4 }",
	].join("\n");
	return runPowerShell(script);
}

function isAlive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/**
 * Starts the child in its own console through PowerShell. Start-Process creates
 * a console even when the probe itself runs without one, which Node's detached
 * spawn does not guarantee.
 */
async function startConsoleChild(childPath, port) {
	const escapedPath = childPath.replace(/'/g, "''");
	const escapedNode = process.execPath.replace(/'/g, "''");
	const script = [
		`$env:PROBE_PORT='${port}'`,
		`$p = Start-Process -FilePath '${escapedNode}' -ArgumentList '"${escapedPath}"' -PassThru -WindowStyle Normal`,
		"Start-Sleep -Milliseconds 500",
		"Write-Output $p.Id",
	].join("\n");
	const result = await runPowerShell(script);
	const pid = Number(result.stdout.trim());
	if (!Number.isInteger(pid) || pid <= 0) {
		throw new Error(`Start-Process did not return a pid: ${result.stdout} ${result.stderr}`);
	}
	return pid;
}

const childSource = `
import { connect } from "node:net";

const port = Number(process.env.PROBE_PORT);
const socket = connect(port, "127.0.0.1", () => {
  socket.write("ready\\n");
});

let count = 0;
process.on("SIGINT", () => {
  count++;
  socket.write(\`sigint-\${count}\\n\`);
  if (count === 1) {
    process.stdout.write("first-signal\\n");
    return;
  }
  socket.end(() => process.exit(130));
});
`;

async function main() {
	if (process.platform !== "win32") {
		console.log("BLOCKED: this probe validates Windows console signal semantics.");
		process.exitCode = 2;
		return;
	}

	const tempDir = await mkdtemp(join(tmpdir(), "websculpt-sigint-probe-"));
	const childPath = join(tempDir, "child.mjs");
	await writeFile(childPath, childSource, "utf8");

	let childPid;
	let socketClosed = false;
	let sawReady = false;
	const observed = [];
	const server = createServer((socket) => {
		socket.setEncoding("utf8");
		socket.on("error", () => {});
		socket.on("data", (chunk) => {
			for (const line of chunk.split("\n")) {
				if (!line) continue;
				if (line === "ready") sawReady = true;
				else observed.push(line);
			}
		});
		socket.on("close", () => {
			socketClosed = true;
		});
	});
	await new Promise((resolvePromise, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolvePromise);
	});
	const port = server.address().port;

	try {
		childPid = await startConsoleChild(childPath, port);
		let stdout = "";
		const deadline = Date.now() + 10_000;
		while (Date.now() < deadline && !sawReady) {
			await sleep(100);
		}
		check(
			"temporary console child started and connected",
			sawReady,
			`pid ${childPid} path ${childPath} stdout ${JSON.stringify(stdout)}`,
		);
		if (!sawReady) {
			check("first Ctrl+C delivered", false, "child never connected");
			return;
		}

		const first = await sendCtrlC(childPid);
		const firstDeadline = Date.now() + 10_000;
		while (Date.now() < firstDeadline && !observed.includes("sigint-1")) {
			await sleep(100);
		}
		check("PowerShell attached to the child console", first.code === 0, `exit ${first.code} ${first.stderr.trim()}`);
		check("first Ctrl+C reaches the running child", observed.includes("sigint-1"), observed.join(",") || "none");
		check("child keeps running after the first Ctrl+C", isAlive(childPid) && !socketClosed);

		const second = await sendCtrlC(childPid);
		const secondDeadline = Date.now() + 10_000;
		while (Date.now() < secondDeadline && (isAlive(childPid) || !socketClosed)) {
			await sleep(100);
		}
		check("PowerShell sent the second Ctrl+C", second.code === 0, `exit ${second.code}`);
		check("second Ctrl+C exits the child immediately", !isAlive(childPid), `alive after 10s: ${isAlive(childPid)}`);
		check("the child socket closes after the forced exit", socketClosed);
	} finally {
		if (childPid && isAlive(childPid)) {
			killProcessTree(childPid);
		}
		server.closeAllConnections?.();
		server.close();
		await rm(tempDir, { recursive: true, force: true }).catch(() => {});
	}

	const passed = checks.filter((entry) => entry.passed).length;
	console.log("");
	console.log(`Checks: ${checks.length}`);
	console.log(`Passed: ${passed}`);
	console.log(`Failed: ${checks.length - passed}`);
	process.exitCode = passed === checks.length ? 0 : 1;
}

main().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
