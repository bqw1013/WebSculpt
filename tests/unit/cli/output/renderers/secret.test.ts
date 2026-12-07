import { describe, expect, it, vi } from "vitest";
import {
	formatSecretDeclarationLines,
	isSecretCheckFailure,
	isSecretCheckSuccess,
	isSecretConfigClearResult,
	isSecretConfigSetResult,
	isSecretConfigShowResult,
	isSecretListResult,
	renderSecretCheckFailure,
	renderSecretCheckSuccess,
	renderSecretConfigClear,
	renderSecretConfigSet,
	renderSecretConfigShow,
	renderSecretList,
} from "../../../../../src/cli/output/renderers/secret.js";
import type {
	MetaCommandResult,
	SecretCheckFailure,
	SecretCheckSuccess,
	SecretConfigClearResult,
	SecretConfigSetResult,
	SecretConfigShowResult,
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

const FULL_CONFIG = {
	backend: "keepassxc",
	unlock: "keyfile",
	database: "/vault/db.kdbx",
	keyfile: "/vault/db.keyx",
	group: "WebSculpt",
	executable: "/usr/bin/keepassxc-cli",
} as const;

describe("secret config show", () => {
	it("matches only show results", () => {
		const show = { success: true, configured: false } satisfies MetaCommandResult;
		const set = { success: true, config: FULL_CONFIG, verified: true } satisfies MetaCommandResult;

		expect(isSecretConfigShowResult(show)).toBe(true);
		expect(isSecretConfigShowResult(set)).toBe(false);
		expect(isSecretConfigShowResult({ success: false, error: { code: "ERR", message: "fail" } })).toBe(false);
	});

	it("renders the saved configuration with optional fields", () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const result: SecretConfigShowResult = { success: true, configured: true, config: FULL_CONFIG };

		renderSecretConfigShow(result);

		expect(logSpy).toHaveBeenNthCalledWith(1, "backend: keepassxc");
		expect(logSpy).toHaveBeenNthCalledWith(2, "unlock: keyfile");
		expect(logSpy).toHaveBeenNthCalledWith(3, "database: /vault/db.kdbx");
		expect(logSpy).toHaveBeenNthCalledWith(4, "keyfile: /vault/db.keyx");
		expect(logSpy).toHaveBeenNthCalledWith(5, "group: WebSculpt");
		expect(logSpy).toHaveBeenNthCalledWith(6, "executable: /usr/bin/keepassxc-cli");
		logSpy.mockRestore();
	});

	it("omits optional fields that are not configured", () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		renderSecretConfigShow({
			success: true,
			configured: true,
			config: { backend: "keepassxc", unlock: "keyfile", database: "/db.kdbx", keyfile: "/db.keyx" },
		});

		expect(logSpy).toHaveBeenCalledTimes(4);
		logSpy.mockRestore();
	});

	it("renders an actionable message when unconfigured", () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		renderSecretConfigShow({ success: true, configured: false });

		expect(logSpy).toHaveBeenNthCalledWith(1, "secrets: not configured");
		expect(logSpy).toHaveBeenNthCalledWith(
			2,
			'Run "websculpt secret config set --database <path> --keyfile <path>" to configure it.',
		);
		logSpy.mockRestore();
	});
});

describe("secret config set", () => {
	it("matches only set results", () => {
		const set = { success: true, config: FULL_CONFIG, verified: true } satisfies MetaCommandResult;
		const show = { success: true, configured: true, config: FULL_CONFIG } satisfies MetaCommandResult;
		const clear = { success: true, cleared: true } satisfies MetaCommandResult;

		expect(isSecretConfigSetResult(set)).toBe(true);
		expect(isSecretConfigSetResult(show)).toBe(false);
		expect(isSecretConfigSetResult(clear)).toBe(false);
	});

	it("renders verification, the detected executable, and the saved configuration", () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const result: SecretConfigSetResult = {
			success: true,
			config: FULL_CONFIG,
			verified: true,
			detectedExecutable: "/detected/keepassxc-cli",
		};

		renderSecretConfigSet(result);

		expect(logSpy).toHaveBeenNthCalledWith(1, "secrets: saved (verified)");
		expect(logSpy).toHaveBeenNthCalledWith(2, "detected executable: /detected/keepassxc-cli");
		expect(logSpy).toHaveBeenNthCalledWith(3, "backend: keepassxc");
		logSpy.mockRestore();
	});

	it("renders an unverified write without a detection line", () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		renderSecretConfigSet({
			success: true,
			config: { backend: "keepassxc", unlock: "keyfile", database: "/db.kdbx", keyfile: "/db.keyx" },
			verified: false,
		});

		expect(logSpy).toHaveBeenNthCalledWith(1, "secrets: saved (verification skipped)");
		expect(logSpy).toHaveBeenNthCalledWith(2, "backend: keepassxc");
		logSpy.mockRestore();
	});
});

describe("secret config clear", () => {
	it("matches only clear results", () => {
		const clear: MetaCommandResult = { success: true, cleared: false };

		expect(isSecretConfigClearResult(clear)).toBe(true);
		expect(isSecretConfigClearResult({ success: true, configured: false })).toBe(false);
	});

	it.each([
		[true, "secrets: cleared"],
		[false, "secrets: nothing to clear"],
	])("renders a cleared state of %s", (cleared, expected) => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const result: SecretConfigClearResult = { success: true, cleared };

		renderSecretConfigClear(result);

		expect(logSpy).toHaveBeenCalledWith(expected);
		logSpy.mockRestore();
	});
});
