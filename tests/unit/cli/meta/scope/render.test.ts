import { afterEach, describe, expect, it, vi } from "vitest";
import {
	renderScopeShowResult,
	type ScopeMessageResult,
	type ScopeShowResult,
} from "../../../../../src/cli/meta/scope/render.js";

function captureLogLines(render: () => void): string[] {
	const log = vi.spyOn(console, "log").mockImplementation(() => {});
	render();
	return log.mock.calls.map((call) => String(call[0]));
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("renderScopeShowResult", () => {
	it("renders the no-scope message", () => {
		const result: ScopeMessageResult = {
			success: true,
			message: "No scope configured in this directory. All commands are visible.",
		};

		expect(captureLogLines(() => renderScopeShowResult(result))).toEqual([result.message]);
	});

	it("renders an empty configured scope", () => {
		const result: ScopeShowResult = { success: true, scopeCommands: [] };

		expect(captureLogLines(() => renderScopeShowResult(result))).toEqual(["No commands configured in scope."]);
	});

	it("renders valid and missing commands with aligned labels", () => {
		const result: ScopeShowResult = {
			success: true,
			scopeCommands: [
				{ command: "notes/save", valid: true },
				{ command: "ai/run", valid: false },
			],
		};

		expect(captureLogLines(() => renderScopeShowResult(result))).toEqual([
			"Scoped commands:",
			"  notes/save:valid",
			"  ai/run:   missing",
		]);
	});
});
