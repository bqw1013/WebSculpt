import type { CommandParameter, SecretsDeclaration, ValidationDetail } from "../../../types/index.js";
import { effectiveParameterType } from "../../../types/index.js";
import { renderError } from "../../output/error.js";
import { formatRow, formatSecretDeclarationLines, printKeyValue, printWarnings } from "../../output/formatters.js";
import type { MetaCommandError, ValidationErrorResult } from "../../output/types.js";

/** Result shape for a successful command creation. */
export interface CommandCreateResult {
	success: true;
	command: string;
	path: string;
	warnings?: ValidationDetail[];
}

/** Result shape for a successful command validation. */
export interface CommandValidateResult {
	success: true;
	warnings?: ValidationDetail[];
	message?: string;
}

/** Result shape for a successful command removal. */
export interface CommandRemoveResult {
	success: true;
	command: string;
}

/** Result shape for a successful command draft. */
export interface CommandDraftResult {
	success: true;
	draftPath: string;
	files: string[];
	runtime: string;
	nextSteps: Array<{
		action: string;
		file?: string;
		command?: string;
	}>;
	warnings?: ValidationDetail[];
}

/** Result shape for a successful command list. */
export interface CommandListResult {
	success: true;
	commands: Array<{
		domain: string;
		action: string;
		type: string;
		id: string;
		description: string;
		requiresBrowser: boolean;
		authRequired?: "required" | "not-required" | "unknown";
	}>;
}

/** Result shape for a successful command domains listing. */
export interface CommandDomainsResult {
	success: true;
	domains: string[];
}

/** Result shape for a successful command show. */
export interface CommandShowResult {
	success: true;
	command: {
		id: string;
		domain: string;
		action: string;
		description: string;
		runtime: string;
		source: string;
		path: string;
		entryFile: string;
		parameters: CommandParameter[];
		prerequisites: string[];
		assets: {
			manifest: boolean;
			readme: boolean;
			context: boolean;
			entryFile: boolean;
		};
		requiresBrowser: boolean;
		authRequired?: "required" | "not-required" | "unknown";
		secrets?: SecretsDeclaration;
	};
	readmeContent?: string;
}

/** Result shape for a successful command export. */
export interface CommandExportResult {
	success: true;
	exported: string[];
	to: string;
	warnings?: ValidationDetail[];
}

/** An import entry with a non-failure status: installed, overwritten, skipped, or not attempted. */
export interface ImportCommandEntry {
	command: string;
	status: "installed" | "overwritten" | "skipped" | "not_attempted";
}

/** A command import entry whose write failed. */
export interface ImportFailureEntry {
	command: string;
	status: "failed";
	error: {
		code: string;
		message: string;
	};
	/** Location of the preserved previous version when restoring it failed. */
	recoveryPath?: string;
}

/** A single entry in the import results summary. */
export type ImportEntry = ImportCommandEntry | ImportFailureEntry;

/** Result shape for a fully completed command import. */
export interface CommandImportSuccessResult {
	success: true;
	results: ImportEntry[];
	warnings?: ValidationDetail[];
}

/** Result shape for an import stopped by a command write failure. */
export interface CommandImportFailureResult {
	success: false;
	error: {
		code: "IMPORT_ERROR";
		message: string;
	};
	results: ImportEntry[];
}

/** Union of command import outcomes. */
export type CommandImportResult = CommandImportSuccessResult | CommandImportFailureResult;

/** Result shape for a command import stopped by package validation. */
export interface CommandImportValidationFailureResult extends ValidationErrorResult {
	perCommandDetails: Record<string, ValidationDetail[]>;
}

