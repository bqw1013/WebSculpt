/**
 * Real-chain acceptance for credential auto-login (OpenSpec task 8.1).
 *
 * Exercises the compiled CLI -> daemon -> browser handler path against a
 * locally controlled login page:
 *   - account/password (plus optional TOTP) login through ctx.secrets
 *   - second login reuses the browser session without reading the vault
 *   - login pages are never left behind
 *   - same-domain login requests are serialized
 *   - commands without a secrets declaration ignore a broken vault/config
 *   - no plaintext password, TOTP code, or otp URI reaches output or logs
 *
 * All vault material (keyfile, database) is generated at run time in a
 * temporary isolated home. The password is random per run; the TOTP secret is
 * the public RFC test secret. Nothing here is a real credential.
 *
 * Prerequisites: Chrome/Edge reachable over CDP on 127.0.0.1:9222 (reused, never
 * closed) and keepassxc-cli on PATH. If a daemon is already listening on the
 * shared WebSculpt pipe it is stopped first, because the pipe name does not
 * depend on HOME.
 *
 * Run: node tests/e2e/manual/run-secret-login-acceptance.mjs
 * Env: WEBSCULPT_ACCEPTANCE_KEEP_TMP=1 keeps the temporary directory.
 *      WEBSCULPT_ACCEPTANCE_VERBOSE=1 prints the full CLI stdout/stderr.
 */

import { spawn } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer, get as httpGet } from "node:http";
import { connect } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..", "..", "..");
const cliEntry = join(repoRoot, "dist", "cli", "index.js");
const daemonEntry = join(repoRoot, "dist", "daemon", "server", "index.js");
const CDP_ENDPOINT = "http://127.0.0.1:9222";

const DOMAIN = "localtest";
const USERNAME = "fake-user";
const PASSWORD = `fake-pass-${randomBytes(8).toString("hex")}`;
// Public RFC 6238 test secret, reused by many TOTP examples.
const TOTP_SECRET = "JBSWY3DPEHPK3PXP";
const TOTP_STEP_MS = 30_000;
const CLI_TIMEOUT_MS = 180_000;
const KEEP_TMP = process.env.WEBSCULPT_ACCEPTANCE_KEEP_TMP === "1";
const VERBOSE = process.env.WEBSCULPT_ACCEPTANCE_VERBOSE === "1";

const checks = [];
const acceptedTotpCodes = new Set();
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

/** Parses the single JSON document printed by a domain command. */
function parseJsonOutput(stdout) {
	return JSON.parse(stdout.trim());
}

function base32Decode(input) {
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
	let bits = "";
	for (const character of input.toUpperCase()) {
		const value = alphabet.indexOf(character);
		if (value < 0) continue;
		bits += value.toString(2).padStart(5, "0");
	}
	const bytes = [];
	for (let index = 0; index + 8 <= bits.length; index += 8) {
		bytes.push(Number.parseInt(bits.slice(index, index + 8), 2));
	}
	return Buffer.from(bytes);
}

function generateTotp(secret, timeMs = Date.now()) {
	const counter = Math.floor(timeMs / TOTP_STEP_MS);
	const buffer = Buffer.alloc(8);
	buffer.writeBigUInt64BE(BigInt(counter));
	const digest = createHmac("sha1", base32Decode(secret)).update(buffer).digest();
	const offset = digest[digest.length - 1] & 0x0f;
	const binary =
		((digest[offset] & 0x7f) << 24) |
		(digest[offset + 1] << 16) |
		(digest[offset + 2] << 8) |
		digest[offset + 3];
	return String(binary % 1_000_000).padStart(6, "0");
}

function verifyTotp(secret, code, timeMs = Date.now()) {
	if (!/^\d{6}$/.test(code)) return false;
	return [-1, 0, 1].some((delta) => generateTotp(secret, timeMs + delta * TOTP_STEP_MS) === code);
}

function hasSessionCookie(request, sessionValue) {
	const header = request.headers.cookie ?? "";
	return header.split(/;\s*/).some((pair) => pair === `ws_session=${sessionValue}`);
}

function renderPayload(response, status, payload) {
	const body = `<!doctype html><html><head><meta charset="utf-8"><title>localtest</title></head><body><pre id="payload">${JSON.stringify(payload)}</pre></body></html>`;
	response.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
	response.end(body);
}

