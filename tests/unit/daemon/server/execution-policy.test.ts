import { describe, expect, it } from "vitest";
import { resolveBrowserExecutionPolicy } from "../../../../src/daemon/server/executor/execution-policy.js";

describe("resolveBrowserExecutionPolicy", () => {
	it("closes the page and serializes same-domain login commands", () => {
		expect(resolveBrowserExecutionPolicy({ domain: "example.com", action: "login" })).toEqual({
			pageDisposition: "close",
			serializationKey: "auth-write:example.com",
		});
	});

	it("gives login and logout the same serialization key", () => {
		const login = resolveBrowserExecutionPolicy({ domain: "example.com", action: "login" });
		const logout = resolveBrowserExecutionPolicy({ domain: "example.com", action: "logout" });

		expect(logout).toEqual(login);
	});

	it("closes the page for logout commands", () => {
		expect(resolveBrowserExecutionPolicy({ domain: "example.com", action: "logout" }).pageDisposition).toBe("close");
	});

	it("uses distinct serialization keys for different domains", () => {
		const first = resolveBrowserExecutionPolicy({ domain: "a.example", action: "login" });
		const second = resolveBrowserExecutionPolicy({ domain: "b.example", action: "logout" });

		expect(first.serializationKey).not.toBe(second.serializationKey);
	});

	it("pools pages for non-auth commands without a serialization key", () => {
		const policy = resolveBrowserExecutionPolicy({ domain: "example.com", action: "feed" });

		expect(policy).toEqual({ pageDisposition: "pool" });
		expect(policy.serializationKey).toBeUndefined();
	});
});