/** Renders a successful command draft result. */
export function renderDraftResult(result: CommandDraftResult): void {
	console.log(`Draft created at ${result.draftPath}`);
	console.log("");
	console.log("Files:");
	for (const file of result.files) {
		console.log(`  ${file}`);
	}
	if (result.warnings && result.warnings.length > 0) {
		console.log("");
		printWarnings(result.warnings);
	}
	console.log("");
	console.log("Next steps:");
	for (const step of result.nextSteps) {
		if (step.file) {
			console.log(`  - ${step.action} (${step.file})`);
		} else if (step.command) {
			console.log(`  - ${step.action}: ${step.command}`);
		} else {
			console.log(`  - ${step.action}`);
		}
	}
}

/** Renders a successful command creation result. */
export function renderCreateResult(result: CommandCreateResult): void {
	console.log(`Created command ${result.command} at ${result.path}`);
	if (result.warnings && result.warnings.length > 0) {
		console.log("");
		printWarnings(result.warnings);
	}
}

/** Renders a successful command list result. */
export function renderListResult(result: CommandListResult): void {
	if (result.commands.length === 0) {
		console.log("No commands available.");
		return;
	}

	const rows = result.commands.map((cmd) => ({
		command: `websculpt ${cmd.domain} ${cmd.action}`,
		source: cmd.type,
		browser: cmd.requiresBrowser ? "yes" : "no",
		login: cmd.authRequired === "required" ? "yes" : cmd.authRequired === "not-required" ? "no" : "",
		description: cmd.description,
	}));

	const commandMaxWidth = Math.max("Command".length, ...rows.map((r) => r.command.length));
	const sourceMaxWidth = Math.max("Source".length, ...rows.map((r) => r.source.length));
	const browserMaxWidth = Math.max("Browser".length, ...rows.map((r) => r.browser.length));
	const loginMaxWidth = Math.max("Login".length, ...rows.map((r) => r.login.length));
	const widths = [commandMaxWidth, sourceMaxWidth, browserMaxWidth, loginMaxWidth];

	console.log(formatRow(["Command", "Source", "Browser", "Login", "Description"], widths));
	for (const [i, row] of rows.entries()) {
		console.log(formatRow([row.command, row.source, row.browser, row.login, row.description], widths));
		if (i < rows.length - 1) {
			console.log("");
		}
	}
}

/** Renders a successful command domains listing. */
export function renderDomainsResult(result: CommandDomainsResult): void {
	if (result.domains.length === 0) {
		console.log("No domains available.");
		return;
	}

	console.log(`Domains (${result.domains.length}):`);
	const indent = "  ";
	const maxWidth = 80;
	let line = indent;
	for (const [i, domain] of result.domains.entries()) {
		const text = i < result.domains.length - 1 ? `${domain}, ` : domain;
		if (line !== indent && line.length + text.length > maxWidth) {
			console.log(line.trimEnd());
			line = indent;
		}
		line += text;
	}
	console.log(line.trimEnd());
}

/** Renders a successful command details result. */
export function renderShowResult(result: CommandShowResult): void {
	const cmd = result.command;
	printKeyValue("id:", cmd.id);
	printKeyValue("domain:", cmd.domain);
	printKeyValue("action:", cmd.action);
	printKeyValue("description:", cmd.description);
	printKeyValue("runtime:", cmd.runtime);
	printKeyValue("source:", cmd.source);
	printKeyValue("path:", cmd.path);
	printKeyValue("entryFile:", cmd.entryFile);
	printKeyValue("requiresBrowser:", cmd.requiresBrowser ? "yes" : "no");
	if (cmd.authRequired !== undefined) {
		printKeyValue("authRequired:", cmd.authRequired);
	}
	console.log("");
	if (cmd.parameters.length > 0) {
		console.log("parameters:");
		const nameWidth = Math.max(10, ...cmd.parameters.map((p) => p.name.length));
		const reqWidth = Math.max(8, ...cmd.parameters.map((p) => (p.required ? "required" : "optional").length));
		const typeWidth = Math.max(7, ...cmd.parameters.map((p) => effectiveParameterType(p).length));
		for (const p of cmd.parameters) {
			const req = p.required ? "required" : "optional";
			const type = effectiveParameterType(p);
			const def = p.default !== undefined ? String(p.default) : "-";
			console.log(
				`  ${p.name.padEnd(nameWidth)} ${req.padEnd(reqWidth)} ${type.padEnd(typeWidth)} ${def.padEnd(10)} ${p.description ?? ""}`,
			);
		}
		console.log("");
	}
	if (cmd.secrets) {
		console.log("secrets:");
		for (const line of formatSecretDeclarationLines(cmd.secrets)) {
			console.log(line);
		}
		console.log("");
	}
	if (cmd.prerequisites.length > 0) {
		console.log("prerequisites:");
		for (const p of cmd.prerequisites) {
			console.log(`  ${p}`);
		}
		console.log("");
	}
	console.log("assets:");
	const assetWidth = Math.max(10, ...Object.keys(cmd.assets).map((k) => k.length));
	for (const [key, value] of Object.entries(cmd.assets)) {
		console.log(`  ${key.padEnd(assetWidth)} ${value ? "yes" : "no"}`);
	}
	if (result.readmeContent) {
		console.log("");
		console.log("--- README ---");
		console.log(result.readmeContent);
	}
}

