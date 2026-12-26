import type { Browser, BrowserContext, Page } from "playwright-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

const playwrightMocks = vi.hoisted(() => ({
	connectOverCDP: vi.fn<(endpointUrl: string) => Promise<Browser>>(),
}));

vi.mock("playwright-core", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	return {
		...actual,
		chromium: {
			...(actual.chromium as Record<string, unknown>),
			connectOverCDP: playwrightMocks.connectOverCDP,
		},
	};
});

vi.mock("../../../../src/daemon/server/config/limits.js", () => ({
	DAEMON_LIMITS: {
		commandTimeoutSec: 20 * 60,
		maxConcurrentSessions: 3,
		maxTotalPages: 50,
		memoryWarningMB: 400,
		memoryLimitMB: 600,
		memoryEmergencyMB: 1000,
		memoryLimitConsecutiveSamples: 2,
		restartAfterExecutions: 2000,
	},
}));

import { DAEMON_LIMITS } from "../../../../src/daemon/server/config/limits.js";
import {
	type BrowserManager,
	createBrowserManager,
	POOLED_PAGE_URL,
} from "../../../../src/daemon/server/executor/browser-manager.js";

function createFakePage(initialUrl = "about:blank"): Page {
	let currentUrl = initialUrl;
	let closed = false;
	const page = {
		goto: vi.fn(async (url: string) => {
			currentUrl = url;
		}),
		close: vi.fn(async () => {
			closed = true;
		}),
		isClosed: vi.fn(() => closed),
		url: vi.fn(() => currentUrl),
		evaluate: vi.fn(async () => true),
	};
	return page as unknown as Page;
}

function createFakeContext(existingPages: Page[] = []): BrowserContext {
	const pages = [...existingPages];
	const context = {
		newPage: vi.fn(async () => {
			const page = createFakePage();
			pages.push(page);
			return page;
		}),
		pages: vi.fn(() => pages),
	};
	return context as unknown as BrowserContext;
}

function createFakeBrowser(contexts: BrowserContext[] = []): Browser {
	const browser = {
		close: vi.fn(async () => {}),
		isConnected: vi.fn(() => true),
		contexts: vi.fn(() => contexts),
	};
	return browser as unknown as Browser;
}

function createManagerWithBrowser(browser: Browser) {
	const connectOverCDP = vi.fn<(endpointUrl: string) => Promise<Browser>>().mockResolvedValue(browser);
	return {
		connectOverCDP,
		manager: createBrowserManager({ connectOverCDP }),
	};
}

function createConnectedManager(pages: Page[] = []) {
	const context = createFakeContext(pages);
	const browser = createFakeBrowser([context]);
	return { context, browser, ...createManagerWithBrowser(browser) };
}