function renderLoginForm(rid) {
	const action = `/submit?rid=${encodeURIComponent(rid)}`;
	return [
		"<!doctype html><html><head><meta charset=\"utf-8\"><title>Sign in</title></head><body>",
		"<h1>Sign in</h1>",
		`<form method="post" action="${action}">`,
		'<input id="username" name="username" autocomplete="off">',
		'<input id="password" name="password" type="password">',
		'<input id="totp" name="totp" inputmode="numeric" autocomplete="one-time-code">',
		'<button type="submit">Sign in</button>',
		"</form>",
		"</body></html>",
	].join("");
}

/**
 * Starts a local login page. Every navigation carries a per-execution `rid`
 * query parameter so concurrent CLI runs can be told apart by request timing.
 */
async function createLoginServer(options) {
	const requests = [];
	const accepted = [];
	const sessionValue = options.sessionValue ?? "ok";
	const server = createServer((request, response) => {
		const url = new URL(request.url ?? "/", "http://127.0.0.1");
		const rid = url.searchParams.get("rid") ?? "-";
		const path = url.pathname;
		const record = (outcome) => requests.push({ rid, method: request.method, path, time: Date.now(), outcome });

		if (request.method === "GET" && path === "/whoami") {
			const loggedIn = hasSessionCookie(request, sessionValue);
			record(loggedIn ? "logged-in" : "logged-out");
			renderPayload(response, 200, { loggedIn, account: loggedIn ? USERNAME : null });
			return;
		}

		if (request.method === "GET" && path === "/login") {
			if (hasSessionCookie(request, sessionValue)) {
				record("already-signed-in");
				response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
				response.end("<h1>Already signed in</h1>");
			} else {
				record("form");
				response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
				response.end(renderLoginForm(rid));
			}
			return;
		}

		if (path === "/submit") {
			if (request.method !== "POST") {
				record("method-not-allowed");
				renderPayload(response, 405, { error: "POST required" });
				return;
			}
			let body = "";
			request.setEncoding("utf8");
			request.on("data", (chunk) => {
				body += chunk;
				if (body.length > 4096) request.destroy();
			});
			request.on("end", async () => {
				if (options.submitDelayMs) await sleep(options.submitDelayMs);
				const form = new URLSearchParams(body);
				const userOk = (form.get("username") ?? "") === USERNAME;
				const passOk = (form.get("password") ?? "") === PASSWORD;
				const totp = form.get("totp") ?? "";
				const totpOk = verifyTotp(TOTP_SECRET, totp);
				if (totpOk) accepted.push(totp);
				if (userOk && passOk && totpOk) {
					record("success");
					response.writeHead(200, {
						"Content-Type": "text/html; charset=utf-8",
						"Cache-Control": "no-store",
						"Set-Cookie": `ws_session=${sessionValue}; Path=/; HttpOnly; SameSite=Lax`,
					});
					response.end("<h1>Login successful</h1>");
				} else {
					record("rejected");
					renderPayload(response, 401, { loggedIn: false, error: "invalid credentials" });
				}
			});
			return;
		}

		record("not-found");
		renderPayload(response, 404, { error: "not found" });
	});

	await new Promise((resolvePromise, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolvePromise);
	});
	const address = server.address();
	if (typeof address !== "object" || address === null) {
		throw new Error("Failed to determine local login server port");
	}
	const origin = `http://127.0.0.1:${address.port}`;

	return {
		origin,
		requests,
		accepted,
		close: () => new Promise((resolvePromise) => server.close(() => resolvePromise())),
	};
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

/** Returns CDP page targets for the browser on port 9222. */
async function listCdpPages() {
	try {
		const targets = await httpGetJson(`${CDP_ENDPOINT}/json/list`);
		if (!Array.isArray(targets)) return [];
		return targets
			.filter((target) => target?.type === "page" && typeof target.url === "string")
			.map((target) => ({ id: target.id, url: target.url }));
	} catch {
		return [];
	}
}

async function countPagesAtOrigin(origin) {
	const pages = await listCdpPages();
	return pages.filter((page) => page.url.startsWith(origin)).length;
}