/** Renders a successful command validation result. */
export function renderValidationResult(result: CommandValidateResult): void {
	if (result.warnings && result.warnings.length > 0) {
		console.log("Validation passed with warnings:");
		for (const w of result.warnings) {
			console.log(`  [WARNING] ${w.code}: ${w.message}`);
		}
	} else {
		console.log("Validation passed");
	}
	if (result.message) {
		console.log(result.message);
	}
}

/** Renders a successful command removal result. */
export function renderRemoveResult(result: CommandRemoveResult): void {
	console.log(`Removed command ${result.command}`);
}

/** Renders a successful command export result. */
export function renderExportResult(result: CommandExportResult): void {
	console.log(`Exported ${result.exported.length} command(s) to ${result.to}:`);
	for (const cmd of result.exported) {
		console.log(`  ${cmd}`);
	}
	if (result.warnings && result.warnings.length > 0) {
		console.log("");
		printWarnings(result.warnings);
	}
}

const IMPORT_SECTIONS = [
	{ status: "installed", title: "Installed" },
	{ status: "overwritten", title: "Overwritten" },
	{ status: "skipped", title: "Skipped" },
	{ status: "failed", title: "Failed" },
	{ status: "not_attempted", title: "Not attempted" },
] as const satisfies ReadonlyArray<{ status: ImportEntry["status"]; title: string }>;

function renderImportSections(results: ImportEntry[]): boolean {
	let printedSection = false;

	for (const { status, title } of IMPORT_SECTIONS) {
		const entries = results.filter((entry) => entry.status === status);
		if (entries.length === 0) continue;

		if (printedSection) console.log("");
		printedSection = true;

		console.log(`${title} ${entries.length} command(s):`);
		for (const entry of entries) {
			console.log(`  ${entry.command}`);
			if (entry.status !== "failed") continue;
			console.log(`    ${entry.error.code}: ${entry.error.message}`);
			if (entry.recoveryPath) {
				console.log(`    Previous version kept at ${entry.recoveryPath}`);
			}
		}
	}

	return printedSection;
}

/** Renders a completed command import result with its warnings. */
export function renderImportSuccessResult(result: CommandImportSuccessResult): void {
	const printedSection = renderImportSections(result.results);

	if (result.warnings && result.warnings.length > 0) {
		if (printedSection) console.log("");
		printWarnings(result.warnings);
	}
}

/**
 * Renders a partially completed command import with per-command outcomes and the
 * terminal error, or delegates generic failures to the shared error renderer.
 */
export function renderImportFailureResult(result: CommandImportFailureResult | MetaCommandError): void {
	if (!("results" in result)) {
		renderError(result);
		return;
	}

	const printedSection = renderImportSections(result.results);
	if (printedSection) console.log("");
	console.log(`${result.error.code}: ${result.error.message}`);
}
