import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
	type ExploreYaml,
	getExploreWorkspacePath,
	writeExploreYaml,
} from "../../src/cli/meta/explore/lib/explore-io.js";

export interface ExploreWorkspaceOptions {
	name: string;
	intent?: string;
}

export interface ExploreWorkspacePaths {
	workspacePath: string;
}

/**
 * Writes the same metadata file as `explore new` without its validation,
 * conflict checks, or output rendering. The caller supplies `trace.md`.
 *
 * @param baseDir - Directory that holds the project-local `.websculpt` tree
 */
export async function writeExploreWorkspace(
	baseDir: string,
	options: ExploreWorkspaceOptions,
): Promise<ExploreWorkspacePaths> {
	const workspacePath = getExploreWorkspacePath(options.name, baseDir);
	const metadata: ExploreYaml = {
		name: options.name,
		intent: options.intent ?? `Explore ${options.name}`,
		createdAt: new Date().toISOString(),
		schema: "explore-trace",
	};
	await mkdir(workspacePath, { recursive: true });
	await writeExploreYaml(join(workspacePath, "explore.yaml"), metadata);
	return { workspacePath };
}

const TRACE_HEAD = `## Library Check
Checked command list.

## Tool Trace
Used REST API.

## Protocol
Followed REST conventions.

## Verified Sources
https://example.com/api

## Assessment`;

const CANDIDATE_ASSESSMENT = (candidate: string): string => `### Scenario
Collect daily metrics.

### Candidate
${candidate}

### Runtime
node

### Parameters
date

### Output Schema
{ count: number }

### Command Library Relation
New command.

### Prerequisites
none

### Confirmation
User agreed to proceed.
`;

/** A passing trace for a concrete candidate command. */
export function candidateTrace(candidate = "example/collect"): string {
	return `${TRACE_HEAD}
${CANDIDATE_ASSESSMENT(candidate)}`;
}

/** A passing trace that explicitly records no candidate. */
export function noCandidateTrace(): string {
	return `${TRACE_HEAD}
### Scenario
One-off exploration.

### Candidate
No candidate identified.
`;
}

/** A passing trace that omits the verified URL required by the audit. */
export function traceWithoutVerifiedUrl(): string {
	return candidateTrace().replace("https://example.com/api", "No URL recorded.");
}

/** A trace that mentions a browser runtime without acknowledging guide.md. */
export function browserTraceWithoutGuide(): string {
	return candidateTrace().replace("### Runtime\nnode", "### Runtime\nbrowser");
}

/** A candidate trace that omits the Confirmation subsection. */
export function candidateTraceWithoutConfirmation(): string {
	return candidateTrace().replace(/\n### Confirmation\nUser agreed to proceed\.\n/, "\n");
}

/** A trace whose Candidate subsection does not resolve to a command or no-candidate. */
export function ambiguousCandidateTrace(): string {
	return candidateTrace("maybe something");
}

/** A passing candidate trace that omits the required Protocol section. */
export function incompleteTrace(): string {
	return candidateTrace().replace("## Protocol\nFollowed REST conventions.\n\n", "");
}