/** Closes only tabs belonging to this run's local origins. */
async function closeLocalPages(origins) {
	const pages = await listCdpPages();
	for (const page of pages) {
		if (!origins.some((origin) => page.url.startsWith(origin))) continue;
		try {
			await httpGetJson(`${CDP_ENDPOINT}/json/close/${page.id}`, 2000);
		} catch {
			// Best effort; cleanup never hides the primary result.
		}
	}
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

/**
 * Ensures a CDP endpoint is available.
 *
 * An existing browser on 9222 is reused and never closed. Only when the port is
 * free is a dedicated headless browser launched and later terminated.
 */
async function ensureBrowserEndpoint(tempDir) {
	try {
		const version = await httpGetJson(`${CDP_ENDPOINT}/json/version`);
		return { reused: true, info: version.Browser ?? "unknown browser", cleanup: async () => {} };
	} catch {
		// Port is free or not speaking CDP; try to launch a dedicated browser.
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

/**
 * Frees the shared daemon pipe.
 *
 * The pipe name is derived from the OS user, not from HOME, so an isolated
 * HOME cannot coexist with a previously started daemon. The regular CLI stop
 * is attempted first (using the real environment, where its state file lives);
 * a raw stop request over the pipe covers daemons left behind by earlier
 * isolated-home runs.
 */
async function resetDaemonPipe() {
	const socketPath = daemonSocketPath();
	if (!(await canConnect(socketPath))) {
		return { wasRunning: false, stopped: true, via: null };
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
		if (!(await canConnect(socketPath))) return { wasRunning: true, stopped: true, via };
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

/** Reads a live process command line; returns null when the OS denies access. */
async function readProcessCommandLine(pid) {
	try {
		if (process.platform === "win32") {
			const result = await runProcess(
				"powershell",
				[
					"-NoProfile",
					"-NonInteractive",
					"-Command",
					`(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
				],
				{ timeoutMs: 20_000 },
			);
			return result.exitCode === 0 ? result.stdout.trim() : null;
		}
		const raw = await readFile(`/proc/${pid}/cmdline`, "utf8");
		return raw.replaceAll("\0", " ").trim();
	} catch {
		return null;
	}
}

function buildVaultXml() {
	const groupId = randomBytes(16).toString("base64");
	const entryId = randomBytes(16).toString("base64");
	const otpUri = `otpauth://totp/WebSculpt:${USERNAME}?secret=${TOTP_SECRET}&issuer=WebSculpt`;
	return [
		'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
		"<KeePassFile>",
		"  <Meta><Generator>KeePassXC</Generator></Meta>",
		"  <Root>",
		"    <Group>",
		`      <UUID>${groupId}</UUID>`,
		"      <Name>WebSculpt</Name>",
		"      <Entry>",
		`        <UUID>${entryId}</UUID>`,
		`        <String><Key>Title</Key><Value>${DOMAIN}</Value></String>`,
		`        <String><Key>UserName</Key><Value>${USERNAME}</Value></String>`,
		`        <String><Key>Password</Key><Value>${PASSWORD}</Value></String>`,
		'        <String><Key>URL</Key><Value>http://127.0.0.1/</Value></String>',
		`        <String><Key>otp</Key><Value>${otpUri.replaceAll("&", "&amp;")}</Value></String>`,
		"      </Entry>",
		"    </Group>",
		"  </Root>",
		"</KeePassFile>",
	].join("\n");
}

async function createVault(tempDir) {
	const vaultDir = join(tempDir, "vault");
	await mkdir(vaultDir, { recursive: true });
	const keyfile = join(vaultDir, "acceptance.keyx");
	const database = join(vaultDir, "acceptance.kdbx");
	const xmlPath = join(vaultDir, "import.xml");

	await writeFile(keyfile, randomBytes(32));
	await writeFile(xmlPath, buildVaultXml(), "utf8");

	const result = await runProcess(
		"keepassxc-cli",
		["import", "-q", "--set-key-file", keyfile, "--decryption-time", "100", xmlPath, database],
		{ timeoutMs: 60_000 },
	);
	if (result.exitCode !== 0) {
		throw new BlockedError(`keepassxc-cli import failed with exit code ${result.exitCode}.`);
	}
	await rm(xmlPath, { force: true });

	// Sanity-check that the entry exposes all three fields before the CLI run.
	const show = await runProcess(
		"keepassxc-cli",
		["show", "-q", "-k", keyfile, "--no-password", "-a", "username", "-a", "password", database, DOMAIN],
		{ timeoutMs: 30_000 },
	);
	const totpCheck = await runProcess(
		"keepassxc-cli",
		["show", "-q", "-k", keyfile, "--no-password", "-t", database, DOMAIN],
		{ timeoutMs: 30_000 },
	);
	if (show.exitCode !== 0 || totpCheck.exitCode !== 0) {
		throw new BlockedError("The generated KeePassXC database could not be read with its keyfile.");
	}

	return { keyfile, database };
}

async function writeSecretsConfig(homeDir, vault) {
	const configPath = websculptPath(homeDir, "config.json");
	await mkdir(dirname(configPath), { recursive: true });
	const config = {
		version: "1",
		secrets: {
			backend: "keepassxc",
			database: vault.database,
			unlock: "keyfile",
			keyfile: vault.keyfile,
		},
	};
	await writeFile(configPath, JSON.stringify(config, null, 2), "utf8");
	return configPath;
}

async function writeCommandFiles(homeDir, mainOrigin) {
	const commandsDir = websculptPath(homeDir, "commands");
	const loginDir = join(commandsDir, DOMAIN, "login");
	const echoDir = join(commandsDir, DOMAIN, "echo");
	await mkdir(loginDir, { recursive: true });
	await mkdir(echoDir, { recursive: true });

	// Ensure dynamic import treats command files as ESM.
	await writeFile(websculptPath(homeDir, "package.json"), JSON.stringify({ type: "module" }, null, 2), "utf8");

	const loginManifest = {
		id: "localtest-login",
		domain: DOMAIN,
		action: "login",
		description: "Acceptance-only login against the local controlled page",
		runtime: "browser",
		requiresBrowser: true,
		authRequired: "not-required",
		parameters: [
			{
				name: "url",
				description: "Base URL of the local login page",
				required: false,
				default: mainOrigin,
			},
		],
		secrets: { required: ["username", "password"], optional: ["totp"] },
	};
	await writeFile(join(loginDir, "manifest.json"), JSON.stringify(loginManifest, null, 2), "utf8");
	await writeFile(join(loginDir, "command.js"), buildLoginCommand(mainOrigin), "utf8");

	const echoManifest = {
		id: "localtest-echo",
		domain: DOMAIN,
		action: "echo",
		description: "Acceptance-only browser command without a secrets declaration",
		runtime: "browser",
		requiresBrowser: true,
		authRequired: "not-required",
	};
	await writeFile(join(echoDir, "manifest.json"), JSON.stringify(echoManifest, null, 2), "utf8");
	await writeFile(
		join(echoDir, "command.js"),
		[
			"export default async (page) => {",
			'  await page.goto("about:blank");',
			'  return { ok: true, marker: "no-secrets-control" };',
			"};",
			"",
		].join("\n"),
		"utf8",
	);
}

function buildLoginCommand(mainOrigin) {
	return [
		'import { randomUUID } from "node:crypto";',
		"",
		`const DEFAULT_BASE = ${JSON.stringify(mainOrigin)};`,
		"",
		"function withRid(base, path, rid) {",
		"const url = new URL(path, base);",
		'url.searchParams.set("rid", rid);',
		"return url.toString();",
		"}",
		"",
		"async function readStatus(page, base, rid) {",
		'await page.goto(withRid(base, "/whoami", rid), { waitUntil: "domcontentloaded" });',
		'const text = await page.textContent("#payload");',
		'if (typeof text !== "string") throw new Error("Local test server did not return a status payload");',
		"return JSON.parse(text);",
		"}",
		"",
		"export default async (page, params, cwd, ctx) => {",
		"const base = params.url || DEFAULT_BASE;",
		"const rid = randomUUID();",
		"const status = await readStatus(page, base, rid);",
		"if (status.loggedIn) {",
		'return { loggedIn: true, account: status.account, via: "existing-session" };',
		"}",
		"",
		'const username = await ctx.secrets.get("username");',
		'const password = await ctx.secrets.get("password");',
		'await page.goto(withRid(base, "/login", rid), { waitUntil: "domcontentloaded" });',
		'await page.fill("#username", username);',
		'await page.fill("#password", password);',
		'if ((await page.locator("#totp").count()) > 0) {',
		'const totp = await ctx.secrets.get("totp");',
		'if (totp) await page.fill("#totp", totp);',
		"}",
		"await Promise.all([",
		'page.waitForNavigation({ waitUntil: "domcontentloaded" }),',
		'\tpage.click("button[type=submit]"),',
		"]);",
		"const final = await readStatus(page, base, rid);",
		"if (!final.loggedIn) throw new Error(\"Login submission did not establish a session\");",
		'return { loggedIn: true, account: final.account, via: "credentials" };',
		"};",
		"",
	].join("\n");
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

function requestsForRid(requests, rid) {
	return requests.filter((entry) => entry.rid === rid);
}

async function main() {
	const tempDir = await mkdtemp(join(tmpdir(), "websculpt-acceptance-"));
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

	let browser;
	let mainServer;
	let serialServer;
	let vault;
	let daemonWasRunning = false;
	const origins = [];

	try {
		section("Preflight");

		if (!existsSync(cliEntry)) {
			throw new BlockedError(`Compiled CLI not found at ${cliEntry}. Run "npm run build" first.`);
		}
		check("compiled CLI exists", true, cliEntry);
		const hasDaemonDist = existsSync(daemonEntry);
		check("compiled daemon exists", hasDaemonDist, daemonEntry);

		const keepassVersion = await runProcess("keepassxc-cli", ["--version"], { timeoutMs: 15_000 }).catch((error) => ({
			exitCode: 1,
			stdout: "",
			stderr: String(error),
		}));
		const versionText = keepassVersion.stdout.trim();
		check("keepassxc-cli is available", keepassVersion.exitCode === 0, versionText || "not found");
		if (keepassVersion.exitCode !== 0) {
			throw new BlockedError("keepassxc-cli is not available on PATH.");
		}

		browser = await ensureBrowserEndpoint(tempDir);
		check(
			"CDP browser is reachable",
			true,
			`${browser.info}${browser.reused ? " (reused, left open)" : " (launched, will be closed)"}`,
		);

		const daemonReset = await resetDaemonPipe();
		daemonWasRunning = daemonReset.wasRunning;
		check(
			"daemon pipe is free",
			await waitForNoDaemon(),
			daemonWasRunning ? `stopped a pre-existing daemon (${daemonReset.via})` : "no daemon was running",
		);

		section("Setup");

		vault = await createVault(tempDir);
		check("keyfile-only KeePassXC vault created", true, "runtime-generated, temporary");

		const configPath = await writeSecretsConfig(homeDir, vault);
		check("secrets config written", existsSync(configPath), "isolated HOME");

		mainServer = await createLoginServer({ submitDelayMs: 0, sessionValue: "main-ok" });
		origins.push(mainServer.origin);
		// A distinct cookie value keeps the concurrency server unauthenticated;
		// cookies are host-scoped, so a different port alone is not enough.
		serialServer = await createLoginServer({ submitDelayMs: 1500, sessionValue: "serial-ok" });
		origins.push(serialServer.origin);

		await writeCommandFiles(homeDir, mainServer.origin);
		check("temporary browser commands written", true, "~/.websculpt/commands/localtest/{login,echo}");

		// -------------------------------------------------------------------
		section("Run 1: credential + optional TOTP login");
		// -------------------------------------------------------------------
		const mainStartIndex = mainServer.requests.length;
		const run1 = await cliResult("login #1", [DOMAIN, "login"]);
		check("login #1 exits successfully", run1.exitCode === 0, `exit ${run1.exitCode}`);
		let run1Json = null;
		try {
			run1Json = parseJsonOutput(run1.stdout);
		} catch {
			check("login #1 prints JSON", false, "stdout was not a single JSON document");
		}
		if (run1Json) {
			check("login #1 reports success", run1Json.success === true, String(run1Json.success));
			check("login #1 reports loggedIn", run1Json.data?.loggedIn === true, String(run1Json.data?.loggedIn));
			check("login #1 returns the fake account", run1Json.data?.account === USERNAME, String(run1Json.data?.account));
			check("login #1 used stored credentials", run1Json.data?.via === "credentials", String(run1Json.data?.via));
		}

		const run1Requests = mainServer.requests
			.slice(mainStartIndex)
			.filter((entry) => entry.rid !== "-");
		const submitted = run1Requests.filter((entry) => entry.path === "/submit");
		check(
			"login #1 opened the local login page",
			run1Requests.some((entry) => entry.path === "/login"),
			`${run1Requests.length} requests`,
		);
		check(
			"login #1 submitted accepted credentials",
			submitted.some((entry) => entry.outcome === "success"),
			`${submitted.length} submit(s)`,
		);
		check(
			"login #1 read and used a TOTP code",
			mainServer.accepted.length > 0,
			`${mainServer.accepted.length} accepted code(s)`,
		);
		for (const code of mainServer.accepted) acceptedTotpCodes.add(code);

		await sleep(300);
		check(
			"login page tab was closed",
			(await countPagesAtOrigin(mainServer.origin)) === 0,
			"0 local tabs remain",
		);

		// The daemon must run the current build from the isolated HOME.
		const daemonStatePath = websculptPath(homeDir, "daemon.json");
		let daemonState = null;
		try {
			daemonState = JSON.parse(await readFile(daemonStatePath, "utf8"));
		} catch {
			// Reported by the assertion below.
		}
		check(
			"daemon state was written in the isolated HOME",
			typeof daemonState?.pid === "number" && daemonState.pid > 0,
			daemonState ? `pid ${daemonState.pid}` : "missing daemon.json",
		);
		const daemonLogPath = websculptPath(homeDir, "daemon.log");
		const daemonLogExists = existsSync(daemonLogPath);
		check("daemon log written in the isolated HOME", daemonLogExists, daemonLogPath);

		if (typeof daemonState?.pid === "number" && daemonState.pid > 0) {
			const commandLine = await readProcessCommandLine(daemonState.pid);
			if (commandLine) {
				const expectedEntry = join("dist", "daemon", "server", "index.js");
				check(
					"daemon process runs the compiled dist entrypoint",
					commandLine.includes(expectedEntry),
					commandLine.includes(expectedEntry) ? expectedEntry : "unexpected command line",
				);
			} else {
				log("INFO  daemon command line unavailable; dist entrypoint existence and isolated HOME state were verified.");
			}
		}

		// -------------------------------------------------------------------
		section("Run 2: existing session without vault access");
		// -------------------------------------------------------------------
		const movedKeyfile = `${vault.keyfile}.moved`;
		await rename(vault.keyfile, movedKeyfile);
		const mainSecondIndex = mainServer.requests.length;
		let run2;
		let run2Json = null;
		try {
			run2 = await cliResult("login #2 (keyfile hidden)", [DOMAIN, "login"]);
			try {
				run2Json = parseJsonOutput(run2.stdout);
			} catch {
				run2Json = null;
			}
		} finally {
			await rename(movedKeyfile, vault.keyfile);
		}
		check("login #2 succeeds with the keyfile hidden", run2.exitCode === 0 && run2Json?.success === true, `exit ${run2.exitCode}`);
		check("login #2 reports loggedIn", run2Json?.data?.loggedIn === true, String(run2Json?.data?.loggedIn));
		check(
			"login #2 reused the existing browser session",
			run2Json?.data?.via === "existing-session",
			String(run2Json?.data?.via),
		);
		const run2Requests = mainServer.requests
			.slice(mainSecondIndex)
			.filter((entry) => entry.rid !== "-");
		check(
			"login #2 did not touch the login form",
			run2Requests.length > 0 && run2Requests.every((entry) => entry.path === "/whoami"),
			`${run2Requests.length} request(s), paths: ${[...new Set(run2Requests.map((entry) => entry.path))].join(", ") || "none"}`,
		);

		// -------------------------------------------------------------------
		section("Control: command without a secrets declaration");
		// -------------------------------------------------------------------
		const controlConfigPath = websculptPath(homeDir, "config.json");
		const validConfig = await readFile(controlConfigPath, "utf8");
		await writeFile(controlConfigPath, '{ "version": "1", "secrets": {', "utf8");
		await rename(vault.keyfile, movedKeyfile);
		let control;
		let controlJson = null;
		try {
			control = await cliResult("localtest echo", [DOMAIN, "echo"]);
			try {
				controlJson = parseJsonOutput(control.stdout);
			} catch {
				controlJson = null;
			}
		} finally {
			await writeFile(controlConfigPath, validConfig, "utf8");
			await rename(movedKeyfile, vault.keyfile);
		}
		check(
			"undeclared command runs with broken config and hidden keyfile",
			control.exitCode === 0 && controlJson?.success === true,
			`exit ${control.exitCode}`,
		);
		check("undeclared command returns its data", controlJson?.data?.ok === true, String(controlJson?.data?.ok));

		// -------------------------------------------------------------------
		section("Concurrency: same-domain login serialization");
		// -------------------------------------------------------------------
		const serialStartIndex = serialServer.requests.length;
		const serialArgs = [DOMAIN, "login", "--url", serialServer.origin];
		const [serialA, serialB] = await Promise.all([
			cliResult("login serial A", serialArgs),
			cliResult("login serial B", serialArgs),
		]);
		const serialResults = [serialA, serialB].map((result) => {
			try {
				return parseJsonOutput(result.stdout);
			} catch {
				return null;
			}
		});
		check(
			"both concurrent login requests succeed",
			serialA.exitCode === 0 && serialB.exitCode === 0 && serialResults.every((json) => json?.success === true),
			`exits ${serialA.exitCode}/${serialB.exitCode}`,
		);
		// Browser-issued favicon requests carry no rid and are not executions.
		const serialRequests = serialServer.requests
			.slice(serialStartIndex)
			.filter((entry) => entry.rid !== "-");
		const submitCount = serialRequests.filter((entry) => entry.path === "/submit").length;
		const rids = [...new Set(serialRequests.map((entry) => entry.rid))];
		const firstTimes = rids
			.map((rid) => Math.min(...requestsForRid(serialRequests, rid).map((entry) => entry.time)))
			.sort((left, right) => left - right);
		const gapMs = firstTimes.length >= 2 ? firstTimes[1] - firstTimes[0] : 0;
		check(
			"only one login submission reached the server",
			submitCount === 1,
			`${submitCount} submit(s) from ${rids.length} execution(s)`,
		);
		check(
			"queued login started after the first completed",
			gapMs >= 1000,
			`first-request gap ${gapMs}ms`,
		);
		for (const code of serialServer.accepted) acceptedTotpCodes.add(code);

		// -------------------------------------------------------------------
		section("Leak scan");
		// -------------------------------------------------------------------
		const forbidden = [PASSWORD, TOTP_SECRET, "otpauth", ...acceptedTotpCodes];
		const stdoutBlob = cliOutputs.map((entry) => `${entry.stdout}\n${entry.stderr}`).join("\n");
		const logPath = websculptPath(homeDir, "log.jsonl");
		const logBlob = existsSync(logPath) ? await readFile(logPath, "utf8") : "";
		const daemonBlob = existsSync(daemonLogPath) ? await readFile(daemonLogPath, "utf8") : "";
		for (const [label, blob] of [
			["CLI stdout/stderr", stdoutBlob],
			["log.jsonl", logBlob],
			["daemon.log", daemonBlob],
		]) {
			const matches = forbidden.filter((value) => value && blob.includes(value));
			check(`${label} contains no secret values`, matches.length === 0, matches.length === 0 ? "clean" : `${matches.length} match(es)`);
		}
		check("log.jsonl was produced", logBlob.length > 0, `${logBlob.split("\n").filter(Boolean).length} entries`);
	} finally {
		section("Cleanup");
		try {
			await cli(["daemon", "stop"]);
		} catch {
			// Best effort; the pipe check below reports the outcome.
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
		await closeLocalPages(origins);
		if (mainServer) await mainServer.close();
		if (serialServer) await serialServer.close();
		if (browser) await browser.cleanup();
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
	if (daemonWasRunning) {
		log("Note: a pre-existing daemon was stopped to free the shared pipe and was not restarted.");
	}
	const failed = checks.filter((entry) => !entry.passed);
	if (failed.length > 0) {
		log("");
		log("Failed checks:");
		for (const entry of failed) log(`- ${entry.name}${entry.detail ? ` (${entry.detail})` : ""}`);
		process.exitCode = 1;
		return;
	}
	process.exitCode = 0;
}

main().catch((error) => {
	console.error("");
	if (error instanceof BlockedError) {
		console.error(`BLOCKED: ${error.message}`);
		process.exitCode = 2;
		return;
	}
	console.error(error);
	process.exitCode = 1;
});
