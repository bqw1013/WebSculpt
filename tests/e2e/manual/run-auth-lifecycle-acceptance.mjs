/**
 * Real-chain acceptance for manual login and session lifecycle (OpenSpec tasks 7.1 and 7.2).
 *
 * Exercises the compiled CLI -> daemon -> browser handler path against a locally
 * controlled site that supports manual (simulated scan) login, timeout, page
 * close, disconnect, and logout with cookie/localStorage/sessionStorage checks.
 * All cookies and sessions are generated at run time; nothing is a real credential.
 *
 * Hostnames: target.localhost, control.localhost, and idp.localhost all resolve
 * to the loopback interface in Chrome, so exact Cookie domains and platform
 * isolation are real while no user cookies are touched.
 *
 * Prerequisites: Chrome/Edge reachable over CDP on 127.0.0.1:9222 (reused, never
 * closed) and a compiled build (`npm run build`). A pre-existing daemon on the
 * shared WebSculpt pipe is stopped first.
 *
 * Run: node tests/e2e/manual/run-auth-lifecycle-acceptance.mjs
 * Env: WEBSCULPT_ACCEPTANCE_KEEP_TMP=1 keeps the temporary directory.
 *      WEBSCULPT_ACCEPTANCE_VERBOSE=1 prints full CLI output.
 */

import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, get as httpGet, request as httpRequest } from "node:http";
import { connect } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..", "..", "..");
const cliEntry = join(repoRoot, "dist", "cli", "index.js");
const daemonEntry = join(repoRoot, "dist", "daemon", "server", "index.js");
const CDP_ENDPOINT = "http://127.0.0.1:9222";

const DOMAIN = "localtest";
const TARGET = "target.localhost";
const CONTROL = "control.localhost";
const IDP = "idp.localhost";
const CLI_TIMEOUT_MS = 180_000;
const KEEP_TMP = process.env.WEBSCULPT_ACCEPTANCE_KEEP_TMP === "1";
const VERBOSE = process.env.WEBSCULPT_ACCEPTANCE_VERBOSE === "1";

const checks = [];
const cliOutputs = [];

class BlockedError extends Error {}

function log(message = "") {
	console.log(message);
}

function section(name) {
	console.log("");
	console.log(`[${name}]`);
	console.log("---------------------------------------------------------------");
}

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
		// Process already exited.
	}
}

/** Runs a child process without a shell and captures its full output. */
function runProcess(command, args, options = {}) {
	return new Promise((resolvePromise, reject) => {
		const child = spawn(command, args, {
			cwd: options.cwd,
			env: options.env,
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});

		let stdout = "";
		let stderr = "";
		let settled = false;

		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			killProcessTree(child.pid);
			reject(new Error(`Process timed out after ${options.timeoutMs ?? CLI_TIMEOUT_MS}ms: ${command}`));
		}, options.timeoutMs ?? CLI_TIMEOUT_MS);

		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		child.on("error", (error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			reject(error);
		});
		child.on("close", (exitCode) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolvePromise({ exitCode, stdout, stderr });
		});
	});
}

