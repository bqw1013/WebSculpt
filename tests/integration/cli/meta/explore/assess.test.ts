import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { handleExploreAssess } from "../../../../../src/cli/meta/explore/assess.js";
import { readExploreYaml } from "../../../../../src/cli/meta/explore/lib/explore-io.js";
import type {
	ExploreAssessFailedResult,
	ExploreAssessPassedResult,
} from "../../../../../src/cli/meta/explore/render.js";
import {
	ambiguousCandidateTrace,
	browserTraceWithoutGuide,
	candidateTrace,
	candidateTraceWithoutConfirmation,
	incompleteTrace,
	noCandidateTrace,
	traceWithoutVerifiedUrl,
	writeExploreWorkspace,
} from "../../../../helpers/explore-workspace.js";

const tempDirs: string[] = [];

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map(async (dirPath) => await rm(dirPath, { recursive: true, force: true })));
});

async function setupWorkspace(
	traceContent?: string,
): Promise<{ baseDir: string; name: string; workspacePath: string }> {
	const baseDir = await mkdtemp(join(tmpdir(), "websculpt-explore-assess-"));
	tempDirs.push(baseDir);
	const name = "fixture-explore";
	const { workspacePath } = await writeExploreWorkspace(baseDir, { name, intent: "test intent" });
	if (traceContent !== undefined) {
		await writeFile(join(workspacePath, "trace.md"), traceContent, "utf8");
	}
	return { baseDir, name, workspacePath };
}

function expectFailure(result: Awaited<ReturnType<typeof handleExploreAssess>>): ExploreAssessFailedResult {
	expect(result.success).toBe(false);
	if (result.success) {
		throw new Error("expected a failed assessment");
	}
	return result as ExploreAssessFailedResult;
}

describe("handleExploreAssess with a real workspace", () => {
	it("passes a candidate trace and persists the assessment", async () => {
		const { baseDir, name, workspacePath } = await setupWorkspace(candidateTrace());

		const result = (await handleExploreAssess(name, baseDir)) as ExploreAssessPassedResult;

		expect(result.success).toBe(true);
		expect(result.assessment).toEqual({
			status: "passed",
			captureEligible: true,
			candidate: "example/collect",
		});
		expect(result.next).toContain("capture new");

		const metadata = await readExploreYaml(join(workspacePath, "explore.yaml"));
		expect(metadata.assessment).toMatchObject({
			status: "passed",
			captureEligible: true,
			candidate: "example/collect",
		});
	});

	it("passes a no-candidate trace without a capture candidate", async () => {
		const { baseDir, name } = await setupWorkspace(noCandidateTrace());

		const result = (await handleExploreAssess(name, baseDir)) as ExploreAssessPassedResult;

		expect(result.success).toBe(true);
		expect(result.assessment).toEqual({ status: "passed", captureEligible: false, candidate: undefined });
		expect(result.next).toContain("No candidate identified");
	});

	it("fails with the missing headings when required sections are absent", async () => {
		const { baseDir, name } = await setupWorkspace(incompleteTrace());

		const result = expectFailure(await handleExploreAssess(name, baseDir));

		expect(result.error.code).toBe("EXPLORE_AUDIT_FAILED");
		expect(result.error.message).toContain("missing headings");
		expect(result.audit.missingHeadings).toEqual(["Protocol"]);
	});

	it("fails when the trace lacks a verified URL", async () => {
		const { baseDir, name } = await setupWorkspace(traceWithoutVerifiedUrl());

		const result = expectFailure(await handleExploreAssess(name, baseDir));

		expect(result.error.code).toBe("NO_VERIFIED_URL");
		expect(result.audit.keywordGaps).toEqual(["verified-urls"]);
	});

	it("fails when a browser trace does not acknowledge guide.md", async () => {
		const { baseDir, name } = await setupWorkspace(browserTraceWithoutGuide());

		const result = expectFailure(await handleExploreAssess(name, baseDir));

		expect(result.error.code).toBe("GUIDE_NOT_ACKNOWLEDGED");
		expect(result.audit.keywordGaps).toEqual(["guide-read"]);
	});

	it("fails a candidate trace without a recorded confirmation", async () => {
		const { baseDir, name } = await setupWorkspace(candidateTraceWithoutConfirmation());

		const result = expectFailure(await handleExploreAssess(name, baseDir));

		expect(result.error.code).toBe("CONFIRMATION_MISSING");
		expect(result.audit.missingSubHeadings).toContain("Confirmation");
	});

	it("fails when the candidate does not resolve to a command or no-candidate", async () => {
		const { baseDir, name } = await setupWorkspace(ambiguousCandidateTrace());

		const result = expectFailure(await handleExploreAssess(name, baseDir));

		expect(result.error.code).toBe("INVALID_CANDIDATE_FORMAT");
	});

	it("returns NOT_FOUND for a missing workspace", async () => {
		const { baseDir } = await setupWorkspace();

		const result = expectFailure(await handleExploreAssess("no-such-explore", baseDir));

		expect(result.error.code).toBe("NOT_FOUND");
	});

	it("reports a missing trace.md as an audit failure", async () => {
		const { baseDir, name } = await setupWorkspace();

		const result = expectFailure(await handleExploreAssess(name, baseDir));

		expect(result.error.code).toBe("EXPLORE_AUDIT_FAILED");
		expect(result.error.message).toBe("trace.md is missing");
	});
});
