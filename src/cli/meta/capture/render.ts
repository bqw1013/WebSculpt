import type { ValidationDetail } from "../../../types/index.js";
import { printKeyValue, printWarnings } from "../../output/formatters.js";
import type { CommandLibrarySnapshot } from "./lib/capture-io.js";
import type { ArtifactState } from "./lib/capture-state.js";

/** Result shape for a successful capture workspace creation. */
export interface CaptureNewResult {
	success: true;
	capture: {
		name: string;
		path: string;
		domain: string;
		action: string;
		runtime: string;
	};
	commandLibrarySnapshot: CommandLibrarySnapshot;
	summary: {
		domain: string;
		action: string;
		duplicateWarning?: string;
		estimatedSteps: number;
	};
	next: string;
	warnings?: ValidationDetail[];
}

/** Renders a successful `capture new` result in human-readable form. */
export function renderCaptureNewResult(result: CaptureNewResult): void {
	console.log(`Capture workspace created at ${result.capture.path}`);
	console.log("");
	printKeyValue("name:", result.capture.name);
	printKeyValue("domain:", result.capture.domain);
	printKeyValue("action:", result.capture.action);
	printKeyValue("runtime:", result.capture.runtime);
	console.log("");
	console.log("Command library snapshot:");
	printKeyValue("  total:", String(result.commandLibrarySnapshot.totalCommands));
	const sameDomain = result.commandLibrarySnapshot.sameDomainCommands;
	printKeyValue("  same domain:", sameDomain.length > 0 ? sameDomain.join(", ") : "none");
	printKeyValue("  name conflict:", result.commandLibrarySnapshot.nameConflict ? "yes" : "no");
	if (result.commandLibrarySnapshot.conflictSource !== undefined) {
		printKeyValue("  conflict source:", result.commandLibrarySnapshot.conflictSource);
	}
	if (result.warnings && result.warnings.length > 0) {
		console.log("");
		printWarnings(result.warnings);
	}
	console.log("");
	console.log(`Next: ${result.next}`);
}

/** Result shape for a successful capture import. */
export interface CaptureImportResult {
	success: true;
	capture: {
		name: string;
		path: string;
		domain: string;
		action: string;
		runtime: string;
	};
	importedFrom: string;
	next: string;
	warnings?: ValidationDetail[];
}

/** Renders a successful `capture import` result in human-readable form. */
export function renderCaptureImportResult(result: CaptureImportResult): void {
	console.log(`Capture workspace imported at ${result.capture.path}`);
	console.log("");
	printKeyValue("name:", result.capture.name);
	printKeyValue("domain:", result.capture.domain);
	printKeyValue("action:", result.capture.action);
	printKeyValue("runtime:", result.capture.runtime);
	printKeyValue("imported from:", result.importedFrom);
	if (result.warnings && result.warnings.length > 0) {
		console.log("");
		printWarnings(result.warnings);
	}
	console.log("");
	console.log(`Next: ${result.next}`);
}

/** Result shape for a successful capture status query. */
export interface CaptureStatusResult {
	success: true;
	capture: {
		name: string;
		path: string;
	};
	artifacts: {
		evidence: ArtifactState;
		command: ArtifactState;
		manifest: ArtifactState;
		readme: ArtifactState;
		context: ArtifactState;
		validation: ArtifactState;
	};
	readyToFinalize: boolean;
	next: {
		action: string;
		target?: string;
	};
	warnings?: ValidationDetail[];
}

function formatNextHint(result: CaptureStatusResult): string {
	const { next, artifacts: a } = result;
	const base = `${next.action}${next.target ? ` (${next.target})` : ""}`;

	switch (next.action) {
		case "fill-evidence":
			return a.evidence.reason ? `${base}: ${a.evidence.reason}` : base;
		case "fill-manifest": {
			if (a.manifest.reason?.includes("does not match capture")) {
				return `${base}: ${a.manifest.reason}`;
			}
			if (a.manifest.status === "ready") {
				return `${base}: Add description`;
			}
			return a.manifest.reason ? `${base}: ${a.manifest.reason}` : base;
		}
		case "fill-command":
			return a.command.reason ? `${base}: ${a.command.reason}` : base;
		case "fill-readme":
			return a.readme.reason ? `${base}: ${a.readme.reason}` : base;
		case "fill-context":
			return a.context.reason ? `${base}: ${a.context.reason}` : base;
		case "validate":
			return a.validation.reason ? `${base}: ${a.validation.reason}` : base;
		case "finalize":
			return `finalize: Ready to run "capture finalize"`;
		default:
			return base;
	}
}

/** Renders a successful `capture status` result in human-readable form. */
export function renderCaptureStatusResult(result: CaptureStatusResult): void {
	console.log(`Capture status for ${result.capture.name}`);
	console.log(`Workspace: ${result.capture.path}`);
	console.log("");

	const a = result.artifacts;
	const states = [
		["evidence", a.evidence],
		["command", a.command],
		["manifest", a.manifest],
		["readme", a.readme],
		["context", a.context],
		["validation", a.validation],
	] as const;

	for (const [name, state] of states) {
		const statusLabel = state.status.toUpperCase();
		const reason = state.reason ? ` (${state.reason})` : "";
		console.log(`  ${name.padEnd(12)} ${statusLabel}${reason}`);
	}

	console.log("");
	if (result.readyToFinalize) {
		console.log("Status: READY TO FINALIZE");
		console.log(`Next: ${formatNextHint(result)}`);
	} else {
		console.log(`Next: ${formatNextHint(result)}`);
	}

	if (result.warnings && result.warnings.length > 0) {
		console.log("");
		printWarnings(result.warnings);
	}
}

/** Result shape for a successful capture restore. */
export interface CaptureRestoreResult {
	success: true;
	command: string;
	path: string;
	sourceType: "user" | "builtin";
	next: string;
}

/** Renders a successful `capture restore` result in human-readable form. */
export function renderCaptureRestoreResult(result: CaptureRestoreResult): void {
	console.log(`Command restored: ${result.command}`);
	console.log("");
	printKeyValue("path:", result.path);
	printKeyValue("source type:", result.sourceType);
	console.log("");
	console.log(`Next: ${result.next}`);
}