describe("browser connection lifecycle", () => {
	it("connects through the default CDP endpoint with the injected connector", async () => {
		const browser = createFakeBrowser();
		const { manager, connectOverCDP } = createManagerWithBrowser(browser);

		await expect(manager.getBrowser()).resolves.toBe(browser);
		expect(connectOverCDP).toHaveBeenCalledTimes(1);
		expect(connectOverCDP).toHaveBeenCalledWith("http://127.0.0.1:9222");
	});

	it("forwards a custom CDP endpoint to the injected connector", async () => {
		const browser = createFakeBrowser();
		const connectOverCDP = vi.fn<(endpointUrl: string) => Promise<Browser>>().mockResolvedValue(browser);
		const manager = createBrowserManager({ cdpUrl: "http://127.0.0.1:9333", connectOverCDP });

		await expect(manager.getBrowser()).resolves.toBe(browser);
		expect(connectOverCDP).toHaveBeenCalledTimes(1);
		expect(connectOverCDP).toHaveBeenCalledWith("http://127.0.0.1:9333");
	});

	it("allows a new connection attempt after CDP attach fails", async () => {
		const browser = createFakeBrowser();
		const connectOverCDP = vi
			.fn<(endpointUrl: string) => Promise<Browser>>()
			.mockRejectedValueOnce(new Error("attach denied"))
			.mockResolvedValueOnce(browser);
		const manager = createBrowserManager({ connectOverCDP });

		await expect(manager.getBrowser()).rejects.toMatchObject({ code: "BROWSER_ATTACH_REQUIRED" });
		await expect(manager.getBrowser()).resolves.toBe(browser);

		expect(connectOverCDP).toHaveBeenCalledTimes(2);
	});

	it("shares one CDP connection attempt across concurrent callers", async () => {
		const browser = createFakeBrowser();
		let resolveConnection: ((value: Browser) => void) | undefined;
		const connectOverCDP = vi.fn<(endpointUrl: string) => Promise<Browser>>().mockReturnValue(
			new Promise<Browser>((resolve) => {
				resolveConnection = resolve;
			}),
		);
		const manager = createBrowserManager({ connectOverCDP });

		const first = manager.getBrowser();
		const second = manager.getBrowser();
		expect(connectOverCDP).toHaveBeenCalledTimes(1);

		resolveConnection?.(browser);
		await expect(Promise.all([first, second])).resolves.toEqual([browser, browser]);
	});

	it("isolates connections and page pools across manager instances", async () => {
		const first = createConnectedManager();
		const second = createConnectedManager();

		await first.manager.getBrowser();
		expect(first.manager.isLazy()).toBe(false);
		expect(second.manager.isLazy()).toBe(true);
		expect(second.connectOverCDP).not.toHaveBeenCalled();

		const firstPage = await first.manager.acquirePage();
		await second.manager.getBrowser();
		const secondPage = await second.manager.acquirePage();

		expect(first.context.newPage).toHaveBeenCalledTimes(1);
		expect(second.context.newPage).toHaveBeenCalledTimes(1);
		expect(secondPage).not.toBe(firstPage);

		await first.manager.closeBrowser();
		expect(first.browser.close).toHaveBeenCalledTimes(1);
		expect(second.browser.close).not.toHaveBeenCalled();
		expect(second.manager.isConnected()).toBe(true);
	});

	it("keeps isLazy false after closing a browser that has connected", async () => {
		const browser = createFakeBrowser();
		const { manager, connectOverCDP } = createManagerWithBrowser(browser);

		expect(manager.isLazy()).toBe(true);
		expect(manager.isConnected()).toBe(false);

		await manager.getBrowser();
		expect(manager.isLazy()).toBe(false);
		expect(manager.isConnected()).toBe(true);

		await manager.closeBrowser();
		expect(manager.isConnected()).toBe(false);
		expect(manager.isLazy()).toBe(false);
		expect(connectOverCDP).toHaveBeenCalledTimes(1);
	});

	it("reports open pages only while connected", async () => {
		const firstPage = createFakePage();
		const secondPage = createFakePage();
		const { manager } = createConnectedManager([firstPage, secondPage]);

		expect(manager.getOpenPageCount()).toBe(0);

		await manager.getBrowser();
		expect(manager.getOpenPageCount()).toBe(2);

		await manager.closeBrowser();
		expect(manager.getOpenPageCount()).toBe(0);
	});
});

describe("default chromium connector", () => {
	beforeEach(() => {
		playwrightMocks.connectOverCDP.mockReset();
	});

	it("connects through chromium.connectOverCDP when no connector is injected", async () => {
		const browser = createFakeBrowser();
		playwrightMocks.connectOverCDP.mockResolvedValueOnce(browser);
		const manager = createBrowserManager();

		await expect(manager.getBrowser()).resolves.toBe(browser);
		expect(playwrightMocks.connectOverCDP).toHaveBeenCalledTimes(1);
		expect(playwrightMocks.connectOverCDP).toHaveBeenCalledWith("http://127.0.0.1:9222");
		expect(manager.isConnected()).toBe(true);
		await manager.closeBrowser();
	});

	it("forwards a custom CDP endpoint to chromium.connectOverCDP when no connector is injected", async () => {
		const browser = createFakeBrowser();
		playwrightMocks.connectOverCDP.mockResolvedValueOnce(browser);
		const manager = createBrowserManager({ cdpUrl: "http://127.0.0.1:9444" });

		await expect(manager.getBrowser()).resolves.toBe(browser);
		expect(playwrightMocks.connectOverCDP).toHaveBeenCalledTimes(1);
		expect(playwrightMocks.connectOverCDP).toHaveBeenCalledWith("http://127.0.0.1:9444");
		await manager.closeBrowser();
	});
});

