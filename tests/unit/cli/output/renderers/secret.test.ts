import { describe, expect, it, vi } from "vitest";
import {
	formatSecretDeclarationLines,
	isSecretCheckFailure,
	isSecretCheckSuccess,
	isSecretListResult,
	renderSecretCheckFailure,
	renderSecretCheckSuccess,
	renderSecretList,
} from "../../../../../src/cli/output/renderers/secret.js";
import type {
	MetaCommandResult,
	SecretCheckFailure,
	SecretCheckSuccess,
	SecretListResult,
} from "../../../../../src/cli/output/types.js";
import type { SecretsDeclaration } from "../../../../../src/types/index.js";

describe("formatSecretDeclarationLines", () => {
	it("renders required before optional and empty groups as a dash", () => {
		expect(formatSecretDeclarationLines({ required: ["username"], optional: [] })).toEqual([
			"  required: username",
			"  optional: -",
		]);
	});

	it("renders non-array groups as a dash and drops non-string entries", () => {
		const malformed = { required: "password", optional: ["totp", 42] } as unknown as SecretsDeclaration;

		expect(formatSecretDeclarationLines(malformed)).toEqual(["  required: -", "  optional: totp"]);
	});
});

describe("isSecretListResult", () => {
	it("matches a secret list result", () => {
		const result: MetaCommandResult = { success: true, backend: "keepassxc", entries: [] };
		expect(isSecretListResult(result)).toBe(true);
	});

	it("rejects a secret check success", () => {
		const result: MetaCommandResult = { success: true, backend: "keepassxc", results: [] };
		expect(isSecretListResult(result)).toBe(false);
	});

	it("rejects a generic error", () => {
		const result: MetaCommandResult = { success: false, error: { code: "ERR", message: "fail" } };
		expect(isSecretListResult(result)).toBe(false);
	});
});

describe("renderSecretList", () => {
	it("renders one line per domain with field names", () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const result: SecretListResult = {
			success: true,
			backend: "keepassxc",
			entries: [
				{ domain: "github", fields: ["username", "password", "totp"] },
				{ domain: "reddit", fields: ["username", "password"] },
			],
		};

		renderSecretList(result);

		expect(logSpy).toHaveBeenNthCalledWith(1, "github: username, password, totp");
		expect(logSpy).toHaveBeenNthCalledWith(2, "reddit: username, password");
		logSpy.mockRestore();
	});

	it("renders an explicit message for an empty list", () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		renderSecretList({ success: true, backend: "keepassxc", entries: [] });

		expect(logSpy).toHaveBeenCalledWith("No credential entries found in the configured KeePassXC database.");
		logSpy.mockRestore();
	});
});

describe("isSecretCheckSuccess", () => {
	it("matches a passing secret check", () => {
		const result: MetaCommandResult = {
			success: true,
			backend: "keepassxc",
			results: [{ domain: "github", status: "ok" }],
		};
		expect(isSecretCheckSuccess(result)).toBe(true);
	});

	it("rejects a secret list result", () => {
		const result: MetaCommandResult = { success: true, backend: "keepassxc", entries: [] };
		expect(isSecretCheckSuccess(result)).toBe(false);
	});
});

describe("renderSecretCheckSuccess", () => {
	it("renders the backend readiness and per-domain status", () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const result: SecretCheckSuccess = {
			success: true,
			backend: "keepassxc",
			results: [
				{ domain: "github", status: "ok" },
				{ domain: "reddit", status: "ok" },
			],
		};

		renderSecretCheckSuccess(result);

		expect(logSpy).toHaveBeenNthCalledWith(1, "backend: keepassxc (ready)");
		expect(logSpy).toHaveBeenNthCalledWith(2, "  github: ok");
		expect(logSpy).toHaveBeenNthCalledWith(3, "  reddit: ok");
		logSpy.mockRestore();
	});
});

describe("isSecretCheckFailure", () => {
	it("matches a check failure with per-domain results", () => {
		const result: MetaCommandResult = {
			success: false,
			backend: "keepassxc",
			error: { code: "SECRET_NOT_FOUND", message: "missing" },
			results: [{ domain: "reddit", status: "missing" }],
		};
		expect(isSecretCheckFailure(result)).toBe(true);
	});

	it("rejects a generic error without results", () => {
		const result: MetaCommandResult = { success: false, error: { code: "ERR", message: "fail" } };
		expect(isSecretCheckFailure(result)).toBe(false);
	});

	it("rejects a command import failure", () => {
		const result: MetaCommandResult = {
			success: false,
			error: { code: "IMPORT_ERROR", message: "fail" },
			results: [{ command: "notes/save", status: "skipped" }],
		};
		expect(isSecretCheckFailure(result)).toBe(false);
	});
});

describe("renderSecretCheckFailure", () => {
	it("renders the error and missing fields before successful domains", () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const result: SecretCheckFailure = {
			success: false,
			backend: "keepassxc",
			error: { code: "SECRET_NOT_FOUND", message: "Missing required credentials for 1 domain: reddit" },
			results: [
				{ domain: "github", status: "ok" },
				{ domain: "reddit", status: "missing", code: "SECRET_NOT_FOUND", missing: ["username", "password"] },
			],
		};

		renderSecretCheckFailure(result);

		expect(logSpy).toHaveBeenNthCalledWith(1, "SECRET_NOT_FOUND: Missing required credentials for 1 domain: reddit");
		expect(logSpy).toHaveBeenNthCalledWith(2, "  github: ok");
		expect(logSpy).toHaveBeenNthCalledWith(3, "  reddit: missing (username, password)");
		logSpy.mockRestore();
	});

	it("omits the field list when a missing record has no required fields", () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const result: SecretCheckFailure = {
			success: false,
			backend: "keepassxc",
			error: { code: "SECRET_NOT_FOUND", message: "Missing required credentials for 1 domain: github" },
			results: [{ domain: "github", status: "missing", code: "SECRET_NOT_FOUND" }],
		};

		renderSecretCheckFailure(result);

		expect(logSpy).toHaveBeenNthCalledWith(2, "  github: missing");
		logSpy.mockRestore();
	});
});
