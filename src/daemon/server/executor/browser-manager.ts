import { type Browser, chromium, type Page } from "playwright-core";
import { DAEMON_LIMITS } from "../config/limits.js";
import { logEvent } from "../observability/logger.js";

/**
 * Marker URL for idle pages owned by WebSculpt.
 * Using a distinct fragment on `about:blank` lets a new daemon safely adopt
 * leftover idle tabs after an ungraceful restart without touching user tabs,
 * and lets `acquirePage` detect if the user navigated an idle tab elsewhere.
 */
export const POOLED_PAGE_URL = "about:blank#websculpt";

const PAGE_LIVENESS_TIMEOUT_MS = 2000;
const DEFAULT_CDP_URL = "http://127.0.0.1:9222";

/** Options for {@link createBrowserManager}. */
export interface BrowserManagerOptions {
	/** CDP endpoint to connect to. Defaults to `http://127.0.0.1:9222`. */
	cdpUrl?: string;
	/** Establishes a CDP connection. Defaults to `chromium.connectOverCDP`. */
	connectOverCDP?: (endpointUrl: string) => Promise<Browser>;
}

/** Options controlling stale-connection retry behavior. */
export interface WithBrowserOptions {
	/** Returns false to suppress the one stale-connection retry. */
	shouldRetry?: () => boolean;
}

/** Owns the browser connection and page pool for one daemon server. */
export interface BrowserManager {
	/** Returns the active browser, establishing a CDP connection when needed. */
	getBrowser(): Promise<Browser>;
	/** Reports whether a cached browser is currently connected without connecting. */
	isConnected(): boolean;
	/** Reports whether no CDP connection has succeeded yet. */
	isLazy(): boolean;
	/** Returns the open page count for the connected browser, or 0 when unavailable. */
	getOpenPageCount(): number;
	/** Acquires an idle or new page for command execution. */
	acquirePage(): Promise<Page>;
	/** Resets and returns a page to the pool after command execution. */
	releasePage(page: Page): Promise<void>;
	/**
	 * Runs a function with an active browser, reconnecting once when the cached
	 * connection turns out to be stale.
	 */
	withBrowser<T>(fn: (browser: Browser) => Promise<T>, options?: WithBrowserOptions): Promise<T>;
	/** Closes pooled and unowned idle WebSculpt pages. */
	drainPagePool(): Promise<void>;
	/** Closes the cached browser connection and clears the page pool. */
	closeBrowser(): Promise<void>;
}

/**
 * Creates an isolated browser connection and page pool.
 *
 * @param options Optional CDP endpoint and connector overrides.
 */