describe("withBrowser stale connection detection", () => {
	it("retries on TargetClosedError when the browser connection is dead", async () => {
		const browser1 = createFakeBrowser();
		const browser2 = createFakeBrowser();
		let browser1Connected = true;
		vi.mocked(browser1.isConnected).mockImplementation(() => browser1Connected);

		let connectionCount = 0;
		const connectOverCDP = vi.fn<(endpointUrl: string) => Promise<Browser>>().mockImplementation(async () => {
			connectionCount += 1;
			return connectionCount === 1 ? browser1 : browser2;
		});
		const manager = createBrowserManager({ connectOverCDP });

		const error = new Error("Target closed");
		error.name = "TargetClosedError";

		let fnCallCount = 0;
		const result = await manager.withBrowser(async () => {
			fnCallCount += 1;
			if (fnCallCount === 1) {
				browser1Connected = false;
				throw error;
			}
			return "success";
		});

		expect(result).toBe("success");
		expect(fnCallCount).toBe(2);
		expect(connectOverCDP).toHaveBeenCalledTimes(2);
	});

	it("does not reconnect on page-level TargetClosedError when the browser is still alive", async () => {
		const browser = createFakeBrowser();
		const { manager, connectOverCDP } = createManagerWithBrowser(browser);

		const error = new Error("page.waitForSelector: Target closed");
		error.name = "TargetClosedError";

		await expect(
			manager.withBrowser(async () => {
				throw error;
			}),
		).rejects.toBe(error);

		expect(connectOverCDP).toHaveBeenCalledTimes(1);
	});

	it("retries on ECONNRESET when the browser connection is dead", async () => {
		const browser1 = createFakeBrowser();
		const browser2 = createFakeBrowser();
		let browser1Connected = true;
		vi.mocked(browser1.isConnected).mockImplementation(() => browser1Connected);

		let connectionCount = 0;
		const connectOverCDP = vi.fn<(endpointUrl: string) => Promise<Browser>>().mockImplementation(async () => {
			connectionCount += 1;
			return connectionCount === 1 ? browser1 : browser2;
		});
		const manager = createBrowserManager({ connectOverCDP });

		const error = new Error("Connection reset") as Error & { code: string };
		error.code = "ECONNRESET";

		let fnCallCount = 0;
		const result = await manager.withBrowser(async () => {
			fnCallCount += 1;
			if (fnCallCount === 1) {
				browser1Connected = false;
				throw error;
			}
			return "success";
		});

		expect(result).toBe("success");
		expect(fnCallCount).toBe(2);
		expect(connectOverCDP).toHaveBeenCalledTimes(2);
	});

	it("does not retry on BROWSER_ATTACH_REQUIRED", async () => {
		const browser = createFakeBrowser();
		const { manager, connectOverCDP } = createManagerWithBrowser(browser);
		const error = new Error("No active browser CDP session found.") as Error & { code: string };
		error.code = "BROWSER_ATTACH_REQUIRED";

		await expect(
			manager.withBrowser(async () => {
				throw error;
			}),
		).rejects.toBe(error);

		expect(connectOverCDP).toHaveBeenCalledTimes(1);
	});

	it("does not retry on WebSocket business errors", async () => {
		const browser = createFakeBrowser();
		const { manager, connectOverCDP } = createManagerWithBrowser(browser);
		const error = new Error("WebSocket connection to API failed");

		await expect(
			manager.withBrowser(async () => {
				throw error;
			}),
		).rejects.toBe(error);

		expect(connectOverCDP).toHaveBeenCalledTimes(1);
	});
});

