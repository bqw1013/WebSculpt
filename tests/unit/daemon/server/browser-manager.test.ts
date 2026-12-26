import { type Browser, type BrowserContext, chromium, type Page } from "playwright-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../../src/daemon/server/config/limits.js", () => ({
	DAEMON_LIMITS: {
		commandTimeoutSec: 20 * 60,
		maxConcurrentSessions: 3,
		maxTotalPages: 50,
		memoryWarningMB: 400,
		memoryLimitMB: 600,
		memoryEmergencyMB: 1000,
		restartAfterExecutions: 2000,
	},
}));

import { DAEMON_LIMITS } from "../../../../src/daemon/server/config/limits.js";
import {
	acquirePage,
	closeBrowser,
	drainPagePool,
	getBrowser,
	POOLED_PAGE_URL,
	releasePage,
	withBrowser,
} from "../../../../src/daemon/server/executor/browser-manager.js";

vi.mock("playwright-core", () => ({
	chromium: {
		connectOverCDP: vi.fn(),
	},
}));

function mockPage(initialUrl = "about:blank"): Page {
	let currentUrl = initialUrl;
	let closed = false;
	return {
		goto: vi.fn().mockImplementation(async (url: string) => {
			currentUrl = url;
		}),
		close: vi.fn().mockImplementation(async () => {
			closed = true;
		}),
		isClosed: vi.fn().mockImplementation(() => closed),
		url: vi.fn().mockImplementation(() => currentUrl),
		evaluate: vi.fn().mockResolvedValue(true),
	} as unknown as Page;
}

function mockContext(existingPages: Page[] = []): BrowserContext {
	const pages = [...existingPages];
	return {
		newPage: vi.fn().mockImplementation(async () => {
			const page = mockPage();
			pages.push(page);
			return page;
		}),
		pages: vi.fn().mockImplementation(() => pages),
	} as unknown as BrowserContext;
}

function mockBrowser(contexts: BrowserContext[] = []): Browser {
	return {
		close: vi.fn().mockResolvedValue(undefined),
		isConnected: vi.fn().mockReturnValue(true),
		contexts: vi.fn().mockReturnValue(contexts),
	} as unknown as Browser;
}

describe("browser connection lifecycle", () => {
	beforeEach(async () => {
		vi.clearAllMocks();
		await closeBrowser();
	});

	it("allows a new connection attempt after CDP attach fails", async () => {
		const browser = mockBrowser();
		vi.mocked(chromium.connectOverCDP)
			.mockRejectedValueOnce(new Error("attach denied"))
			.mockResolvedValueOnce(browser);

		await expect(getBrowser()).rejects.toMatchObject({ code: "BROWSER_ATTACH_REQUIRED" });
		await expect(getBrowser()).resolves.toBe(browser);

		expect(chromium.connectOverCDP).toHaveBeenCalledTimes(2);
	});

	it("shares one CDP connection attempt across concurrent callers", async () => {
		const browser = mockBrowser();
		let resolveConnection: ((value: Browser) => void) | undefined;
		vi.mocked(chromium.connectOverCDP).mockReturnValue(
			new Promise<Browser>((resolve) => {
				resolveConnection = resolve;
			}),
		);

		const first = getBrowser();
		const second = getBrowser();
		expect(chromium.connectOverCDP).toHaveBeenCalledTimes(1);

		resolveConnection?.(browser);
		await expect(Promise.all([first, second])).resolves.toEqual([browser, browser]);
	});
});

