import type { Browser, CDPSession, Page } from "playwright-core";
import { describe, expect, it, vi } from "vitest";
import {
	createClearDomainStorage,
	parseDomainStorageTargets,
	resolveLocalStorageOrigins,
} from "../../../../src/daemon/server/executor/domain-storage.js";

interface SetupOptions {
	url?: string;
	clearCookies?: () => Promise<void>;
	session?: Partial<CDPSession>;
}

function setup(options: SetupOptions = {}) {
	const clearCookies = vi.fn(options.clearCookies ?? (async () => {}));
	const send = vi.fn(options.session?.send ?? (async () => {}));
	const detach = vi.fn(options.session?.detach ?? (async () => {}));
	const browser = {} as Browser;
	const context = { clearCookies, browser: () => browser, newCDPSession: vi.fn() };
	const page = {
		url: () => options.url ?? "https://github.com/profile",
		context: () => context,
		evaluate: vi.fn(),
	} as unknown as Page;
	const session = { send, detach } as unknown as CDPSession;
	const clear = createClearDomainStorage({ page, createCdpSession: async () => session });
	return { page, clear, clearCookies, send, detach };
}

describe("parseDomainStorageTargets", () => {
	it("accepts bare hostnames and one leading dot", () => {
		expect(parseDomainStorageTargets(["github.com", ".github.com", "localhost"])).toEqual([
			{ cookieDomain: "github.com", hostname: "github.com" },
			{ cookieDomain: ".github.com", hostname: "github.com" },
			{ cookieDomain: "localhost", hostname: "localhost" },
		]);
	});

	it("normalizes case and keeps the leading dot on the cookie domain", () => {
		const [target] = parseDomainStorageTargets([".Share.Example.COM"]);

		expect(target).toEqual({ cookieDomain: ".share.example.com", hostname: "share.example.com" });
	});

	it.each([
		[[]],
		[[""]],
		[["https://github.com"]],
		[["github.com:443"]],
		[["github.com/path"]],
		[["github.com?query"]],
		[["github.com#fragment"]],
		[["github.com/"]],
		[["..github.com"]],
		[["github..com"]],
		[["github .com"]],
	])("rejects invalid input %j", (domains) => {
		expect(() => parseDomainStorageTargets(domains)).toThrow(/Invalid storage domain|non-empty array/);
	});

	it("rejects non-array input", () => {
		expect(() => parseDomainStorageTargets(null)).toThrow(/non-empty array/);
		expect(() => parseDomainStorageTargets("github.com")).toThrow(/non-empty array/);
	});
});

describe("resolveLocalStorageOrigins", () => {
	it("uses the canonical HTTPS origin and deduplicates leading-dot variants", () => {
		const page = { url: () => "https://control.example/" } as unknown as Page;
		const targets = parseDomainStorageTargets(["github.com", ".github.com"]);

		expect(resolveLocalStorageOrigins(page, targets)).toEqual(["https://github.com"]);
	});

	it("adds the current page origin when its hostname matches exactly", () => {
		const page = { url: () => "http://github.com:8443/settings" } as unknown as Page;
		const targets = parseDomainStorageTargets(["github.com"]);

		expect(resolveLocalStorageOrigins(page, targets)).toEqual(["https://github.com", "http://github.com:8443"]);
	});

	it("ignores a current page on another hostname", () => {
		const page = { url: () => "https://evil.example/" } as unknown as Page;
		const targets = parseDomainStorageTargets(["github.com"]);

		expect(resolveLocalStorageOrigins(page, targets)).toEqual(["https://github.com"]);
	});

	it("ignores a current page with a non-HTTP protocol", () => {
		const page = { url: () => "file:///tmp/page.html" } as unknown as Page;
		const targets = parseDomainStorageTargets(["github.com"]);

		expect(resolveLocalStorageOrigins(page, targets)).toEqual(["https://github.com"]);
	});

	it("does not treat a subdomain as an exact hostname match", () => {
		const page = { url: () => "https://www.github.com/" } as unknown as Page;
		const targets = parseDomainStorageTargets(["github.com"]);

		expect(resolveLocalStorageOrigins(page, targets)).toEqual(["https://github.com"]);
	});
});