describe("page pool", () => {
	it("acquirePage creates a new page when pool is empty", async () => {
		const { context, manager } = createConnectedManager();

		await manager.getBrowser();
		const page = await manager.acquirePage();
		expect(context.newPage).toHaveBeenCalledTimes(1);
		expect(page).toBeDefined();
	});

	it("acquirePage reuses a released page without a redundant navigation", async () => {
		const { context, manager } = createConnectedManager();

		await manager.getBrowser();
		const page = await manager.acquirePage();
		await manager.releasePage(page);
		vi.mocked(page.goto).mockClear();

		const reused = await manager.acquirePage();

		expect(context.newPage).toHaveBeenCalledTimes(1);
		expect(reused).toBe(page);
		expect(page.goto).not.toHaveBeenCalled();
	});

	it("acquirePage skips a pooled page navigated away by the user without closing it", async () => {
		const { context, manager } = createConnectedManager();

		await manager.getBrowser();
		const page = await manager.acquirePage();
		await manager.releasePage(page);
		vi.mocked(page.url).mockReturnValue("https://example.com");

		const fresh = await manager.acquirePage();

		expect(fresh).not.toBe(page);
		expect(page.close).not.toHaveBeenCalled();
		expect(context.newPage).toHaveBeenCalledTimes(2);
	});

	it("acquirePage discards closed pages", async () => {
		const { context, manager } = createConnectedManager();

		await manager.getBrowser();
		const page = await manager.acquirePage();
		vi.mocked(page.isClosed).mockReturnValue(true);
		await manager.releasePage(page);

		await manager.acquirePage();
		expect(context.newPage).toHaveBeenCalledTimes(2);
	});

	it("acquirePage discards unresponsive pooled pages and creates a new one", async () => {
		const { context, manager } = createConnectedManager();

		await manager.getBrowser();
		const page = await manager.acquirePage();
		await manager.releasePage(page);
		vi.mocked(page.evaluate).mockRejectedValueOnce(new Error("Target crashed"));
		vi.mocked(page.close).mockRejectedValueOnce(new Error("Close failed"));

		const replacement = await manager.acquirePage();
		expect(replacement).not.toBe(page);
		expect(page.close).toHaveBeenCalled();
		expect(context.newPage).toHaveBeenCalledTimes(2);
	});

	it("acquirePage adopts idle WebSculpt-marked tabs from context.pages and ignores other tabs", async () => {
		const userBlank = createFakePage("about:blank");
		const userSite = createFakePage("https://example.com");
		const orphanPooled = createFakePage(POOLED_PAGE_URL);
		const { context, manager } = createConnectedManager([userBlank, userSite, orphanPooled]);

		await manager.getBrowser();
		const acquired = await manager.acquirePage();

		expect(acquired).toBe(orphanPooled);
		expect(context.newPage).not.toHaveBeenCalled();
	});

	it("concurrent acquirePage calls do not adopt the same idle tab twice", async () => {
		const orphanPooled = createFakePage(POOLED_PAGE_URL);
		let resolveAlive: ((value: boolean) => void) | undefined;
		vi.mocked(orphanPooled.evaluate).mockReturnValue(
			new Promise<boolean>((resolve) => {
				resolveAlive = resolve;
			}),
		);
		const { context, manager } = createConnectedManager([orphanPooled]);

		await manager.getBrowser();
		const first = manager.acquirePage();
		const second = manager.acquirePage();
		resolveAlive?.(true);

		const [p1, p2] = await Promise.all([first, second]);
		expect(p1).toBe(orphanPooled);
		expect(p2).not.toBe(orphanPooled);
		expect(context.newPage).toHaveBeenCalledTimes(1);
	});

	it("releasePage navigates to POOLED_PAGE_URL before returning to pool", async () => {
		const { manager } = createConnectedManager();

		await manager.getBrowser();
		const page = await manager.acquirePage();
		await manager.releasePage(page);

		expect(page.goto).toHaveBeenCalledWith(POOLED_PAGE_URL, { timeout: 5000 });
	});

	it("releasePage closes page if navigation to POOLED_PAGE_URL fails", async () => {
		const { context, manager } = createConnectedManager();

		await manager.getBrowser();
		const page = await manager.acquirePage();
		vi.mocked(page.goto).mockRejectedValueOnce(new Error("Navigation failed"));
		await manager.releasePage(page);

		expect(page.close).toHaveBeenCalled();
		await manager.acquirePage();
		expect(context.newPage).toHaveBeenCalledTimes(2);
	});

	it("releasePage closes page when pool is at capacity", async () => {
		const { context, manager } = createConnectedManager();

		await manager.getBrowser();
		// Fill the pool to capacity by holding pages before releasing them,
		// so that each acquire creates a distinct page.
		const pages: Page[] = [];
		for (let i = 0; i < DAEMON_LIMITS.maxConcurrentSessions; i++) {
			pages.push(await manager.acquirePage());
		}
		for (const page of pages) {
			await manager.releasePage(page);
		}
		expect(context.newPage).toHaveBeenCalledTimes(DAEMON_LIMITS.maxConcurrentSessions);

		// Acquire a page from the pool (reduces pool size by 1) and return it,
		// bringing the pool back to capacity.
		const pooled = await manager.acquirePage();
		await manager.releasePage(pooled);

		// Releasing an extra page when the pool is already full should close it.
		const extra = createFakePage();
		await manager.releasePage(extra);

		expect(extra.close).toHaveBeenCalled();
	});

	it("drainPagePool closes pooled and orphaned WebSculpt pages without closing active or user pages", async () => {
		const userPage = createFakePage("about:blank");
		const orphanPage = createFakePage(POOLED_PAGE_URL);
		const contextPages: Page[] = [userPage];
		const context = createFakeContext(contextPages);
		vi.mocked(context.pages).mockImplementation(() => contextPages);
		vi.mocked(context.newPage).mockImplementation(async () => {
			const page = createFakePage();
			contextPages.push(page);
			return page;
		});
		const { manager } = createManagerWithBrowser(createFakeBrowser([context]));

		await manager.getBrowser();
		const activePage = await manager.acquirePage();
		const pooledPage = await manager.acquirePage();
		await manager.releasePage(pooledPage);
		// Simulate an unowned idle WebSculpt tab present in the browser context.
		contextPages.push(orphanPage);

		await manager.drainPagePool();

		expect(pooledPage.close).toHaveBeenCalled();
		expect(orphanPage.close).toHaveBeenCalled();
		expect(activePage.close).not.toHaveBeenCalled();
		expect(userPage.close).not.toHaveBeenCalled();
	});

	it("drainPagePool does not close a pooled page navigated away by the user", async () => {
		const { manager } = createConnectedManager();

		await manager.getBrowser();
		const page = await manager.acquirePage();
		await manager.releasePage(page);
		vi.mocked(page.url).mockReturnValue("https://example.com");

		await manager.drainPagePool();

		expect(page.close).not.toHaveBeenCalled();
	});

	it("acquirePage does not adopt a page currently being closed by drainPagePool", async () => {
		const orphanPage = createFakePage(POOLED_PAGE_URL);
		let finishClose: (() => void) | undefined;
		vi.mocked(orphanPage.close).mockImplementation(
			() =>
				new Promise<void>((resolve) => {
					finishClose = () => {
						vi.mocked(orphanPage.isClosed).mockReturnValue(true);
						resolve();
					};
				}),
		);
		const { context, manager } = createConnectedManager([orphanPage]);

		await manager.getBrowser();
		const draining = manager.drainPagePool();
		const acquired = await manager.acquirePage();
		finishClose?.();
		await draining;

		expect(acquired).not.toBe(orphanPage);
		expect(context.newPage).toHaveBeenCalledTimes(1);
	});

	it("closeBrowser drains the pool", async () => {
		const { browser, manager } = createConnectedManager();

		await manager.getBrowser();
		const page = await manager.acquirePage();
		await manager.releasePage(page);

		await manager.closeBrowser();
		expect(page.close).toHaveBeenCalled();
		expect(browser.close).toHaveBeenCalled();
	});

	it("releasePage handles already-closed pages gracefully", async () => {
		const manager: BrowserManager = createBrowserManager();
		const page = createFakePage();
		vi.mocked(page.isClosed).mockReturnValue(true);
		await manager.releasePage(page);
		expect(page.goto).not.toHaveBeenCalled();
		expect(page.close).not.toHaveBeenCalled();
	});
});
