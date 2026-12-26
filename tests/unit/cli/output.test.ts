import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderOutput } from "../../../src/cli/output/index.js";
import type { CommandSuccessBase, MetaCommandError, ValidationErrorResult } from "../../../src/cli/output/types.js";

interface TestSuccess extends CommandSuccessBase {
	value: string;
}

interface TestFailure extends MetaCommandError {
	results: string[];
}

const SUCCESS: TestSuccess = { success: true, value: "done" };
const FAILURE: TestFailure = {
	success: false,
	error: { code: "IMPORT_ERROR", message: "import stopped" },
	results: ["notes/save"],
};
const VALIDATION_FAILURE: ValidationErrorResult = {
	success: false,
	error: {
		code: "VALIDATION_ERROR",
		message: "Invalid command",
		details: [
			{ level: "error", code: "MANIFEST_INVALID", message: "Missing command id" },
			{ level: "warning", code: "DOCS_MISSING", message: "README is missing" },
		],
	},
};

describe("renderOutput", () => {
	beforeEach(() => {
		process.exitCode = undefined;
	});

	afterEach(() => {
		process.exitCode = undefined;
		vi.restoreAllMocks();
	});

	it("calls only the success renderer for human success", () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const renderSuccess = vi.fn<(result: TestSuccess) => void>();
		const renderFailure = vi.fn<(result: TestFailure) => void>();

		renderOutput(SUCCESS, "human", renderSuccess, renderFailure);

		expect(renderSuccess).toHaveBeenCalledTimes(1);
		expect(renderSuccess).toHaveBeenCalledWith(SUCCESS);
		expect(renderFailure).not.toHaveBeenCalled();
		expect(log).not.toHaveBeenCalled();
		expect(process.exitCode).toBeUndefined();
	});

	it("preserves an existing exit code for human success", () => {
		process.exitCode = 7;
		const renderSuccess = vi.fn<(result: TestSuccess) => void>();
		const renderFailure = vi.fn<(result: TestFailure) => void>();

		renderOutput(SUCCESS, "human", renderSuccess, renderFailure);

		expect(renderSuccess).toHaveBeenCalledTimes(1);
		expect(renderFailure).not.toHaveBeenCalled();
		expect(process.exitCode).toBe(7);
	});

	it("calls only the custom failure renderer for human failure", () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const renderSuccess = vi.fn<(result: TestSuccess) => void>();
		const renderFailure = vi.fn<(result: TestFailure) => void>();

		renderOutput(FAILURE, "human", renderSuccess, renderFailure);

		expect(renderFailure).toHaveBeenCalledTimes(1);
		expect(renderFailure).toHaveBeenCalledWith(FAILURE);
		expect(renderSuccess).not.toHaveBeenCalled();
		expect(log).not.toHaveBeenCalled();
		expect(process.exitCode).toBe(1);
	});

	it("renders CODE: message and details for human failure without a custom renderer", () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const renderSuccess = vi.fn<(result: TestSuccess) => void>();

		renderOutput(VALIDATION_FAILURE, "human", renderSuccess);

		expect(log.mock.calls.map((call) => call[0])).toEqual([
			"VALIDATION_ERROR: Invalid command",
			"  [ERROR] MANIFEST_INVALID: Missing command id",
			"  [WARNING] DOCS_MISSING: README is missing",
		]);
		expect(renderSuccess).not.toHaveBeenCalled();
		expect(process.exitCode).toBe(1);
	});

	it("prints a successful result as pretty JSON without invoking human renderers", () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const renderSuccess = vi.fn<(result: TestSuccess) => void>();
		const renderFailure = vi.fn<(result: TestFailure) => void>();

		renderOutput(SUCCESS, "json", renderSuccess, renderFailure);

		expect(log).toHaveBeenCalledTimes(1);
		const output = String(log.mock.calls[0]?.[0]);
		expect(output).toBe(JSON.stringify(SUCCESS, null, 2));
		expect(JSON.parse(output)).toEqual(SUCCESS);
		expect(renderSuccess).not.toHaveBeenCalled();
		expect(renderFailure).not.toHaveBeenCalled();
		expect(process.exitCode).toBeUndefined();
	});

	it("prints a failed result as pretty JSON and marks it failed without invoking human renderers", () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const renderSuccess = vi.fn<(result: TestSuccess) => void>();
		const renderFailure = vi.fn<(result: TestFailure) => void>();

		renderOutput(FAILURE, "json", renderSuccess, renderFailure);

		expect(log).toHaveBeenCalledTimes(1);
		const output = String(log.mock.calls[0]?.[0]);
		expect(output).toBe(JSON.stringify(FAILURE, null, 2));
		expect(JSON.parse(output)).toEqual(FAILURE);
		expect(renderSuccess).not.toHaveBeenCalled();
		expect(renderFailure).not.toHaveBeenCalled();
		expect(process.exitCode).toBe(1);
	});
});
