import { describe, expect, it } from "vitest";
import { createSecretRedactor, REDACTED_VALUE, redactCommandError } from "../../../../src/infra/secrets/redaction.js";
import { secretNotFound } from "../../../../src/infra/secrets/types.js";

function createRegisteredRedactor(...values: string[]) {
	const redactor = createSecretRedactor();
	for (const value of values) {
		redactor.register(value);
	}
	return redactor;
}

describe("createSecretRedactor redactText", () => {
	it("replaces registered secrets exactly", () => {
		const redactor = createRegisteredRedactor("hunter2", "123456");

		expect(redactor.redactText("password=hunter2 totp=123456")).toBe(
			`password=${REDACTED_VALUE} totp=${REDACTED_VALUE}`,
		);
		expect(redactor.redactText("no secrets here")).toBe("no secrets here");
	});

	it("does not register empty values", () => {
		const redactor = createRegisteredRedactor("");

		expect(redactor.redactText("unchanged text")).toBe("unchanged text");
	});

	it("replaces longer secrets first so shorter prefixes do not corrupt them", () => {
		const redactor = createRegisteredRedactor("abc", "abcdef");

		expect(redactor.redactText("abcdef")).toBe(REDACTED_VALUE);
	});

	it("keeps replacement scopes independent between redactors", () => {
		const first = createRegisteredRedactor("hunter2");
		const second = createSecretRedactor();

		expect(first.redactText("hunter2")).toBe(REDACTED_VALUE);
		expect(second.redactText("hunter2")).toBe("hunter2");
	});
});

describe("createSecretRedactor redactValue", () => {
	it("masks registered values inside arrays and nested objects", () => {
		const redactor = createRegisteredRedactor("hunter2");

		const data = {
			username: "alice",
			password: "hunter2",
			totp: "123456",
			note: "seen hunter2 in logs",
			nested: { list: ["safe", { detail: "hunter2" }] },
			count: 3,
			flag: true,
			missing: null,
		};

		expect(redactor.redactValue(data)).toEqual({
			username: "alice",
			password: REDACTED_VALUE,
			totp: REDACTED_VALUE,
			note: `seen ${REDACTED_VALUE} in logs`,
			nested: { list: ["safe", { detail: REDACTED_VALUE }] },
			count: 3,
			flag: true,
			missing: null,
		});
	});

	it("masks password and totp keys even when their values were never registered", () => {
		const redactor = createSecretRedactor();

		expect(redactor.redactValue({ username: "alice", password: "unregistered-pw", totp: "654321" })).toEqual({
			username: "alice",
			password: REDACTED_VALUE,
			totp: REDACTED_VALUE,
		});
		expect(redactor.redactValue(["plain", "array"])).toEqual(["plain", "array"]);
	});

	it("masks sensitive keys with non-string values and leaves non-plain objects untouched", () => {
		const redactor = createRegisteredRedactor("hunter2");
		const date = new Date("2026-01-01T00:00:00Z");

		expect(redactor.redactValue({ password: 42, totp: 654321 })).toEqual({
			password: REDACTED_VALUE,
			totp: REDACTED_VALUE,
		});
		expect(redactor.redactValue({ totp: null })).toEqual({ totp: null });
		expect(redactor.redactValue(date)).toBe(date);
	});
});

describe("redactCommandError", () => {
	it("redacts the message and nested custom properties while preserving the error name", () => {
		const redactor = createRegisteredRedactor("hunter2");
		const error = new Error("login failed for hunter2") as Error & Record<string, unknown>;
		error.detail = "hunter2 rejected";
		error.payload = { password: "hunter2", note: "hunter2" };
		error.code = "SECRET_NOT_FOUND";

		const redacted = redactCommandError(error, redactor) as Error & Record<string, unknown>;

		expect(redacted).not.toBe(error);
		expect(redacted.message).toBe(`login failed for ${REDACTED_VALUE}`);
		expect(redacted.detail).toBe(`${REDACTED_VALUE} rejected`);
		expect(redacted.payload).toEqual({ password: REDACTED_VALUE, note: REDACTED_VALUE });
		expect(redacted.name).toBe("Error");
		expect(redacted.code).toBe("SECRET_NOT_FOUND");
	});

	it("keeps SecretError code, domain, and field metadata", () => {
		const redactor = createRegisteredRedactor("hunter2");
		const error = secretNotFound("record missing", { domain: "github", field: "username" });
		const errorWithName = redactCommandError(error, redactor) as Error & {
			code?: string;
			domain?: string;
			field?: string;
		};

		expect(errorWithName.name).toBe("SecretError");
		expect(errorWithName.code).toBe("SECRET_NOT_FOUND");
		expect(errorWithName.domain).toBe("github");
		expect(errorWithName.field).toBe("username");
	});

	it("wraps non-Error thrown values and redacts their text", () => {
		const redactor = createRegisteredRedactor("hunter2");

		const redacted = redactCommandError("token hunter2 leaked", redactor);

		expect(redacted).toBeInstanceOf(Error);
		expect(redacted.message).toBe(`token ${REDACTED_VALUE} leaked`);
	});
});