describe("withBrowser stale connection detection", () => {
	beforeEach(async () => {
		vi.clearAllMocks();
		await closeBrowser();
	});

	it("retries on TargetClosedError when the browser connection is dead", async () => {
		const browser1 = mockBrowser();
		const browser2 = mockBrowser();
		let browser1Connected = true;
		vi.mocked(browser1.isConnected).mockImplementation(() => browser1Connected);

		let callCount = 0;
		vi.mocked(chromium.connectOverCDP).mockImplementation(async () => {
			callCount++;
			if (callCount === 1) return browser1;
			return browser2;
		});

		const error = new Error("Target closed");
		error.name = "TargetClosedError";

		let fnCallCount = 0;
		const result = await withBrowser(async () => {
			fnCallCount++;
			if (fnCallCount === 1) {
				browser1Connected = false;
				throw error;
			}
			return "success";
		});

		expect(result).toBe("success");
		expect(fnCallCount).toBe(2);
	});

	it("does not reconnect on page-level TargetClosedError when the browser is still alive", async () => {
		const browser = mockBrowser();
		vi.mocked(chromium.connectOverCDP).mockResolvedValue(browser);

		const error = new Error("page.waitForSelector: Target closed");
		error.name = "TargetClosedError";

		await expect(
			withBrowser(async () => {
				throw error;
			}),
		).rejects.toBe(error);

		expect(chromium.connectOverCDP).toHaveBeenCalledTimes(1);
	});

	it("retries on ECONNRESET when the browser connection is dead", async () => {
		const browser1 = mockBrowser();
		const browser2 = mockBrowser();
		let browser1Connected = true;
		vi.mocked(browser1.isConnected).mockImplementation(() => browser1Connected);

		let callCount = 0;
		vi.mocked(chromium.connectOverCDP).mockImplementation(async () => {
			callCount++;
			if (callCount === 1) return browser1;
			return browser2;
		});

		const error = new Error("Connection reset") as Error & { code: string };
		error.code = "ECONNRESET";

		let fnCallCount = 0;
		const result = await withBrowser(async () => {
			fnCallCount++;
			if (fnCallCount === 1) {
				browser1Connected = false;
				throw error;
			}
			return "success";
		});

		expect(result).toBe("success");
		expect(fnCallCount).toBe(2);
	});

	it("does not retry on BROWSER_ATTACH_REQUIRED", async () => {
		const error = new Error("No active browser CDP session found.") as Error & { code: string };
		error.code = "BROWSER_ATTACH_REQUIRED";

		await expect(
			withBrowser(async () => {
				throw error;
			}),
		).rejects.toBe(error);
	});

	it("does not retry on WebSocket business errors", async () => {
		vi.mocked(chromium.connectOverCDP).mockResolvedValue(mockBrowser());

		const error = new Error("WebSocket connection to API failed");

		await expect(
			withBrowser(async () => {
				throw error;
			}),
		).rejects.toBe(error);
	});
});

