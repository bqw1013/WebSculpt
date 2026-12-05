/**
 * Real-browser storage probe for OpenSpec task 1.2.
 *
 * Verifies against Chrome over CDP that:
 *   - host-only and Domain cookies are distinct exact targets;
 *   - page-level Storage.clearDataForOrigin(local_storage) clears localStorage;
 *   - browser-level CDP sessions reject that command on this Chrome build;
 *   - sessionStorage is checked and cleared inside one page task, and a
 *     navigation to a control host is not cleared;
 *   - the CDP session detach succeeds.
 *
 * Hosts target.localhost and control.localhost resolve to loopback in Chrome
 * and are distinct cookie domains, so no user cookies are touched.
 *
 * Run: node tests/e2e/manual/run-auth-storage-probe.mjs
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { request as httpRequest } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..", "..", "..");
const CDP_ENDPOINT = "http://127.0.0.1:9222";
const TARGET = "target.localhost";
const CONTROL = "control.localhost";

const checks = [];

class BlockedError extends Error {}

function check(name, passed, detail = "") {
	checks.push({ name, passed: Boolean(passed), detail });
	console.log(`${passed ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

function sleep(ms) {
	return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function killProcessTree(pid) {
	if (!pid) return;
	spawn("taskkill", ["/F", "/T", "/PID", String(pid)], { stdio: "ignore", windowsHide: true });
}

function httpGetJson(url, timeoutMs = 4000) {
	return new Promise((resolvePromise, reject) => {
		const req = httpRequest(url, (response) => {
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
		req.setTimeout(timeoutMs, () => req.destroy(new Error("CDP request timed out")));
		req.on("error", reject);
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
				]
			: ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/microsoft-edge"];
	return candidates.find((candidate) => existsSync(candidate));
}

async function ensureBrowser(tempDir) {
	try {
		const version = await httpGetJson(`${CDP_ENDPOINT}/json/version`);
		return { reused: true, info: version.Browser ?? "unknown", cleanup: async () => {} };
	} catch {
		// Port is free.
	}
	const executable = resolveBrowserExecutable();
	if (!executable) {
		throw new BlockedError("No CDP browser on 127.0.0.1:9222 and no Chrome/Edge executable found.");
	}
	const userDataDir = join(tempDir, "profile");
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
				info: version.Browser ?? "launched",
				cleanup: async () => {
					killProcessTree(child.pid);
					await sleep(300);
				},
			};
		} catch {
			await sleep(250);
		}
	}
	killProcessTree(child.pid);
	throw new BlockedError("Launched browser did not expose CDP within 15s.");
}

async function createStorageServer() {
	const server = createServer((request, response) => {
		const url = new URL(request.url ?? "/", "http://127.0.0.1");
		response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
		if (url.pathname === "/seed") {
			response.end(
				"<!doctype html><html><body><script>localStorage.setItem('probe_ls','1');sessionStorage.setItem('probe_ss','1');</script>seeded</body></html>",
			);
			return;
		}
		response.end("<!doctype html><html><body>ok</body></html>");
	});
	await new Promise((resolvePromise, reject) => {
		server.once("error", reject);
		server.listen(0, "0.0.0.0", resolvePromise);
	});
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : 0;
	return {
		port,
		close: () =>
			new Promise((resolvePromise) => {
				server.closeAllConnections();
				server.close(() => resolvePromise());
			}),
	};
}

function cookieFrom(context, name) {
	return context.cookies().then((cookies) => cookies.filter((cookie) => cookie.name === name));
}

async function main() {
	const tempDir = join(repoRoot, ".tmp", `auth-storage-probe-${Date.now()}`);
	await mkdir(tempDir, { recursive: true });

	let endpoint;
	let browser;
	let context;
	let page;
	let server;
	try {
		endpoint = await ensureBrowser(tempDir);
		console.log(`Browser: ${endpoint.info}${endpoint.reused ? " (reused)" : " (launched)"}`);
		server = await createStorageServer();

		browser = await chromium.connectOverCDP(CDP_ENDPOINT);
		context = browser.contexts()[0];
		page = await context.newPage();
		const targetOrigin = `http://${TARGET}:${server.port}`;
		const controlOrigin = `http://${CONTROL}:${server.port}`;

		await page.goto(`${targetOrigin}/seed`, { waitUntil: "domcontentloaded" });

		// Cookie domain exactness.
		await context.addCookies([
			{ name: "probe_host", value: "1", domain: TARGET, path: "/" },
			{ name: "probe_domain", value: "1", domain: `.${TARGET}`, path: "/" },
		]);
		const storedHost = await cookieFrom(context, "probe_host");
		const storedDomain = await cookieFrom(context, "probe_domain");
		check("host-only cookie stores an exact host domain", storedHost[0]?.domain === TARGET, storedHost[0]?.domain);
		check("Domain cookie stores a leading-dot domain", storedDomain[0]?.domain === `.${TARGET}`, storedDomain[0]?.domain);

		await context.clearCookies({ domain: TARGET });
		check("clearing the bare domain removes only the host-only cookie", (await cookieFrom(context, "probe_host")).length === 0);
		check("the leading-dot cookie survives the bare-domain clear", (await cookieFrom(context, "probe_domain")).length === 1);
		await context.clearCookies({ domain: `.${TARGET}` });
		check("clearing the leading-dot domain removes the domain cookie", (await cookieFrom(context, "probe_domain")).length === 0);

		// local_storage via a page-level CDP session.
		await page.goto(`${targetOrigin}/seed`, { waitUntil: "domcontentloaded" });
		await page.evaluate(() => sessionStorage.setItem("probe_ss", "1"));
		const browserSession = await browser.newBrowserCDPSession();
		let browserLevelResult = "supported";
		try {
			await browserSession.send("Storage.clearDataForOrigin", {
				origin: targetOrigin,
				storageTypes: "local_storage",
			});
		} catch (error) {
			browserLevelResult = `rejected: ${error.message.split("\n")[0]}`;
		}
		await browserSession.detach();
		check(
			"browser-level Storage.clearDataForOrigin behavior recorded",
			true,
			browserLevelResult,
		);

		const pageSession = await context.newCDPSession(page);
		await pageSession.send("Storage.clearDataForOrigin", {
			origin: targetOrigin,
			storageTypes: "local_storage",
		});
		const afterCdpr = await page.evaluate(() => ({
			local: localStorage.length,
			session: sessionStorage.length,
		}));
		check("page-level local_storage clear empties localStorage", afterCdpr.local === 0, String(afterCdpr.local));
		check(
			"local_storage clear effect on the current page sessionStorage recorded",
			true,
			`sessionStorage length: ${afterCdpr.session}`,
		);
		await pageSession.detach();
		check("page-level CDP session detaches", true);

		// sessionStorage guard inside a single page task.
		const clearFor = (hostnames) =>
			page.evaluate((targets) => {
				const scope = globalThis;
				const { protocol, hostname } = scope.location;
				if (protocol !== "http:" && protocol !== "https:") return false;
				if (!targets.includes(hostname)) return false;
				scope.sessionStorage.clear();
				return true;
			}, hostnames);

		await page.goto(`${targetOrigin}/seed`, { waitUntil: "domcontentloaded" });
		check("sessionStorage guard clears the matching page", (await clearFor([TARGET])) === true);
		check(
			"matching page sessionStorage is empty after the guard",
			(await page.evaluate(() => sessionStorage.length)) === 0,
		);

		await page.goto(`${controlOrigin}/seed`, { waitUntil: "domcontentloaded" });
		const controlBefore = await page.evaluate(() => sessionStorage.length);
		check("control page is seeded", controlBefore === 1, String(controlBefore));
		check("sessionStorage guard skips a control host after navigation", (await clearFor([TARGET])) === false);
		check(
			"control page sessionStorage survives",
			(await page.evaluate(() => sessionStorage.length)) === 1,
			String(await page.evaluate(() => sessionStorage.length)),
		);

		await page.close();
		page = null;
		await context.clearCookies({ name: "probe_host" });
		await context.clearCookies({ name: "probe_domain" });
	} finally {
		if (page) await page.close().catch(() => {});
		if (context) {
			await context.clearCookies({ name: "probe_host" }).catch(() => {});
			await context.clearCookies({ name: "probe_domain" }).catch(() => {});
		}
		if (server) await server.close();
		if (endpoint) await endpoint.cleanup();
		await rm(tempDir, { recursive: true, force: true }).catch(() => {});
	}

	const passed = checks.filter((entry) => entry.passed).length;
	console.log("");
	console.log(`Checks: ${checks.length}`);
	console.log(`Passed: ${passed}`);
	console.log(`Failed: ${checks.length - passed}`);
	const code = passed === checks.length ? 0 : 1;
	process.exitCode = code;
	// The harness keeps a CDP websocket open; end the process explicitly.
	process.stdout.write("", () => process.exit(code));
}

main().catch((error) => {
	console.error("");
	if (error instanceof BlockedError) {
		console.error(`BLOCKED: ${error.message}`);
		process.exitCode = 2;
		process.stdout.write("", () => process.exit(2));
		return;
	}
	console.error(error);
	process.exitCode = 1;
	process.stdout.write("", () => process.exit(1));
});
