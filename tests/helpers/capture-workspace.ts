import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { generateEvidenceTemplate, writeDraftSkeleton } from "../../src/cli/meta/capture/lib/capture-draft.js";
import {
	type CaptureYaml,
	type CommandLibrarySnapshot,
	getCaptureDraftPath,
	getCaptureWorkspacePath,
	writeCaptureYaml,
} from "../../src/cli/meta/capture/lib/capture-io.js";
import { resolveEntryFile } from "../../src/cli/runtime/index.js";
import type { CommandRuntime } from "../../src/types/index.js";

const EMPTY_LIBRARY_SNAPSHOT: CommandLibrarySnapshot = {
	totalCommands: 0,
	sameDomainCommands: [],
	nameConflict: false,
};

export interface CaptureWorkspaceOptions {
	name: string;
	domain: string;
	action: string;
	runtime?: CommandRuntime;
	commandLibrarySnapshot?: CommandLibrarySnapshot;
	/** Records where an imported command was resolved from, for restore tests. */
	sourceType?: "user" | "builtin";
	sourceCommand?: string;
}

export interface CaptureWorkspacePaths {
	workspacePath: string;
	draftPath: string;
}

/**
 * Writes the same workspace files as `capture new` without its validation,
 * conflict checks, or output rendering.
 *
 * Use it when a valid capture workspace is a prerequisite for the behavior under
 * test. Tests whose subject is workspace creation itself must go through
 * `capture new`. `tests/e2e/capture-status.test.ts` asserts fixture equivalence;
 * metadata written here uses an empty library snapshot unless one is supplied.
 *
 * @param baseDir - Directory that holds the project-local `.websculpt` tree
 * @returns The absolute workspace and draft paths
 */
export async function writeCaptureWorkspace(
	baseDir: string,
	options: CaptureWorkspaceOptions,
): Promise<CaptureWorkspacePaths> {
	const runtime = options.runtime ?? "node";
	const metadata: CaptureYaml = {
		name: options.name,
		domain: options.domain,
		action: options.action,
		runtime,
		createdAt: new Date().toISOString(),
		schema: "command-capture",
		commandLibrarySnapshot: options.commandLibrarySnapshot ?? EMPTY_LIBRARY_SNAPSHOT,
		repairOf: null,
		sourceCommand: options.sourceCommand ?? null,
		...(options.sourceType === undefined ? {} : { sourceType: options.sourceType }),
		supersedes: null,
	};
	const workspacePath = getCaptureWorkspacePath(options.name, baseDir);
	const draftPath = getCaptureDraftPath(options.name, baseDir);

	await writeCaptureYaml(join(workspacePath, "capture.yaml"), metadata);
	await writeFile(join(workspacePath, "evidence.md"), generateEvidenceTemplate(metadata), "utf8");
	await mkdir(draftPath, { recursive: true });
	await writeDraftSkeleton(draftPath, options.domain, options.action, runtime);

	return { workspacePath, draftPath };
}

export interface CompleteCaptureOptions {
	name: string;
	domain: string;
	action: string;
	runtime?: CommandRuntime;
	/** Extra README content appended after the required sections (for example a TODO marker). */
	readmeAppendix?: string;
}

/**
 * Overwrites a workspace's evidence and draft files with complete, audit-passing
 * content so status, validation, and finalize rules can be exercised without
 * replaying the authoring workflow.
 */
export async function completeCaptureWorkspace(
	baseDir: string,
	options: CompleteCaptureOptions,
): Promise<CaptureWorkspacePaths> {
	const runtime = options.runtime ?? "node";
	const workspacePath = getCaptureWorkspacePath(options.name, baseDir);
	const draftPath = getCaptureDraftPath(options.name, baseDir);
	const { domain, action } = options;
	const guideLine = runtime === "browser" ? "\nConsulted guide.md for the browser action contract.\n" : "";

	await writeFile(
		join(workspacePath, "evidence.md"),
		`# Evidence: ${domain}/${action}

This document records the research and validation evidence for the \`${domain}/${action}\` command.

## Exploration Path

Checked the command library and found no overlap with existing commands.
${guideLine}
## Verified URLs

- https://example.com/api

## Structural Evidence

The API returns JSON with a "data" field.

## Failure Signals

Returns EMPTY_RESULT when no data is available.

## Capture Assessment

This command should be captured because it provides reusable data collection.
`,
		"utf8",
	);
	await writeFile(
		join(draftPath, resolveEntryFile(runtime)),
		runtime === "browser"
			? "export default async (page, params) => { return { ok: true }; };\n"
			: "export default async function(params) { return { ok: true }; }\n",
		"utf8",
	);
	await writeFile(
		join(draftPath, "manifest.json"),
		JSON.stringify(
			{
				id: `${domain}-${action}`,
				domain,
				action,
				runtime,
				description: "Collect example data",
				parameters: [],
				requiresBrowser: runtime === "browser",
				authRequired: "not-required",
			},
			null,
			2,
		),
		"utf8",
	);
	await writeFile(
		join(draftPath, "README.md"),
		`# ${domain}/${action}

Collects example data.

## Parameters

None.

## Return Value

{ ok: true }

## Usage

websculpt ${domain} ${action}
${options.readmeAppendix ?? ""}`,
		"utf8",
	);
	await writeFile(
		join(draftPath, "context.md"),
		`# Context

## Precipitation Background

Created to collect example data.

## Value Assessment

High reuse value.

## Page Structure

https://example.com/api

## Environment Dependencies

None.

## Failure Signals

EMPTY_RESULT when no data.

## Repair Clues

Check API availability.
`,
		"utf8",
	);

	return { workspacePath, draftPath };
}