/** Starts a CLI process that the harness may interact with while it runs. */
function startCli(args, cwd, env) {
	const child = spawn(process.execPath, [cliEntry, ...args], {
		cwd,
		env,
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
	const done = new Promise((resolvePromise) => {
		child.on("close", (exitCode) => resolvePromise({ exitCode, get stdout() { return stdout; }, get stderr() { return stderr; } }));
	});
	return { child, done };
}

function createHomeEnv(homeDir) {
	const drive = /^[A-Za-z]:/.exec(parse(homeDir).root)?.[0];
	return {
		HOME: homeDir,
		HOMEDRIVE: drive,
		HOMEPATH: drive ? homeDir.slice(drive.length) : homeDir,
		USERPROFILE: homeDir,
	};
}

function websculptPath(homeDir, ...parts) {
	return join(homeDir, ".websculpt", ...parts);
}

function parseJsonOutput(stdout) {
	return JSON.parse(stdout.trim());
}

function httpGetJson(url, timeoutMs = 4000) {
	return new Promise((resolvePromise, reject) => {
		const request = httpGet(url, (response) => {
			let data = "";
			response.setEncoding("utf8");
			response.on("data", (chunk) => {
				data += chunk;
			});
			response.on("end", () => {
				try {
					resolvePromise(JSON.parse(data));
				} catch (error) {
					reject(error);
				}
			});
		});
		request.setTimeout(timeoutMs, () => request.destroy(new Error("CDP request timed out")));
		request.on("error", reject);
	});
}

/** Sends an HTTP request with an explicit Host header, for replay checks against the controlled server. */
function httpRequestWithHost(port, hostHeader, path, cookieHeader) {
	return new Promise((resolvePromise) => {
		const req = httpRequest(
			{ host: "127.0.0.1", port, path, method: "GET", headers: { Host: hostHeader, Cookie: cookieHeader ?? "" } },
			(response) => {
				let data = "";
				response.setEncoding("utf8");
				response.on("data", (chunk) => {
					data += chunk;
				});
				response.on("end", () => resolvePromise({ status: response.statusCode ?? 0, body: data }));
			},
		);
		req.on("error", () => resolvePromise({ status: 0, body: "" }));
		req.end();
	});
}

function resolveBrowserExecutable() {
	const candidates =
		process.platform === "win32"
			? [
					"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
					"C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
					"C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
					"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
				]
			: [
					"/usr/bin/google-chrome",
					"/usr/bin/google-chrome-stable",
					"/usr/bin/chromium",
					"/usr/bin/chromium-browser",
					"/usr/bin/microsoft-edge",
				];
	return candidates.find((candidate) => existsSync(candidate));
}

/** Reuses a CDP browser on 9222, or launches a dedicated headless one when the port is free. */
async function ensureBrowserEndpoint(tempDir) {
	try {
		const version = await httpGetJson(`${CDP_ENDPOINT}/json/version`);
		return { reused: true, info: version.Browser ?? "unknown browser", cleanup: async () => {} };
	} catch {
		// Port is free.
	}
	const executable = resolveBrowserExecutable();
	if (!executable) {
		throw new BlockedError("No CDP browser on 127.0.0.1:9222 and no Chrome/Edge executable found.");
	}
	const userDataDir = join(tempDir, "browser-profile");
	await mkdir(userDataDir, { recursive: true });
	const child = spawn(
		executable,
		[
			"--headless=new",
			"--remote-debugging-port=9222",
			`--user-data-dir=${userDataDir}`,
			"--no-first-run",
			"--no-default-browser-check",
			"--disable-gpu",
			"about:blank",
		],
		{ stdio: "ignore", windowsHide: true },
	);
	const deadline = Date.now() + 15_000;
	while (Date.now() < deadline) {
		try {
			const version = await httpGetJson(`${CDP_ENDPOINT}/json/version`);
			return {
				reused: false,
				info: version.Browser ?? "launched browser",
				cleanup: async () => {
					killProcessTree(child.pid);
					await sleep(300);
					await rm(userDataDir, { recursive: true, force: true }).catch(() => {});
				},
			};
		} catch {
			await sleep(250);
		}
	}
	killProcessTree(child.pid);
	throw new BlockedError("Launched browser did not expose CDP on 127.0.0.1:9222 within 15s.");
}

function daemonSocketPath() {
	if (process.platform === "win32") {
		const identifier = createHash("sha256").update(userInfo().username).digest("hex").slice(0, 16);
		return `\\\\.\\pipe\\websculpt-daemon-${identifier}`;
	}
	return `/tmp/websculpt-daemon-${process.getuid?.() ?? 0}.sock`;
}

function canConnect(socketPath, timeoutMs = 1500) {
	return new Promise((resolvePromise) => {
		const socket = connect(socketPath);
		let settled = false;
		const finish = (value) => {
			if (settled) return;
			settled = true;
			socket.destroy();
			resolvePromise(value);
		};
		socket.setTimeout(timeoutMs, () => finish(false));
		socket.on("connect", () => finish(true));
		socket.on("error", () => finish(false));
	});
}

function sendStopRequest(socketPath, timeoutMs = 5000) {
	return new Promise((resolvePromise) => {
		const socket = connect(socketPath);
		let data = "";
		let settled = false;
		const finish = () => {
			if (settled) return;
			settled = true;
			socket.destroy();
			resolvePromise(data.includes("shuttingDown"));
		};
		socket.setEncoding("utf8");
		socket.setTimeout(timeoutMs, finish);
		socket.on("connect", () => {
			socket.write(`${JSON.stringify({ id: 1, method: "stop", params: {} })}\n`);
		});
		socket.on("data", (chunk) => {
			data += chunk;
			if (data.includes("\n")) finish();
		});
		socket.on("error", finish);
		socket.on("close", finish);
	});
}

async function resetDaemonPipe() {
	const socketPath = daemonSocketPath();
	if (!(await canConnect(socketPath))) {
		return { wasRunning: false };
	}
	log("A daemon is already listening on the shared pipe; requesting stop.");
	let via = null;
	try {
		const result = await runProcess(process.execPath, [cliEntry, "-f", "json", "daemon", "stop"], {
			cwd: repoRoot,
			env: process.env,
			timeoutMs: 30_000,
		});
		if (result.exitCode === 0) via = "cli";
	} catch {
		// Fall through to the raw stop request.
	}
	if (await canConnect(socketPath)) {
		await sendStopRequest(socketPath);
		via = via === null ? "pipe" : `${via}+pipe`;
	}
	const deadline = Date.now() + 10_000;
	while (Date.now() < deadline) {
		if (!(await canConnect(socketPath))) return { wasRunning: true, via };
		await sleep(200);
	}
	throw new BlockedError("Unable to stop the pre-existing daemon on the shared WebSculpt pipe.");
}

async function waitForNoDaemon(timeoutMs = 10_000) {
	const socketPath = daemonSocketPath();
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (!(await canConnect(socketPath))) return true;
		await sleep(200);
	}
	return false;
}

function renderPayload(payload, status = 200) {
	return {
		status,
		body: `<!doctype html><html><head><meta charset="utf-8"><title>${DOMAIN}</title></head><body><pre id="payload">${JSON.stringify(payload)}</pre></body></html>`,
	};
}

function cookieValue(cookieHeader, name) {
	const pairs = (cookieHeader ?? "").split(/;\s*/);
	for (const pair of pairs) {
		const index = pair.indexOf("=");
		if (index < 0) continue;
		if (pair.slice(0, index) === name) return pair.slice(index + 1);
	}
	return null;
}

/**
 * Controlled site. Sessions are server-side so logout can be verified by
 * replaying old cookies, while the browser-side cookies let the commands see
 * the same state a real platform would.
 */
async function createAuthServer() {
	const sessions = new Map();
	const requests = [];
	const counters = { logout: 0 };
	const cookieNames = { [TARGET]: "ws_target", [CONTROL]: "ws_control", [IDP]: "ws_idp" };

	const server = createServer((request, response) => {
		const url = new URL(request.url ?? "/", "http://127.0.0.1");
		const host = (request.headers.host ?? "").split(":")[0];
		const path = url.pathname;
		const record = () => requests.push({ host, path, time: Date.now() });

		if (path === "/status" || path === "/status-error" || path === "/api/status") {
			record();
			if (path === "/status-error") {
				response.writeHead(500, { "Content-Type": "text/html" });
				response.end("<h1>status unavailable</h1>");
				return;
			}
			const name = cookieNames[host];
			const token = name ? cookieValue(request.headers.cookie, name) : null;
			const session = token ? sessions.get(token) : undefined;
			const loggedIn = Boolean(session?.valid);
			const payload = { loggedIn, account: loggedIn ? session.account : null };
			if (path === "/api/status") {
				response.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
				response.end(JSON.stringify(payload));
			} else {
				const rendered = renderPayload(payload);
				response.writeHead(rendered.status, {
					"Content-Type": "text/html; charset=utf-8",
					"Cache-Control": "no-store",
				});
				response.end(rendered.body);
			}
			return;
		}

		if (path === "/login") {
			record();
			response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
			response.end("<!doctype html><html><head><meta charset='utf-8'><title>Scan to sign in</title></head><body><h1>Scan the code with your phone</h1></body></html>");
			return;
		}

		if (path === "/logout") {
			record();
			counters.logout++;
			for (const session of sessions.values()) {
				if (session.platform === "target") session.valid = false;
			}
			response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
			response.end("<h1>Signed out</h1>");
			return;
		}

		if (path === "/storage") {
			record();
			response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
			response.end(
				"<!doctype html><html><head><meta charset='utf-8'></head><body><script>localStorage.setItem('ws_ls','1');sessionStorage.setItem('ws_ss','1');</script>storage seeded</body></html>",
			);
			return;
		}

		if (path === "/debug/session" && request.method === "POST") {
			let body = "";
			request.setEncoding("utf8");
			request.on("data", (chunk) => {
				body += chunk;
			});
			request.on("end", () => {
				const data = JSON.parse(body);
				sessions.set(data.token, { platform: data.platform, account: data.account ?? "fake-user", valid: true });
				response.writeHead(200, { "Content-Type": "application/json" });
				response.end(JSON.stringify({ ok: true }));
			});
			return;
		}

		record();
		response.writeHead(404, { "Content-Type": "text/plain" });
		response.end("not found");
	});

	await new Promise((resolvePromise, reject) => {
		server.once("error", reject);
		server.listen(0, "0.0.0.0", resolvePromise);
	});
	const address = server.address();
	if (typeof address !== "object" || address === null) {
		throw new Error("Failed to determine the controlled server port");
	}
	const port = address.port;
	const base = `http://${TARGET}:${port}`;

	return {
		port,
		base,
		sessions,
		requests,
		counters,
		createSession(platform, account) {
			const token = randomBytes(12).toString("hex");
			sessions.set(token, { platform, account, valid: true });
			return token;
		},
		close: () =>
			new Promise((resolvePromise) => {
				server.closeAllConnections();
				server.close(() => resolvePromise());
			}),
	};
}

function buildLoginCommand() {
	return [
		"export default async (page, params, cwd, ctx) => {",
		"  const base = params.base;",
		'  const loginUrl = base + "/login";',
		'  if (params.mode === "status-error") {',
		'    const failed = await page.goto(base + "/status-error", { waitUntil: "domcontentloaded" });',
		'    throw new Error("auth status check failed with HTTP " + (failed ? failed.status() : "none"));',
		"  }",
		"  const readStatusPage = async () => {",
		'    const response = await page.goto(base + "/status", { waitUntil: "domcontentloaded" });',
		'    if (!response || response.status() !== 200) throw new Error("auth status check failed with HTTP " + (response ? response.status() : "none"));',
		'    const text = await page.textContent("#payload");',
		'    if (typeof text !== "string") throw new Error("auth status payload missing");',
		"    return JSON.parse(text);",
		"  };",
		"  const status = await readStatusPage();",
		'  if (status.loggedIn) return { loggedIn: true, account: status.account, via: "existing-session" };',
		"  await page.goto(loginUrl, { waitUntil: \"domcontentloaded\" });",
		'  if (params.wait !== "true") {',
		'    const error = new Error("manual verification required");',
		'    error.code = "MANUAL_LOGIN_REQUIRED";',
		"    error.loginUrl = loginUrl;",
		"    throw error;",
		"  }",
		'  const timeoutMs = Number(params.timeout || "120000");',
		"  const result = await ctx.waitUntil(async () => {",
		"    const current = await page.evaluate(async (url) => {",
		'      const response = await fetch(url, { cache: "no-store" });',
		'      if (!response.ok) throw new Error("auth status check failed with HTTP " + response.status);',
		"      return response.json();",
		'    }, base + "/api/status");',
		"    return current.loggedIn ? current : null;",
		"  }, { timeoutMs, intervalMs: 250 });",
		"  if (!result.ok) {",
		'    const error = new Error("manual verification not completed");',
		'    error.code = "MANUAL_LOGIN_REQUIRED";',
		"    error.loginUrl = loginUrl;",
		"    error.reason = result.reason;",
		"    throw error;",
		"  }",
		'  return { loggedIn: true, account: result.value.account, via: "manual" };',
		"};",
		"",
	].join("\n");
}

function buildAuthStatusCommand() {
	return [
		"export default async (page, params) => {",
		"  const base = params.base;",
		'  const target = params.mode === "error" ? base + "/status-error" : base + "/status";',
		'  const response = await page.goto(target, { waitUntil: "domcontentloaded" });',
		'  if (!response || response.status() !== 200) throw new Error("auth status unavailable (HTTP " + (response ? response.status() : "none") + ")");',
		'  const text = await page.textContent("#payload");',
		'  if (typeof text !== "string") throw new Error("auth status payload missing");',
		"  const status = JSON.parse(text);",
		"  return { loggedIn: status.loggedIn, account: status.account };",
		"};",
		"",
	].join("\n");
}

function buildLogoutCommand() {
	return [
		"export default async (page, params, cwd, ctx) => {",
		"  const base = params.base;",
		'  const domains = params.domains.split(",").filter(Boolean);',
		'  const response = await page.goto(base + "/status", { waitUntil: "domcontentloaded" });',
		'  if (!response || response.status() !== 200) throw new Error("auth status check failed");',
		'  const text = await page.textContent("#payload");',
		"  const status = JSON.parse(text);",
		"  if (!status.loggedIn) return { loggedOut: true, serverCalls: 0, storage: null, remainingCookies: null };",
		'  await page.goto(base + "/logout", { waitUntil: "domcontentloaded" });',
		'  await page.goto(base + "/storage", { waitUntil: "domcontentloaded" });',
		"  await ctx.clearDomainStorage(domains, { cookies: true });",
		"  const storage = await page.evaluate(() => ({ local: localStorage.length, session: sessionStorage.length }));",
		"  const cookies = await page.context().cookies();",
		"  const remaining = cookies.filter((cookie) => domains.some((domain) => {",
		'    const hostname = domain.replace(/^\\./, "");',
		'    return cookie.domain === hostname || cookie.domain === "." + hostname;',
		"  })).length;",
		"  return { loggedOut: true, serverCalls: 1, storage, remainingCookies: remaining };",
		"};",
		"",
	].join("\n");
}

async function writeCommandFiles(homeDir, base) {
	const commandsDir = websculptPath(homeDir, "commands", DOMAIN);
	const definitions = [
		{
			action: "login",
			description: "Controlled manual login",
			parameters: [
				{ name: "base", description: "Controlled site base URL", default: base },
				{ name: "wait", description: "Wait for manual verification", type: "boolean" },
				{ name: "timeout", description: "Wait timeout in milliseconds", default: "120000" },
				{ name: "mode", description: "Fault injection mode" },
			],
			code: buildLoginCommand(),
		},
		{
			action: "auth-status",
			description: "Controlled auth status",
			parameters: [
				{ name: "base", description: "Controlled site base URL", default: base },
				{ name: "mode", description: "Fault injection mode" },
			],
			code: buildAuthStatusCommand(),
		},
		{
			action: "logout",
			description: "Controlled logout",
			parameters: [
				{ name: "base", description: "Controlled site base URL", default: base },
				{ name: "domains", description: "Cookie domains to clear", default: `${TARGET},.${TARGET}` },
			],
			code: buildLogoutCommand(),
		},
		{
			action: "logout-invalid",
			description: "Logout with an invalid storage target",
			parameters: [{ name: "base", description: "Controlled site base URL", default: base }],
			code: [
				"export default async (page, params, cwd, ctx) => {",
				'  await ctx.clearDomainStorage(["https://target.localhost"]);',
				"  return { loggedOut: true };",
				"};",
				"",
			].join("\n"),
		},
		{
			action: "logout-shared",
			description: "Logout rejected for an inseparable shared account",
			parameters: [{ name: "base", description: "Controlled site base URL", default: base }],
			code: [
				"export default async () => {",
				'  throw new Error("Logout is not supported for this shared account");',
				"};",
				"",
			].join("\n"),
		},
		{
			action: "echo",
			description: "Control command",
			parameters: [],
			code: ["export default async () => { return { ok: true }; };", ""].join("\n"),
		},
	];

	await mkdir(commandsDir, { recursive: true });
	await writeFile(websculptPath(homeDir, "package.json"), JSON.stringify({ type: "module" }, null, 2), "utf8");
	for (const definition of definitions) {
		const actionDir = join(commandsDir, definition.action);
		await mkdir(actionDir, { recursive: true });
		const manifest = {
			id: `${DOMAIN}-${definition.action}`,
			domain: DOMAIN,
			action: definition.action,
			description: definition.description,
			runtime: "browser",
			requiresBrowser: true,
			authRequired: "not-required",
			parameters: definition.parameters,
		};
		await writeFile(join(actionDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
		await writeFile(join(actionDir, "command.js"), definition.code, "utf8");
	}
}

function summarizeCliOutput(label, result) {
	cliOutputs.push({ label, stdout: result.stdout, stderr: result.stderr });
	if (VERBOSE) {
		console.log(`--- ${label} stdout ---`);
		console.log(result.stdout);
		console.log(`--- ${label} stderr ---`);
		console.log(result.stderr);
	}
}

async function waitForPageAt(context, prefix, timeoutMs = 15_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const page = context.pages().find((candidate) => candidate.url().startsWith(prefix));
		if (page) return page;
		await sleep(100);
	}
	return null;
}

async function countPagesAt(context, prefix) {
	return context.pages().filter((page) => page.url().startsWith(prefix)).length;
}

async function waitForNoPagesAt(context, prefix, timeoutMs = 8000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if ((await countPagesAt(context, prefix)) === 0) return true;
		await sleep(150);
	}
	return false;
}

function parseCliJson(result) {
	try {
		return parseJsonOutput(result.stdout);
	} catch {
		return null;
	}
}

/**
 * Ends the process explicitly. The harness keeps a CDP websocket open, which
 * would otherwise keep Node alive after all checks and cleanup finish.
 */
function finish(code) {
	process.exitCode = code;
	process.stdout.write("", () => process.exit(code));
}

async function main() {
	const tempDir = await mkdtemp(join(tmpdir(), "websculpt-auth-acceptance-"));
	const homeDir = join(tempDir, "home");
	const workDir = join(tempDir, "work");
	await mkdir(homeDir, { recursive: true });
	await mkdir(workDir, { recursive: true });

	const cliEnv = { ...process.env, ...createHomeEnv(homeDir) };
	const cli = (args) => runProcess(process.execPath, [cliEntry, ...args], { cwd: workDir, env: cliEnv });
	const cliResult = async (label, args) => {
		const result = await cli(args);
		summarizeCliOutput(label, result);
		return result;
	};

	let browserEndpoint;
	let harnessBrowser;
	let context;
	let authServer;
	const openedPages = new Set();

	try {
		section("Preflight");
		if (!existsSync(cliEntry) || !existsSync(daemonEntry)) {
			throw new BlockedError(`Compiled build not found at ${cliEntry}. Run "npm run build" first.`);
		}
		check("compiled CLI and daemon exist", true, "dist/");
		browserEndpoint = await ensureBrowserEndpoint(tempDir);
		check(
			"CDP browser is reachable",
			true,
			`${browserEndpoint.info}${browserEndpoint.reused ? " (reused, left open)" : " (launched, will be closed)"}`,
		);
		const daemonReset = await resetDaemonPipe();
		check(
			"daemon pipe is free",
			await waitForNoDaemon(),
			daemonReset.wasRunning ? `stopped a pre-existing daemon (${daemonReset.via})` : "no daemon was running",
		);

		section("Setup");
		authServer = await createAuthServer();
		await writeCommandFiles(homeDir, authServer.base);
		check("controlled browser commands written", true, "~/.websculpt/commands/localtest/*");
		check("controlled site is listening", authServer.port > 0, `port ${authServer.port}`);

		harnessBrowser = await chromium.connectOverCDP(CDP_ENDPOINT);
		context = harnessBrowser.contexts()[0];
		if (!context) {
			throw new BlockedError("The CDP browser has no default context.");
		}
		check("harness attached to the shared browser context", true);
		const originalPages = new Set(context.pages());
		const trackNewPages = () => {
			for (const page of context.pages()) {
				if (!originalPages.has(page)) openedPages.add(page);
			}
		};
		const closeTrackedPages = async () => {
			trackNewPages();
			for (const page of openedPages) {
				await page.close().catch(() => {});
			}
		};
		const addPlatformCookies = async (platform, token) => {
			const entries = [{ name: `ws_${platform}`, value: token, domain: `${platform}.localhost`, path: "/" }];
			if (platform === "target") {
				entries.push({ name: "ws_target_domain", value: token, domain: `.${TARGET}`, path: "/" });
			}
			await context.addCookies(entries);
		};
		const cookieNamesFor = (platform) => [`ws_${platform}`, ...(platform === "target" ? ["ws_target_domain"] : [])];
		const clearPlatformCookies = async (platform) => {
			for (const name of cookieNamesFor(platform)) {
				await context.clearCookies({ name }).catch(() => {});
			}
		};

		// -------------------------------------------------------------------
		section("Manual login: default immediate return");
		// -------------------------------------------------------------------
		await clearPlatformCookies("target");
		const immediate = await cliResult("login (no wait)", [DOMAIN, "login"]);
		const immediateJson = parseCliJson(immediate);
		check(
			"login without --wait returns MANUAL_LOGIN_REQUIRED",
			immediateJson?.error?.code === "MANUAL_LOGIN_REQUIRED",
			immediateJson?.error?.code ?? "no error code",
		);
		check(
			"login without --wait includes loginUrl",
			typeof immediateJson?.error?.loginUrl === "string" && immediateJson.error.loginUrl.endsWith("/login"),
			immediateJson?.error?.loginUrl ?? "missing",
		);
		check(
			"login page is closed after the immediate return",
			await waitForNoPagesAt(context, authServer.base),
			`${await countPagesAt(context, authServer.base)} tab(s) remain`,
		);

		// -------------------------------------------------------------------
		section("Manual login: wait succeeds after simulated scan");
		// -------------------------------------------------------------------
		const waitRun = startCli([DOMAIN, "login", "--wait"], workDir, cliEnv);
		const waitPage = await waitForPageAt(context, `${authServer.base}/login`);
		check("login --wait keeps the login page open", waitPage !== null);
		const targetToken = authServer.createSession("target", "fake-user");
		await addPlatformCookies("target", targetToken);
		const waitResult = await waitRun.done;
		summarizeCliOutput("login --wait success", waitResult);
		const waitJson = parseCliJson(waitResult);
		check("login --wait exits successfully", waitResult.exitCode === 0 && waitJson?.success === true);
		check("login --wait reports loggedIn", waitJson?.data?.loggedIn === true, String(waitJson?.data?.loggedIn));
		check("login --wait reuses the simulated session", waitJson?.data?.via === "manual", String(waitJson?.data?.via));
		check(
			"login --wait closes its page",
			await waitForNoPagesAt(context, authServer.base),
			`${await countPagesAt(context, authServer.base)} tab(s) remain`,
		);

		// -------------------------------------------------------------------
		section("Manual login: timeout and manual close");
		// -------------------------------------------------------------------
		await clearPlatformCookies("target");
		const timeoutResult = await cliResult("login --wait timeout", [DOMAIN, "login", "--wait", "--timeout", "1200"]);
		const timeoutJson = parseCliJson(timeoutResult);
		check(
			"timeout returns MANUAL_LOGIN_REQUIRED",
			timeoutJson?.error?.code === "MANUAL_LOGIN_REQUIRED" && timeoutJson?.error?.reason === "timeout",
			`${timeoutJson?.error?.code}/${timeoutJson?.error?.reason}`,
		);
		check("timeout closes the login page", await waitForNoPagesAt(context, authServer.base));

		const closeRun = startCli([DOMAIN, "login", "--wait", "--timeout", "30000"], workDir, cliEnv);
		const closePage = await waitForPageAt(context, `${authServer.base}/login`);
		check("manual-close scenario opened the login page", closePage !== null);
		await closePage?.close();
		const closeResult = await closeRun.done;
		summarizeCliOutput("login --wait manual close", closeResult);
		const closeJson = parseCliJson(closeResult);
		check(
			"manual close returns MANUAL_LOGIN_REQUIRED with page_closed",
			closeJson?.error?.code === "MANUAL_LOGIN_REQUIRED" && closeJson?.error?.reason === "page_closed",
			`${closeJson?.error?.code}/${closeJson?.error?.reason}`,
		);

		// -------------------------------------------------------------------
		section("Auth status: detection errors are not logged-out results");
		// -------------------------------------------------------------------
		const statusError = await cliResult("auth-status error", [DOMAIN, "auth-status", "--mode", "error"]);
		const statusErrorJson = parseCliJson(statusError);
		check(
			"auth-status reports an error instead of loggedIn: false",
			statusErrorJson?.success === false && statusErrorJson?.error?.code !== undefined,
			statusErrorJson?.error?.code ?? "unexpected success",
		);
		check("auth-status error result has no loggedIn false payload", statusErrorJson?.data === undefined);

		// -------------------------------------------------------------------
		section("Direct disconnect releases the page and queue lock");
		// -------------------------------------------------------------------
		await clearPlatformCookies("target");
		const disconnectRun = startCli([DOMAIN, "login", "--wait", "--timeout", "30000"], workDir, cliEnv);
		const disconnectPage = await waitForPageAt(context, `${authServer.base}/login`);
		check("disconnect scenario opened the login page", disconnectPage !== null);
		killProcessTree(disconnectRun.child.pid);
		await disconnectRun.done;
		check(
			"disconnect triggers bounded page cleanup",
			await waitForNoPagesAt(context, authServer.base, 10_000),
			`${await countPagesAt(context, authServer.base)} tab(s) remain`,
		);
		const echoAfterDisconnect = await cliResult("echo after disconnect", [DOMAIN, "echo"]);
		const echoJson = parseCliJson(echoAfterDisconnect);
		check(
			"a later command runs after the disconnected wait",
			echoJson?.success === true && echoJson?.data?.ok === true,
			`exit ${echoAfterDisconnect.exitCode}`,
		);

		// -------------------------------------------------------------------
		section("Same-domain login and logout serialize");
		// -------------------------------------------------------------------
		await clearPlatformCookies("target");
		const logoutCountBefore = authServer.counters.logout;
		const serialLogin = startCli([DOMAIN, "login", "--wait", "--timeout", "30000"], workDir, cliEnv);
		const serialPage = await waitForPageAt(context, `${authServer.base}/login`);
		check("serial login holds the login page", serialPage !== null);
		const serialLogoutProcess = startCli([DOMAIN, "logout"], workDir, cliEnv);
		await sleep(700);
		check(
			"queued logout does not reach the server while login waits",
			authServer.counters.logout === logoutCountBefore,
			`logout calls ${authServer.counters.logout}`,
		);
		const serialToken = authServer.createSession("target", "fake-user");
		await addPlatformCookies("target", serialToken);
		const serialLoginResult = await serialLogin.done;
		summarizeCliOutput("serial login", serialLoginResult);
		const serialLogoutResult = await serialLogoutProcess.done;
		summarizeCliOutput("serial logout", serialLogoutResult);
		const serialLogoutJson = parseCliJson(serialLogoutResult);
		check("serial login succeeds", parseCliJson(serialLoginResult)?.success === true);
		check(
			"exactly one logout reaches the server after serialization",
			authServer.counters.logout === logoutCountBefore + 1,
			`final ${authServer.counters.logout}`,
		);
		check("serial logout succeeds", serialLogoutJson?.success === true);
		check("serial operations leave no authentication tab", await waitForNoPagesAt(context, authServer.base));

		// -------------------------------------------------------------------
		section("Logout: server revocation, storage clearing, and platform isolation");
		// -------------------------------------------------------------------
		const targetSession = authServer.createSession("target", "fake-user");
		const controlSession = authServer.createSession("control", "control-user");
		const idpSession = authServer.createSession("idp", "idp-user");
		await addPlatformCookies("target", targetSession);
		await addPlatformCookies("control", controlSession);
		await addPlatformCookies("idp", idpSession);
		const logoutCountBeforeIsolation = authServer.counters.logout;
		const logoutResult = await cliResult("logout isolation", [DOMAIN, "logout"]);
		const logoutJson = parseCliJson(logoutResult);
		check("logout exits successfully", logoutResult.exitCode === 0 && logoutJson?.success === true);
		check("logout reports loggedOut", logoutJson?.data?.loggedOut === true, String(logoutJson?.data?.loggedOut));
		check(
			"logout clears current-page localStorage and sessionStorage",
			logoutJson?.data?.storage?.local === 0 && logoutJson?.data?.storage?.session === 0,
			JSON.stringify(logoutJson?.data?.storage),
		);
		check(
			"logout clears host-only and domain cookies for the target",
			logoutJson?.data?.remainingCookies === 0,
			String(logoutJson?.data?.remainingCookies),
		);
		const targetReplay = await httpRequestWithHost(
			authServer.port,
			`${TARGET}:${authServer.port}`,
			"/status",
			`ws_target=${targetSession}`,
		);
		check(
			"the old target session is rejected by the server",
			targetReplay.body.includes('"loggedIn":false'),
			`HTTP ${targetReplay.status}`,
		);
		const controlReplay = await httpRequestWithHost(
			authServer.port,
			`${CONTROL}:${authServer.port}`,
			"/status",
			`ws_control=${controlSession}`,
		);
		check(
			"the control platform session is still accepted",
			controlReplay.body.includes('"loggedIn":true'),
			`HTTP ${controlReplay.status}`,
		);
		const idpReplay = await httpRequestWithHost(
			authServer.port,
			`${IDP}:${authServer.port}`,
			"/status",
			`ws_idp=${idpSession}`,
		);
		check(
			"the shared identity-provider session is still accepted",
			idpReplay.body.includes('"loggedIn":true'),
			`HTTP ${idpReplay.status}`,
		);
		check(
			"logout performs one server-side revocation",
			authServer.counters.logout === logoutCountBeforeIsolation + 1,
			`${authServer.counters.logout} call(s)`,
		);

		const repeatLogout = await cliResult("logout repeat", [DOMAIN, "logout"]);
		const repeatJson = parseCliJson(repeatLogout);
		check(
			"repeated logout is idempotent without another server call",
			repeatJson?.success === true &&
				repeatJson?.data?.loggedOut === true &&
				authServer.counters.logout === logoutCountBeforeIsolation + 1,
			`server calls ${authServer.counters.logout}`,
		);

		const invalidTarget = await cliResult("logout invalid target", [DOMAIN, "logout-invalid"]);
		const invalidJson = parseCliJson(invalidTarget);
		check(
			"invalid storage targets fail before modifying storage",
			invalidJson?.success === false && invalidJson?.error?.code === "COMMAND_EXECUTION_ERROR",
			invalidJson?.error?.code ?? "unexpected success",
		);

		const sharedLogout = await cliResult("logout shared account", [DOMAIN, "logout-shared"]);
		const sharedJson = parseCliJson(sharedLogout);
		check(
			"an inseparable shared account does not report logout success",
			sharedJson?.success === false && sharedJson?.data === undefined,
			sharedJson?.error?.message ?? "unexpected success",
		);
		check("logout leaves no authentication tab", await waitForNoPagesAt(context, authServer.base));

		await clearPlatformCookies("target");
		await clearPlatformCookies("control");
		await clearPlatformCookies("idp");
		await closeTrackedPages();
	} finally {
		section("Cleanup");
		try {
			await cli(["daemon", "stop"]);
		} catch {
			// Best effort.
		}
		const stopped = await waitForNoDaemon();
		check("daemon stopped", stopped, stopped ? "pipe is free" : "pipe still in use");
		if (!stopped) {
			try {
				const state = JSON.parse(await readFile(websculptPath(homeDir, "daemon.json"), "utf8"));
				killProcessTree(state.pid);
			} catch {
				// Nothing else to try.
			}
		}
		if (context) {
			for (const platform of ["target", "control", "idp"]) {
				for (const name of [`ws_${platform}`, "ws_target_domain"]) {
					await context.clearCookies({ name }).catch(() => {});
				}
			}
			for (const page of openedPages) {
				await page.close().catch(() => {});
			}
			for (const page of context.pages()) {
				if (page.url().startsWith("http://target.localhost") || page.url().startsWith("http://control.localhost") || page.url().startsWith("http://idp.localhost")) {
					await page.close().catch(() => {});
				}
			}
		}
		if (authServer) await authServer.close();
		if (browserEndpoint) await browserEndpoint.cleanup();
		if (KEEP_TMP) {
			log(`Temporary directory kept: ${tempDir}`);
		} else {
			await rm(tempDir, { recursive: true, force: true }).catch(() => {});
		}
	}

	section("Summary");
	const passed = checks.filter((entry) => entry.passed).length;
	log(`Checks: ${checks.length}`);
	log(`Passed: ${passed}`);
	log(`Failed: ${checks.length - passed}`);
	const failed = checks.filter((entry) => !entry.passed);
	if (failed.length > 0) {
		log("");
		log("Failed checks:");
		for (const entry of failed) log(`- ${entry.name}${entry.detail ? ` (${entry.detail})` : ""}`);
		finish(1);
		return;
	}
	finish(0);
}

main().catch((error) => {
	console.error("");
	if (error instanceof BlockedError) {
		console.error(`BLOCKED: ${error.message}`);
		finish(2);
		return;
	}
	console.error(error);
	finish(1);
});
