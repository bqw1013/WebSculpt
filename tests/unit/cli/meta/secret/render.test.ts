import { afterEach, describe, expect, it, vi } from "vitest";
import {
	renderSecretCheckFailure,
	renderSecretCheckFailureOutcome,
	renderSecretCheckSuccess,
	renderSecretConfigClear,
	renderSecretConfigSet,
	renderSecretConfigShow,
	renderSecretList,
	type SecretCheckFailure,
	type SecretCheckSuccess,
	type SecretConfigClearResult,
	type SecretConfigSetResult,
	type SecretConfigShowResult,
	type SecretListResult,
} from "../../../../../src/cli/meta/secret/render.js";
import type { ValidationErrorResult } from "../../../../../src/cli/output/types.js";

function captureLogLines(render: () => void): string[] {
	const log = vi.spyOn(console, "log").mockImplementation(() => {});
	render();
	return log.mock.calls.map((call) => String(call[0]));
}

const FULL_CONFIG: SecretConfigSetResult["config"] = {
	backend: "keepassxc",
	unlock: "keyfile",
	database: "/vault/db.kdbx",
	keyfile: "/vault/db.keyx",
	group: "WebSculpt",
	executable: "/usr/bin/keepassxc-cli",
};

afterEach(() => {
	vi.restoreAllMocks();
});

describe("renderSecretList", () => {
	it("renders one line per domain with field names", () => {
		const result: SecretListResult = {
			success: true,
			backend: "keepassxc",
			entries: [
				{ domain: "github", fields: ["username", "password", "totp"] },
				{ domain: "reddit", fields: ["username", "password"] },
			],
		};

		expect(captureLogLines(() => renderSecretList(result))).toEqual([
			"github: username, password, totp",
			"reddit: username, password",
		]);
	});

	it("renders an explicit message for an empty list", () => {
		const result: SecretListResult = { success: true, backend: "keepassxc", entries: [] };

		expect(captureLogLines(() => renderSecretList(result))).toEqual([
			"No credential entries found in the configured KeePassXC database.",
		]);
	});
});

describe("renderSecretCheckSuccess", () => {
	it("renders backend readiness and each domain status", () => {
		const result: SecretCheckSuccess = {
			success: true,
			backend: "keepassxc",
			results: [
				{ domain: "github", status: "ok" },
				{ domain: "reddit", status: "ok" },
			],
		};

		expect(captureLogLines(() => renderSecretCheckSuccess(result))).toEqual([
			"backend: keepassxc (ready)",
			"  github: ok",
			"  reddit: ok",
		]);
	});
});

describe("renderSecretCheckFailure", () => {
	it("renders the error and missing fields before successful domains", () => {
		const result: SecretCheckFailure = {
			success: false,
			backend: "keepassxc",
			error: { code: "SECRET_NOT_FOUND", message: "Missing required credentials for 1 domain: reddit" },
			results: [
				{ domain: "github", status: "ok" },
				{ domain: "reddit", status: "missing", code: "SECRET_NOT_FOUND", missing: ["username", "password"] },
			],
		};

		expect(captureLogLines(() => renderSecretCheckFailure(result))).toEqual([
			"SECRET_NOT_FOUND: Missing required credentials for 1 domain: reddit",
			"  github: ok",
			"  reddit: missing (username, password)",
		]);
	});

	it("omits the field list when a missing record has no required fields", () => {
		const result: SecretCheckFailure = {
			success: false,
			backend: "keepassxc",
			error: { code: "SECRET_NOT_FOUND", message: "Missing required credentials for 1 domain: github" },
			results: [{ domain: "github", status: "missing", code: "SECRET_NOT_FOUND" }],
		};

		expect(captureLogLines(() => renderSecretCheckFailure(result))).toEqual([
			"SECRET_NOT_FOUND: Missing required credentials for 1 domain: github",
			"  github: missing",
		]);
	});
});