describe("page pool", () => {
	beforeEach(async () => {
		vi.clearAllMocks();
		await closeBrowser();
	});

	it("acquirePage creates a new page when pool is empty", async () => {
		const ctx = mockContext();
		const browser = mockBrowser([ctx]);
		vi.mocked(chromium.connectOverCDP).mockResolvedValue(browser);

		await getBrowser();
		const page = await acquirePage();
		expect(ctx.newPage).toHaveBeenCalledTimes(1);
		expect(page).toBeDefined();
	});

	it("acquirePage reuses a released page without a redundant navigation", async () => {
		const ctx = mockContext();
		const browser = mockBrowser([ctx]);
		vi.mocked(chromium.connectOverCDP).mockResolvedValue(browser);

		await getBrowser();
		const page = await acquirePage();
		await releasePage(page);
		vi.mocked(page.goto).mockClear();

		const reused = await acquirePage();

		expect(ctx.newPage).toHaveBeenCalledTimes(1);
		expect(reused).toBe(page);
		expect(page.goto).not.toHaveBeenCalled();
	});

	it("acquirePage skips a pooled page navigated away by the user without closing it", async () => {
		const ctx = mockContext();
		const browser = mockBrowser([ctx]);
		vi.mocked(chromium.connectOverCDP).mockResolvedValue(browser);

		await getBrowser();
		const page = await acquirePage();
		await releasePage(page);
		vi.mocked(page.url).mockReturnValue("https://example.com");

		const fresh = await acquirePage();

		expect(fresh).not.toBe(page);
		expect(page.close).not.toHaveBeenCalled();
		expect(ctx.newPage).toHaveBeenCalledTimes(2);
	});

	it("acquirePage discards closed pages", async () => {
		const ctx = mockContext();
		const browser = mockBrowser([ctx]);
		vi.mocked(chromium.connectOverCDP).mockResolvedValue(browser);

		await getBrowser();
		const page = await acquirePage();
		vi.mocked(page.isClosed).mockReturnValue(true);
		await releasePage(page);

		await acquirePage();
		expect(ctx.newPage).toHaveBeenCalledTimes(2);
	});

	it("acquirePage discards unresponsive pooled pages and creates a new one", async () => {
		const ctx = mockContext();
		const browser = mockBrowser([ctx]);
		vi.mocked(chromium.connectOverCDP).mockResolvedValue(browser);

		await getBrowser();
		const page = await acquirePage();
		await releasePage(page);
		vi.mocked(page.evaluate).mockRejectedValueOnce(new Error("Target crashed"));
		vi.mocked(page.close).mockRejectedValueOnce(new Error("Close failed"));

		const replacement = await acquirePage();
		expect(replacement).not.toBe(page);
		expect(page.close).toHaveBeenCalled();
		expect(ctx.newPage).toHaveBeenCalledTimes(2);
	});

	it("acquirePage adopts idle WebSculpt-marked tabs from context.pages and ignores other tabs", async () => {
		const userBlank = mockPage("about:blank");
		const userSite = mockPage("https://example.com");
		const orphanPooled = mockPage(POOLED_PAGE_URL);
		const ctx = mockContext([userBlank, userSite, orphanPooled]);
		const browser = mockBrowser([ctx]);
		vi.mocked(chromium.connectOverCDP).mockResolvedValue(browser);

		await getBrowser();
		const acquired = await acquirePage();

		expect(acquired).toBe(orphanPooled);
		expect(ctx.newPage).not.toHaveBeenCalled();
	});

	it("concurrent acquirePage calls do not adopt the same idle tab twice", async () => {
		const orphanPooled = mockPage(POOLED_PAGE_URL);
		let resolveAlive: ((value: boolean) => void) | undefined;
		vi.mocked(orphanPooled.evaluate).mockReturnValue(
			new Promise<boolean>((resolve) => {
				resolveAlive = resolve;
			}),
		);
		const ctx = mockContext([orphanPooled]);
		const browser = mockBrowser([ctx]);
		vi.mocked(chromium.connectOverCDP).mockResolvedValue(browser);

		await getBrowser();
		const first = acquirePage();
		const second = acquirePage();
		resolveAlive?.(true);

		const [p1, p2] = await Promise.all([first, second]);
		expect(p1).toBe(orphanPooled);
		expect(p2).not.toBe(orphanPooled);
		expect(ctx.newPage).toHaveBeenCalledTimes(1);
	});

	it("releasePage navigates to POOLED_PAGE_URL before returning to pool", async () => {
		const ctx = mockContext();
		const browser = mockBrowser([ctx]);
		vi.mocked(chromium.connectOverCDP).mockResolvedValue(browser);

		await getBrowser();
		const page = await acquirePage();
		await releasePage(page);

		expect(page.goto).toHaveBeenCalledWith(POOLED_PAGE_URL, { timeout: 5000 });
	});

	it("releasePage closes page if navigation to POOLED_PAGE_URL fails", async () => {
		const ctx = mockContext();
		const browser = mockBrowser([ctx]);
		vi.mocked(chromium.connectOverCDP).mockResolvedValue(browser);

		await getBrowser();
		const page = await acquirePage();
		vi.mocked(page.goto).mockRejectedValueOnce(new Error("Navigation failed"));
		await releasePage(page);

		expect(page.close).toHaveBeenCalled();
		await acquirePage();
		expect(ctx.newPage).toHaveBeenCalledTimes(2);
	});

	it("releasePage closes page when pool is at capacity", async () => {
		const ctx = mockContext();
		const browser = mockBrowser([ctx]);
		vi.mocked(chromium.connectOverCDP).mockResolvedValue(browser);

		await getBrowser();
		// Fill the pool to capacity by holding pages before releasing them,
		// so that each acquire creates a distinct page.
		const pages: Page[] = [];
		for (let i = 0; i < DAEMON_LIMITS.maxConcurrentSessions; i++) {
			pages.push(await acquirePage());
		}
		for (const p of pages) {
			await releasePage(p);
		}
		expect(ctx.newPage).toHaveBeenCalledTimes(DAEMON_LIMITS.maxConcurrentSessions);

		// Acquire a page from the pool (reduces pool size by 1) and return it,
		// bringing the pool back to capacity.
		const pooled = await acquirePage();
		await releasePage(pooled);

		// Releasing an extra page when the pool is already full should close it.
		const extra = mockPage();
		await releasePage(extra);

		expect(extra.close).toHaveBeenCalled();
	});

	it("drainPagePool closes pooled and orphaned WebSculpt pages without closing active or user pages", async () => {
		const userPage = mockPage("about:blank");
		const orphanPage = mockPage(POOLED_PAGE_URL);
		const ctxPages: Page[] = [userPage];
		const ctx = mockContext(ctxPages);
		vi.mocked(ctx.pages).mockImplementation(() => ctxPages);
		vi.mocked(ctx.newPage).mockImplementation(async () => {
			const page = mockPage();
			ctxPages.push(page);
			return page;
		});
		const browser = mockBrowser([ctx]);
		vi.mocked(chromium.connectOverCDP).mockResolvedValue(browser);

		await getBrowser();
		const activePage = await acquirePage();
		const pooledPage = await acquirePage();
		await releasePage(pooledPage);
		// Simulate an unowned idle WebSculpt tab present in the browser context.
		ctxPages.push(orphanPage);

		await drainPagePool();

		expect(pooledPage.close).toHaveBeenCalled();
		expect(orphanPage.close).toHaveBeenCalled();
		expect(activePage.close).not.toHaveBeenCalled();
		expect(userPage.close).not.toHaveBeenCalled();
	});

	it("drainPagePool does not close a pooled page navigated away by the user", async () => {
		const ctx = mockContext();
		const browser = mockBrowser([ctx]);
		vi.mocked(chromium.connectOverCDP).mockResolvedValue(browser);

		await getBrowser();
		const page = await acquirePage();
		await releasePage(page);
		vi.mocked(page.url).mockReturnValue("https://example.com");

		await drainPagePool();

		expect(page.close).not.toHaveBeenCalled();
	});

	it("acquirePage does not adopt a page currently being closed by drainPagePool", async () => {
		const orphanPage = mockPage(POOLED_PAGE_URL);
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
		const ctx = mockContext([orphanPage]);
		const browser = mockBrowser([ctx]);
		vi.mocked(chromium.connectOverCDP).mockResolvedValue(browser);

		await getBrowser();
		const draining = drainPagePool();
		const acquired = await acquirePage();
		finishClose?.();
		await draining;

		expect(acquired).not.toBe(orphanPage);
		expect(ctx.newPage).toHaveBeenCalledTimes(1);
	});

	it("closeBrowser drains the pool", async () => {
		const ctx = mockContext();
		const browser = mockBrowser([ctx]);
		vi.mocked(chromium.connectOverCDP).mockResolvedValue(browser);

		await getBrowser();
		const page = await acquirePage();
		await releasePage(page);

		await closeBrowser();
		expect(page.close).toHaveBeenCalled();
		expect(browser.close).toHaveBeenCalled();
	});

	it("releasePage handles already-closed pages gracefully", async () => {
		const page = mockPage();
		vi.mocked(page.isClosed).mockReturnValue(true);
		await releasePage(page);
		expect(page.goto).not.toHaveBeenCalled();
		expect(page.close).not.toHaveBeenCalled();
	});
});