describe("createClearDomainStorage", () => {
	it("clears each Cookie domain exactly without merging leading dots", async () => {
		const { clear, clearCookies } = setup();

		await clear(["github.com", ".github.com"]);

		expect(clearCookies).toHaveBeenCalledTimes(2);
		expect(clearCookies).toHaveBeenNthCalledWith(1, { domain: "github.com" });
		expect(clearCookies).toHaveBeenNthCalledWith(2, { domain: ".github.com" });
	});

	it("matches mixed-case input against the lowercase Cookie domain", async () => {
		const { clear, clearCookies } = setup();

		await clear(["GitHub.com"]);

		expect(clearCookies).toHaveBeenCalledWith({ domain: "github.com" });
	});

	it("clears only local_storage on each resolved origin", async () => {
		const { clear, send, detach } = setup({ url: "http://github.com:8443/x" });

		await clear(["github.com"]);

		expect(send.mock.calls).toEqual([
			["Storage.clearDataForOrigin", { origin: "https://github.com", storageTypes: "local_storage" }],
			["Storage.clearDataForOrigin", { origin: "http://github.com:8443", storageTypes: "local_storage" }],
		]);
		expect(JSON.stringify(send.mock.calls)).not.toContain('"all"');
		expect(detach).toHaveBeenCalledTimes(1);
	});

	it("checks and clears sessionStorage in one page task when the hostname matches", async () => {
		const { clear, page } = setup();
		const scope = globalThis as unknown as Record<string, unknown>;
		const cleared = vi.fn();
		vi.mocked(page.evaluate).mockImplementation(async (fn: unknown, arg: unknown) => {
			scope.location = { protocol: "https:", hostname: "github.com" };
			scope.sessionStorage = { clear: cleared };
			try {
				(fn as (value: unknown) => void)(arg);
			} finally {
				Reflect.deleteProperty(scope, "location");
				Reflect.deleteProperty(scope, "sessionStorage");
			}
		});

		await clear(["github.com"]);

		expect(cleared).toHaveBeenCalledTimes(1);
		expect(page.evaluate).toHaveBeenCalledWith(expect.any(Function), ["github.com"]);
	});

	it("does not clear sessionStorage after the page navigates to a control site", async () => {
		const { clear, page } = setup();
		const scope = globalThis as unknown as Record<string, unknown>;
		const cleared = vi.fn();
		vi.mocked(page.evaluate).mockImplementation(async (fn: unknown, arg: unknown) => {
			scope.location = { protocol: "https:", hostname: "control.example" };
			scope.sessionStorage = { clear: cleared };
			try {
				(fn as (value: unknown) => void)(arg);
			} finally {
				Reflect.deleteProperty(scope, "location");
				Reflect.deleteProperty(scope, "sessionStorage");
			}
		});

		await clear(["github.com"]);

		expect(cleared).not.toHaveBeenCalled();
	});

	it("does not clear sessionStorage on a non-HTTP page", async () => {
		const { clear, page } = setup();
		const scope = globalThis as unknown as Record<string, unknown>;
		const cleared = vi.fn();
		vi.mocked(page.evaluate).mockImplementation(async (fn: unknown, arg: unknown) => {
			scope.location = { protocol: "about:", hostname: "github.com" };
			scope.sessionStorage = { clear: cleared };
			try {
				(fn as (value: unknown) => void)(arg);
			} finally {
				Reflect.deleteProperty(scope, "location");
				Reflect.deleteProperty(scope, "sessionStorage");
			}
		});

		await clear(["github.com"]);

		expect(cleared).not.toHaveBeenCalled();
	});

	it("rejects invalid targets before touching cookies or storage", async () => {
		const { clear, clearCookies, send } = setup();

		await expect(clear(["https://github.com"])).rejects.toMatchObject({ code: "COMMAND_EXECUTION_ERROR" });
		expect(clearCookies).not.toHaveBeenCalled();
		expect(send).not.toHaveBeenCalled();
	});

	it("propagates a cookie failure without starting CDP or page work", async () => {
		const { clear, send, page } = setup({
			clearCookies: async () => {
				throw new Error("cookie clear failed");
			},
		});

		await expect(clear(["github.com"])).rejects.toThrow("cookie clear failed");
		expect(send).not.toHaveBeenCalled();
		expect(page.evaluate).not.toHaveBeenCalled();
	});

	it("detaches the CDP session when a storage clear fails", async () => {
		const { clear, detach } = setup({
			session: {
				send: async () => {
					throw new Error("cdp failed");
				},
			},
		});

		await expect(clear(["github.com"])).rejects.toThrow("cdp failed");
		expect(detach).toHaveBeenCalledTimes(1);
	});

	it("keeps the clear successful when detaching the CDP session fails", async () => {
		const { clear, detach } = setup({
			session: {
				detach: async () => {
					throw new Error("detach failed");
				},
			},
		});

		await expect(clear(["github.com"])).resolves.toBeUndefined();
		expect(detach).toHaveBeenCalledTimes(1);
	});

	it("propagates a page evaluate failure", async () => {
		const { clear, page } = setup();
		vi.mocked(page.evaluate).mockRejectedValue(new Error("page closed"));

		await expect(clear(["github.com"])).rejects.toThrow("page closed");
	});
});
