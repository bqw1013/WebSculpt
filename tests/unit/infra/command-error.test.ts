import { describe, expect, it } from "vitest";
import {
	commandErrorFromPayload,
	createCommandError,
	normalizeCommandError,
} from "../../../src/infra/command-error.js";
import { secretNotFound } from "../../../src/infra/secrets/types.js";

describe("normalizeCommandError", () => {
	it("keeps code and message for a generic error", () => {
		const error = createCommandError("SOMETHING_FAILED", "it failed");

		expect(normalizeCommandError(error)).toEqual({ code: "SOMETHING_FAILED", message: "it failed" });
	});

	it("strips custom properties that are not allowlisted for the code", () => {
		const error = new Error("boom") as Error & Record<string, unknown>;
		error.code = "SOMETHING_FAILED";
		error.domain = "github";
		error.field = "password";
		error.stackTrace = "internal detail";

		expect(normalizeCommandError(error)).toEqual({ code: "SOMETHING_FAILED", message: "boom" });
	});

	it("preserves domain and field for SECRET_NOT_FOUND", () => {
		expect(normalizeCommandError(secretNotFound("record missing", { domain: "github", field: "username" }))).toEqual({
			code: "SECRET_NOT_FOUND",
			message: "record missing",
			domain: "github",
			field: "username",
		});
	});

	it("drops extension fields for SECRETS_UNAVAILABLE", () => {
		const error = createCommandError("SECRETS_UNAVAILABLE", "vault unavailable", {
			domain: "github",
			field: "password",
		});

		expect(normalizeCommandError(error)).toEqual({ code: "SECRETS_UNAVAILABLE", message: "vault unavailable" });
	});

	it("drops SECRET_NOT_FOUND extension fields that are not strings", () => {
		const error = new Error("record missing") as Error & Record<string, unknown>;
		error.code = "SECRET_NOT_FOUND";
		error.domain = 42;
		error.field = null;

		expect(normalizeCommandError(error)).toEqual({ code: "SECRET_NOT_FOUND", message: "record missing" });
	});

	it("falls back to COMMAND_EXECUTION_ERROR when no string code is present", () => {
		expect(normalizeCommandError(new Error("plain failure"))).toEqual({
			code: "COMMAND_EXECUTION_ERROR",
			message: "plain failure",
		});

		const nonStringCode = new Error("numeric code") as Error & Record<string, unknown>;
		nonStringCode.code = 42;
		expect(normalizeCommandError(nonStringCode)).toEqual({
			code: "COMMAND_EXECUTION_ERROR",
			message: "numeric code",
		});
	});

	it("converts non-Error thrown values into a message", () => {
		expect(normalizeCommandError("string failure")).toEqual({
			code: "COMMAND_EXECUTION_ERROR",
			message: "string failure",
		});
	});
});

describe("createCommandError", () => {
	it("attaches only the extension fields that are provided", () => {
		const withExtension = createCommandError("SECRET_NOT_FOUND", "missing", { domain: "github" });
		expect(withExtension).toBeInstanceOf(Error);
		expect(withExtension.code).toBe("SECRET_NOT_FOUND");
		expect(withExtension.domain).toBe("github");
		expect(withExtension.field).toBeUndefined();

		const withoutExtension = createCommandError("SOMETHING_FAILED", "failed");
		expect(withoutExtension.code).toBe("SOMETHING_FAILED");
		expect(withoutExtension.domain).toBeUndefined();
		expect(withoutExtension.field).toBeUndefined();
	});
});

describe("MANUAL_LOGIN_REQUIRED extensions", () => {
	it("keeps a known loginUrl and reason", () => {
		const error = createCommandError("MANUAL_LOGIN_REQUIRED", "scan to sign in", {
			loginUrl: "https://example.com/login",
			reason: "timeout",
		});

		expect(normalizeCommandError(error)).toEqual({
			code: "MANUAL_LOGIN_REQUIRED",
			message: "scan to sign in",
			loginUrl: "https://example.com/login",
			reason: "timeout",
		});
	});

	it("accepts every documented reason", () => {
		for (const reason of ["timeout", "aborted", "page_closed"] as const) {
			const error = createCommandError("MANUAL_LOGIN_REQUIRED", "pending", { reason });
			expect(normalizeCommandError(error).reason).toBe(reason);
		}
	});

	it("drops an invalid reason and unknown properties", () => {
		const error = new Error("pending") as Error & Record<string, unknown>;
		error.code = "MANUAL_LOGIN_REQUIRED";
		error.reason = "failed";
		error.loginUrl = "https://example.com/login";
		error.secret = "leak";

		expect(normalizeCommandError(error)).toEqual({
			code: "MANUAL_LOGIN_REQUIRED",
			message: "pending",
			loginUrl: "https://example.com/login",
		});
	});

	it("drops non-string loginUrl values", () => {
		const error = new Error("pending") as Error & Record<string, unknown>;
		error.code = "MANUAL_LOGIN_REQUIRED";
		error.loginUrl = 42;

		expect(normalizeCommandError(error)).toEqual({ code: "MANUAL_LOGIN_REQUIRED", message: "pending" });
	});
});

describe("commandErrorFromPayload", () => {
	it("restores allowlisted fields from a normalized payload", () => {
		const restored = commandErrorFromPayload({
			code: "MANUAL_LOGIN_REQUIRED",
			message: "scan to sign in",
			loginUrl: "https://example.com/login",
			reason: "aborted",
		});

		expect(restored).toMatchObject({
			code: "MANUAL_LOGIN_REQUIRED",
			message: "scan to sign in",
			loginUrl: "https://example.com/login",
			reason: "aborted",
		});
		expect(normalizeCommandError(restored)).toEqual({
			code: "MANUAL_LOGIN_REQUIRED",
			message: "scan to sign in",
			loginUrl: "https://example.com/login",
			reason: "aborted",
		});
	});

	it("restores secret location fields", () => {
		const restored = commandErrorFromPayload({
			code: "SECRET_NOT_FOUND",
			message: "missing",
			domain: "github",
			field: "password",
		});

		expect(restored).toMatchObject({ domain: "github", field: "password" });
	});
});