export function createBrowserManager(options: BrowserManagerOptions = {}): BrowserManager {
	const cdpUrl = options.cdpUrl ?? DEFAULT_CDP_URL;
	const connectOverCDP =
		options.connectOverCDP ?? ((endpointUrl: string): Promise<Browser> => chromium.connectOverCDP(endpointUrl));

	let cachedBrowser: Browser | null = null;
	let connectingPromise: Promise<Browser> | null = null;
	let hasEverConnected = false;
	const pagePool: Page[] = [];
	const inUsePages = new Set<Page>();

	function pruneClosedInUsePages(): void {
		for (const page of inUsePages) {
			if (page.isClosed()) {
				inUsePages.delete(page);
			}
		}
	}

	async function isPageAlive(page: Page): Promise<boolean> {
		if (page.isClosed()) {
			return false;
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			// Observe rejections on evaluate so a late TargetClosedError after timeout
			// cannot surface as an unhandledRejection.
			const evalPromise = page.evaluate(() => true).catch(() => false);
			const timeoutPromise = new Promise<boolean>((resolve) => {
				timer = setTimeout(() => resolve(false), PAGE_LIVENESS_TIMEOUT_MS);
			});
			const alive = await Promise.race([evalPromise, timeoutPromise]);
			return alive === true && !page.isClosed();
		} finally {
			if (timer !== undefined) {
				clearTimeout(timer);
			}
		}
	}

	/**
	 * Claims an idle candidate synchronously, verifies liveness, and closes it on
	 * failure. Returns true when the page is claimed and ready for use.
	 */
	async function tryClaimIdlePage(
		page: Page,
		discardReason: "unresponsive" | "adopted_unresponsive",
		discarded: Set<Page>,
	): Promise<boolean> {
		// Claim synchronously before awaiting liveness so concurrent acquires or
		// drainPagePool cannot touch the same tab.
		inUsePages.add(page);
		if (await isPageAlive(page)) {
			return true;
		}
		discarded.add(page);
		await page.close().catch(() => {});
		inUsePages.delete(page);
		logEvent("WARN", "page_discarded", {
			reason: discardReason,
			pool_size: pagePool.length,
			open_pages: getOpenPageCount(),
		});
		return false;
	}

	/**
	 * Returns an active Browser connected over Chrome DevTools Protocol.
	 * Connections are lazily established and cached for reuse.
	 *
	 * Concurrent callers share a single connection attempt via `connectingPromise`,
	 * preventing multiple overlapping CDP connection attempts from spawning
	 * redundant browser windows or dialogs.
	 */
	async function getBrowser(): Promise<Browser> {
		if (cachedBrowser?.isConnected()) {
			return cachedBrowser;
		}
		cachedBrowser = null;

		if (!connectingPromise) {
			connectingPromise = (async (): Promise<Browser> => {
				try {
					const browser = await connectOverCDP(cdpUrl);
					cachedBrowser = browser;
					hasEverConnected = true;
					logEvent("INFO", "browser_connect");
					return browser;
				} catch {
					const error = new Error(
						"No active browser CDP session found.\n\n" +
							"Follow these steps to establish a connection:\n\n" +
							"1. Ensure Chrome or Edge is running.\n\n" +
							"2. Enable remote debugging in your browser:\n" +
							"   - Open a new tab\n" +
							"   - Go to: chrome://inspect/#remote-debugging\n" +
							'   - Check "Allow this browser instance to be remotely debugged"\n' +
							"   - Leave the browser open\n\n" +
							"3. Try the command again.",
					);
					(error as Error & { code: string }).code = "BROWSER_ATTACH_REQUIRED";
					throw error;
				}
			})();
		}

		const promise = connectingPromise;
		try {
			return await promise;
		} finally {
			if (connectingPromise === promise) {
				connectingPromise = null;
			}
		}
	}

	function isConnected(): boolean {
		return cachedBrowser?.isConnected() ?? false;
	}

	function isLazy(): boolean {
		return !hasEverConnected;
	}

	function getOpenPageCount(): number {
		if (!cachedBrowser?.isConnected()) return 0;
		try {
			return cachedBrowser.contexts().reduce((sum, ctx) => sum + ctx.pages().length, 0);
		} catch {
			return 0;
		}
	}

	/**
	 * Acquires a page for command execution.
	 * Reuses a pooled page when available, adopts an idle WebSculpt-marked tab
	 * left in the browser context (e.g. after a daemon restart), or creates a new one.
	 */
	async function acquirePage(): Promise<Page> {
		const browser = cachedBrowser;
		if (!browser?.isConnected()) {
			throw new Error("Browser is not connected");
		}

		const context = browser.contexts()[0];
		if (!context) {
			throw new Error("Browser has no default context available");
		}

		pruneClosedInUsePages();

		const discarded = new Set<Page>();

		while (pagePool.length > 0) {
			const page = pagePool.pop();
			if (!page || page.isClosed()) {
				continue;
			}
			if (page.url() !== POOLED_PAGE_URL) {
				// The user navigated this idle tab elsewhere; drop it without hijacking.
				logEvent("INFO", "page_discarded", { reason: "url_changed", pool_size: pagePool.length });
				continue;
			}
			if (await tryClaimIdlePage(page, "unresponsive", discarded)) {
				logEvent("DEBUG", "page_reused", { pool_size: pagePool.length, in_use: inUsePages.size });
				return page;
			}
		}

		const pooledSet = new Set(pagePool);
		for (const candidate of context.pages()) {
			if (
				candidate.isClosed() ||
				inUsePages.has(candidate) ||
				pooledSet.has(candidate) ||
				discarded.has(candidate)
			) {
				continue;
			}
			if (candidate.url() !== POOLED_PAGE_URL) {
				continue;
			}
			if (await tryClaimIdlePage(candidate, "adopted_unresponsive", discarded)) {
				logEvent("INFO", "page_adopted", { in_use: inUsePages.size, open_pages: getOpenPageCount() });
				return candidate;
			}
		}

		const page = await context.newPage();
		inUsePages.add(page);
		logEvent("INFO", "page_created", {
			pool_size: pagePool.length,
			in_use: inUsePages.size,
			open_pages: getOpenPageCount(),
		});
		return page;
	}

	/**
	 * Releases a page back to the pool after command execution.
	 * The page is navigated to {@link POOLED_PAGE_URL} to clear renderer state and
	 * mark it as an idle WebSculpt tab. If the pool is at capacity, the page is
	 * closed instead.
	 */
	async function releasePage(page: Page): Promise<void> {
		if (page.isClosed()) {
			inUsePages.delete(page);
			return;
		}

		try {
			await page.goto(POOLED_PAGE_URL, { timeout: 5000 });
		} catch {
			await page.close().catch(() => {});
			inUsePages.delete(page);
			logEvent("WARN", "page_discarded", { reason: "release_reset_failed", pool_size: pagePool.length });
			return;
		}

		if (pagePool.length < DAEMON_LIMITS.maxConcurrentSessions) {
			pagePool.push(page);
			inUsePages.delete(page);
		} else {
			await page.close().catch(() => {});
			inUsePages.delete(page);
		}
	}

	/**
	 * Closes all pooled pages (including any unowned idle WebSculpt-marked tabs in
	 * the default context) and empties the pool.
	 */
	async function drainPagePool(): Promise<void> {
		pruneClosedInUsePages();
		const pages = pagePool.splice(0, pagePool.length);
		const toClose = new Set<Page>();

		for (const page of pages) {
			// Skip tabs the user navigated away from POOLED_PAGE_URL so drain never closes user tabs.
			if (!page.isClosed() && page.url() === POOLED_PAGE_URL) {
				toClose.add(page);
			}
		}

		if (cachedBrowser?.isConnected()) {
			const context = cachedBrowser.contexts()[0];
			if (context) {
				for (const candidate of context.pages()) {
					if (!candidate.isClosed() && !inUsePages.has(candidate) && candidate.url() === POOLED_PAGE_URL) {
						toClose.add(candidate);
					}
				}
			}
		}

		// Claim synchronously before awaiting close so concurrent acquirePage calls
		// cannot adopt a tab that is already being drained.
		for (const page of toClose) {
			inUsePages.add(page);
		}

		await Promise.all(
			[...toClose].map(async (page) => {
				try {
					if (!page.isClosed()) {
						await page.close().catch(() => {});
					}
				} finally {
					inUsePages.delete(page);
				}
			}),
		);
	}

	async function closeBrowser(): Promise<void> {
		await drainPagePool();
		inUsePages.clear();
		if (cachedBrowser) {
			await cachedBrowser.close().catch(() => {});
			logEvent("WARN", "browser_disconnect");
			cachedBrowser = null;
		}
	}

	async function withBrowser<T>(
		fn: (browser: Browser) => Promise<T>,
		withOptions: WithBrowserOptions = {},
	): Promise<T> {
		let browser: Browser;
		try {
			browser = await getBrowser();
			return await fn(browser);
		} catch (err) {
			const code = (err as Error & { code?: string }).code;
			const message = (err as Error).message ?? "";

			// Do not retry on CDP attach failures; the browser simply isn't available.
			if (code === "BROWSER_ATTACH_REQUIRED") {
				throw err;
			}

			const errName = (err as Error).name;
			const errCode = (err as Error & { code?: string }).code;

			// Detect stale connection errors and retry once.
			if (
				errName === "TargetClosedError" ||
				errCode === "ECONNRESET" ||
				errCode === "ECONNREFUSED" ||
				errCode === "EPIPE" ||
				message.includes("Browser has been closed") ||
				message.includes("Session closed") ||
				message.includes("Target closed")
			) {
				// A closed page or target can report errors whose message contains
				// "Session closed" or "Target closed" even though the Browser CDP
				// connection is still alive. Reconnecting the whole browser in that
				// case discards the cached connection and forces a new CDP attach,
				// which can re-trigger browser authorization dialogs. Only reconnect
				// when the browser connection itself is actually gone.
				if (cachedBrowser?.isConnected()) {
					throw err;
				}

				if (withOptions.shouldRetry && !withOptions.shouldRetry()) {
					throw err;
				}

				await closeBrowser();
				browser = await getBrowser();
				return await fn(browser);
			}
			throw err;
		}
	}

	return {
		getBrowser,
		isConnected,
		isLazy,
		getOpenPageCount,
		acquirePage,
		releasePage,
		withBrowser,
		drainPagePool,
		closeBrowser,
	};
}
