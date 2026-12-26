import { describe, expect, it } from "vitest";
import { formatSecretDeclarationLines } from "../../../../src/cli/output/formatters.js";
import type { SecretsDeclaration } from "../../../../src/types/index.js";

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
