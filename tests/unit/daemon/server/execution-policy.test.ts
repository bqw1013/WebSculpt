import { describe, expect, it } from "vitest";
import { resolveBrowserExecutionPolicy } from "../../../../src/daemon/server/executor/execution-policy.js";

describe("resolveBrowserExecutionPolicy", () => {
	it("closes the page and serializes same-domain login commands", () => {
		expect(resolveBrowserExecutionPolicy({ domain: "example.com", action: "login" })).toEqual({
			pageDisposition: "close",
			serializationKey: "login:example.com",
		});
	});

	it("uses distinct serialization keys for different domains", () => {
		const first = resolveBrowserExecutionPolicy({ domain: "a.example", action: "login" });
		const second = resolveBrowserExecutionPolicy({ domain: "b.example", action: "login" });

		expect(first.serializationKey).not.toBe(second.serializationKey);
	});

	it("pools pages for non-login commands without a serialization key", () => {
		const policy = resolveBrowserExecutionPolicy({ domain: "example.com", action: "feed" });

		expect(policy).toEqual({ pageDisposition: "pool" });
		expect(policy.serializationKey).toBeUndefined();
	});
});