describe("renderSecretCheckFailureOutcome", () => {
	it("renders a structured failure with per-domain results", () => {
		const result: SecretCheckFailure = {
			success: false,
			backend: "keepassxc",
			error: { code: "SECRET_NOT_FOUND", message: "Missing required credentials for reddit" },
			results: [{ domain: "reddit", status: "missing", code: "SECRET_NOT_FOUND", missing: ["password"] }],
		};

		expect(captureLogLines(() => renderSecretCheckFailureOutcome(result))).toEqual([
			"SECRET_NOT_FOUND: Missing required credentials for reddit",
			"  reddit: missing (password)",
		]);
	});

	it("delegates failures without per-domain results to the shared error renderer", () => {
		const result: ValidationErrorResult = {
			success: false,
			error: {
				code: "VALIDATION_ERROR",
				message: "Secret configuration is invalid",
				details: [{ level: "error", code: "INVALID_BACKEND", message: "Unsupported backend" }],
			},
		};

		expect(captureLogLines(() => renderSecretCheckFailureOutcome(result))).toEqual([
			"VALIDATION_ERROR: Secret configuration is invalid",
			"  [ERROR] INVALID_BACKEND: Unsupported backend",
		]);
	});
});

describe("renderSecretConfigShow", () => {
	it("renders the saved configuration with optional fields", () => {
		const result: SecretConfigShowResult = { success: true, configured: true, config: FULL_CONFIG };

		expect(captureLogLines(() => renderSecretConfigShow(result))).toEqual([
			"backend: keepassxc",
			"unlock: keyfile",
			"database: /vault/db.kdbx",
			"keyfile: /vault/db.keyx",
			"group: WebSculpt",
			"executable: /usr/bin/keepassxc-cli",
		]);
	});

	it("omits optional fields that are not configured", () => {
		const lines = captureLogLines(() =>
			renderSecretConfigShow({
				success: true,
				configured: true,
				config: { backend: "keepassxc", unlock: "keyfile", database: "/db.kdbx", keyfile: "/db.keyx" },
			}),
		);

		expect(lines).toEqual(["backend: keepassxc", "unlock: keyfile", "database: /db.kdbx", "keyfile: /db.keyx"]);
	});

	it("renders an actionable message when unconfigured", () => {
		const result: SecretConfigShowResult = { success: true, configured: false };

		expect(captureLogLines(() => renderSecretConfigShow(result))).toEqual([
			"secrets: not configured",
			'Run "websculpt secret config set --database <path> --keyfile <path>" to configure it.',
		]);
	});
});

describe("renderSecretConfigSet", () => {
	it("renders verification, the detected executable, and the saved configuration", () => {
		const result: SecretConfigSetResult = {
			success: true,
			config: FULL_CONFIG,
			verified: true,
			detectedExecutable: "/detected/keepassxc-cli",
		};

		expect(captureLogLines(() => renderSecretConfigSet(result))).toEqual([
			"secrets: saved (verified)",
			"detected executable: /detected/keepassxc-cli",
			"backend: keepassxc",
			"unlock: keyfile",
			"database: /vault/db.kdbx",
			"keyfile: /vault/db.keyx",
			"group: WebSculpt",
			"executable: /usr/bin/keepassxc-cli",
		]);
	});

	it("renders an unverified write without a detection line", () => {
		const lines = captureLogLines(() =>
			renderSecretConfigSet({
				success: true,
				config: { backend: "keepassxc", unlock: "keyfile", database: "/db.kdbx", keyfile: "/db.keyx" },
				verified: false,
			}),
		);

		expect(lines).toEqual([
			"secrets: saved (verification skipped)",
			"backend: keepassxc",
			"unlock: keyfile",
			"database: /db.kdbx",
			"keyfile: /db.keyx",
		]);
	});
});

describe("renderSecretConfigClear", () => {
	const clearCases: Array<[boolean, string]> = [
		[true, "secrets: cleared"],
		[false, "secrets: nothing to clear"],
	];

	it.each(clearCases)("renders a cleared state of %s", (cleared, expected) => {
		const result: SecretConfigClearResult = { success: true, cleared };

		expect(captureLogLines(() => renderSecretConfigClear(result))).toEqual([expected]);
	});
});
