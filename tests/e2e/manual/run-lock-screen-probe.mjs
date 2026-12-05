/**
 * Lock-screen browser automation probe (OpenSpec task 1.1).
 *
 * Launches an isolated Chrome with CDP, starts a local login page, locks the
 * Windows session, then fills, submits, and verifies login state through CDP
 * while the screen is locked. Results are written to .tmp/lock-screen-result.json.
 * This script never unlocks the session.
 */

import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { chromium } from "playwright-core";

const CDP_PORT = 9333;
const CDP_URL = `http://127.0.0.1:${CDP_PORT}`;
const PROFILE_DIR = join(process.cwd(), ".tmp", "lock-cdp-profile");
const RESULT_PATH = join(process.cwd(), ".tmp", "lock-screen-result.json");
const CHROME_CANDIDATES = [
	"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
	"C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
	"C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
	"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
];

const log = (message) => console.log(`[lock-probe] ${message}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function findBrowser() {
	const found = CHROME_CANDIDATES.find((path) => existsSync(path));
	if (!found) throw new Error("No Chrome or Edge executable found");
	return found;
}

function lockConfirmed() {
	try {
		const out = execFileSync("tasklist", ["/FI", "IMAGENAME eq LogonUI.exe", "/NH"], {
			encoding: "utf8",
			windowsHide: true,
		});
		return /LogonUI\.exe/i.test(out);
	} catch {
		return false;
	}
}

async function waitForLock(timeoutMs) {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		if (lockConfirmed()) return true;
		await sleep(250);
	}
	return false;
}

async function waitForCdp(timeoutMs) {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		try {
			const response = await fetch(`${CDP_URL}/json/version`);
			if (response.ok) return await response.json();
		} catch {
			// Browser is still starting.
		}
		await sleep(250);
	}
	throw new Error("CDP endpoint did not become ready");
}

function createLoginServer() {
	const state = { lastSubmit: null };
	const server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		if (req.method === "GET" && url.pathname === "/login") {
			res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			res.end(`<!doctype html><html><body>
<form id="login-form" method="post" action="/submit">
  <input id="username" name="username" autocomplete="off">
  <input id="password" name="password" type="password">
  <button id="submit" type="submit">Login</button>
</form>
</body></html>`);
			return;
		}
		if (req.method === "POST" && url.pathname === "/submit") {
			let body = "";
			req.on("data", (chunk) => {
				body += chunk;
			});
			req.on("end", () => {
				const form = new URLSearchParams(body);
				const username = form.get("username") ?? "";
				const password = form.get("password") ?? "";
				state.lastSubmit = { username, at: Date.now() };
				if (username === "lock-user" && password === "lock-pass") {
					res.writeHead(200, {
						"content-type": "text/html; charset=utf-8",
						"set-cookie": "session=ok; Path=/",
					});
					res.end('<div id="result">ok</div>');
				} else {
					res.writeHead(401, { "content-type": "text/html; charset=utf-8" });
					res.end('<div id="result">denied</div>');
				}
			});
			return;
		}
		if (req.method === "GET" && url.pathname === "/whoami") {
			const loggedIn = (req.headers.cookie ?? "").includes("session=ok");
			res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
			res.end(JSON.stringify({ loggedIn }));
			return;
		}
		res.writeHead(404);
		res.end("not found");
	});
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			resolve({ server, port: address.port, state });
		});
	});
}

async function main() {
	const result = {
		startedAt: new Date().toISOString(),
		lockTriggered: false,
		lockConfirmed: false,
		steps: [],
		error: null,
	};

	await mkdir(PROFILE_DIR, { recursive: true });
	const browserPath = findBrowser();
	const { server, port, state } = await createLoginServer();
	const loginUrl = `http://127.0.0.1:${port}/login`;
	const whoamiUrl = `http://127.0.0.1:${port}/whoami`;
	log(`local login page ready on port ${port}`);

	const chrome = spawn(
		browserPath,
		[
			`--remote-debugging-port=${CDP_PORT}`,
			"--remote-debugging-address=127.0.0.1",
			`--user-data-dir=${PROFILE_DIR}`,
			"--no-first-run",
			"--no-default-browser-check",
			"--disable-background-networking",
			"--window-size=900,700",
			"about:blank",
		],
		{ stdio: "ignore", windowsHide: false },
	);

	let browser;
	let page;
	try {
		const version = await waitForCdp(15_000);
		result.browser = version.Browser ?? "unknown";
		log(`CDP ready: ${result.browser}`);

		browser = await chromium.connectOverCDP(CDP_URL);
		const context = browser.contexts()[0];
		if (!context) throw new Error("CDP browser has no default context");
		page = await context.newPage();
		await page.goto(loginUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
		result.steps.push({ step: "setup-navigation", at: new Date().toISOString(), ok: true });
		log("setup navigation succeeded; triggering lock");

		result.lockTriggered = true;
		execFile("rundll32.exe", ["user32.dll,LockWorkStation"], () => {});
		result.lockConfirmed = await waitForLock(15_000);
		result.lockedAt = new Date().toISOString();
		log(result.lockConfirmed ? "lock confirmed via LogonUI" : "lock NOT confirmed via LogonUI");

		// Everything below runs after the workstation is (expected to be) locked.
		await sleep(1000);
		await page.goto(loginUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
		await page.fill("#username", "lock-user");
		await page.fill("#password", "lock-pass");
		const submitStart = Date.now();
		await Promise.all([page.waitForURL("**/submit", { timeout: 30_000 }), page.click("#submit")]);
		const resultText = (await page.textContent("#result"))?.trim() ?? "";
		result.steps.push({
			step: "fill-submit",
			elapsedMs: Date.now() - submitStart,
			ok: resultText === "ok",
			at: new Date().toISOString(),
		});
		log(`fill/submit result: ${resultText}`);

		await page.goto(whoamiUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
		const whoami = JSON.parse((await page.textContent("body")) ?? "{}");
		result.steps.push({
			step: "state-detection",
			ok: whoami.loggedIn === true,
			at: new Date().toISOString(),
		});
		log(`state detection loggedIn=${String(whoami.loggedIn)}`);

		result.lastSubmit = state.lastSubmit;
		result.success =
			result.lockConfirmed &&
			resultText === "ok" &&
			whoami.loggedIn === true &&
			state.lastSubmit?.username === "lock-user";
	} catch (error) {
		result.error = error instanceof Error ? error.message : String(error);
		log(`error: ${result.error}`);
	} finally {
		result.finishedAt = new Date().toISOString();
		await writeFile(RESULT_PATH, JSON.stringify(result, null, 2), "utf8");
		log(`result written to ${RESULT_PATH}`);
		try {
			await page?.close();
		} catch {
			// Ignore cleanup failures while locked.
		}
		try {
			await browser?.close();
		} catch {
			// Ignore cleanup failures while locked.
		}
		chrome.kill();
		try {
			execFileSync("taskkill", ["/F", "/T", "/PID", String(chrome.pid)], { stdio: "ignore" });
		} catch {
			// Process may already be gone.
		}
		server.close();
		await rm(PROFILE_DIR, { recursive: true, force: true }).catch(() => {});
	}

	console.log(JSON.stringify(result, null, 2));
	process.exit(result.success ? 0 : 1);
}

main().catch(async (error) => {
	const message = error instanceof Error ? error.message : String(error);
	await writeFile(RESULT_PATH, JSON.stringify({ success: false, error: message }, null, 2), "utf8").catch(() => {});
	console.error(message);
	process.exit(1);
});
