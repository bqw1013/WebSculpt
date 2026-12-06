import { builtinModules } from "node:module";
import {
	declaredSecretFields,
	normalizeSecretsDeclaration,
	validateSecretsDeclaration,
} from "../../../infra/secrets/declaration.js";
import type { ValidationDetail } from "../../../types/index.js";
import {
	getExportContract,
	isJsBased,
	normalizeRuntime,
	runtimeRequiresBrowser,
	VALID_RUNTIMES,
} from "../../runtime/index.js";

const TEMP_REF_REGEX = /\be\d+\b/g;
const BROWSER_KEYWORDS = ["launch", "connect", "connectOverCDP", "newBrowser", "chrome-remote-interface"];
const INLINE_IMPORT_REGEX = /await\s+import\s*\(/;
const EXPORT_DEFAULT_REGEX = /export\s+default/;
const EXPORT_COMMAND_REGEX = /export\s+(?:(?:const|let|var)\s+command|(?:async\s+)?function\s+command)\b/;
const PARAM_ACCESS_REGEX = /params\.([a-zA-Z_$][a-zA-Z0-9_$]*)/g;
const SECRET_ACCESS_REGEX = /(?<![\w$.])ctx\.secrets\.get\(\s*(['"])([^'"\\]+)\1\s*\)/g;
const IMPORT_FROM_REGEX = /import\s+.*?from\s+['"]([^'"]+)['"]/g;
const IMPORT_SIDE_EFFECT_REGEX = /import\s+['"]([^'"]+)['"]/g;

// Build whitelist of allowed import sources: built-in modules with and without node: prefix.
const ALLOWED_IMPORTS = new Set<string>();
for (const mod of builtinModules) {
	ALLOWED_IMPORTS.add(mod);
	if (!mod.startsWith("node:")) {
		ALLOWED_IMPORTS.add(`node:${mod}`);
	}
}

function addError(details: ValidationDetail[], code: string, message: string): void {
	details.push({ code, message, level: "error" });
}

function addWarning(details: ValidationDetail[], code: string, message: string): void {
	details.push({ code, message, level: "warning" });
}

function checkJsSyntax(code: string, runtime: string): ValidationDetail | null {
	if (!isJsBased(runtime)) {
		return null;
	}
	let trial: string;
	const exportDefaultMatch = code.match(/^\s*export\s+default\s+/m);
	if (exportDefaultMatch && exportDefaultMatch.index !== undefined) {
		const expr = code.slice(exportDefaultMatch.index + exportDefaultMatch[0].length).replace(/;\s*$/s, "");
		trial = `return (${expr})`;
	} else if (runtime === "node" && /^export\s+(?:const|let|var)\s+command\s*=\s*/s.test(code)) {
		const expr = code.replace(/^export\s+(?:const|let|var)\s+command\s*=\s*/s, "").replace(/;\s*$/s, "");
		trial = `return (${expr})`;
	} else if (runtime === "node" && /^export\s+(?:async\s+)?function\s+command\s*\(/s.test(code)) {
		trial = `return (${code.replace(/^export\s+/s, "")})`;
	} else {
		trial = `return (${code})`;
	}
	try {
		// eslint-disable-next-line no-new-func
		new Function(trial);
		return null;
	} catch (err) {
		if (err instanceof SyntaxError) {
			return {
				code: "INVALID_JS_SYNTAX",
				message: `Invalid JavaScript syntax: ${err.message}`,
				level: "error",
			};
		}
		return null;
	}
}

function validateL1Structure(
	manifest: Record<string, unknown>,
	details: ValidationDetail[],
	expectedDomain: string | undefined,
	expectedAction: string | undefined,
): void {
	const rawRuntime = manifest.runtime;
	const runtime = normalizeRuntime(rawRuntime as string | undefined);
	if (typeof rawRuntime === "string" && !(VALID_RUNTIMES as readonly string[]).includes(rawRuntime)) {
		addError(details, "INVALID_RUNTIME", `Runtime must be one of: ${VALID_RUNTIMES.join(", ")}`);
	}

	const id = manifest.id;
	const domain = manifest.domain;
	const action = manifest.action;

	if (expectedDomain !== undefined && expectedAction !== undefined) {
		// Full injection simulation mode: missing fields are warnings, mismatches are errors.
		if (id === undefined || id === null || id === "") {
			addWarning(details, "MISSING_IDENTITY_FIELDS", "Manifest is missing 'id' (will be injected on install)");
		} else if (typeof id !== "string" || id !== `${expectedDomain}-${expectedAction}`) {
			addError(details, "ID_MISMATCH", `Manifest id "${id}" does not match "${expectedDomain}-${expectedAction}"`);
		}

		if (domain === undefined || domain === null || domain === "") {
			addWarning(details, "MISSING_IDENTITY_FIELDS", "Manifest is missing 'domain' (will be injected on install)");
		} else if (typeof domain !== "string" || domain !== expectedDomain) {
			addError(details, "ID_MISMATCH", `Manifest domain "${domain}" does not match expected "${expectedDomain}"`);
		}

		if (action === undefined || action === null || action === "") {
			addWarning(details, "MISSING_IDENTITY_FIELDS", "Manifest is missing 'action' (will be injected on install)");
		} else if (typeof action !== "string" || action !== expectedAction) {
			addError(details, "ID_MISMATCH", `Manifest action "${action}" does not match expected "${expectedAction}"`);
		}
	} else {
		// Preflight mode without domain/action: missing fields are a single warning.
		const missing: string[] = [];
		if (id === undefined || id === null || (typeof id === "string" && id.trim().length === 0)) {
			missing.push("id");
		}
		if (domain === undefined || domain === null || (typeof domain === "string" && domain.trim().length === 0)) {
			missing.push("domain");
		}
		if (action === undefined || action === null || (typeof action === "string" && action.trim().length === 0)) {
			missing.push("action");
		}

		if (missing.length > 0) {
			addWarning(details, "MISSING_IDENTITY_FIELDS", `Manifest is missing identity field(s): ${missing.join(", ")}`);
		}

		// When all identity fields are present, validate consistency.
		if (missing.length === 0 && typeof id === "string" && typeof domain === "string" && typeof action === "string") {
			if (id !== `${domain}-${action}`) {
				addError(details, "ID_MISMATCH", `Manifest id "${id}" does not match "${domain}-${action}"`);
			}
		}
	}

	// Description validation
	if (typeof manifest.description !== "string" || manifest.description.trim().length === 0) {
		addError(details, "MISSING_DESCRIPTION", "Manifest 'description' must be a non-empty string");
	}

	// requiresBrowser validation
	if (!Object.hasOwn(manifest, "requiresBrowser")) {
		addError(details, "MISSING_REQUIRES_BROWSER", "Manifest 'requiresBrowser' is required");
	} else if (typeof manifest.requiresBrowser !== "boolean") {
		addError(details, "INVALID_REQUIRES_BROWSER", "Manifest 'requiresBrowser' must be a boolean");
	} else {
		if (runtimeRequiresBrowser(runtime) && manifest.requiresBrowser !== true) {
			addError(details, "RUNTIME_BROWSER_MISMATCH", "browser runtime requires requiresBrowser: true");
		}
		if (!runtimeRequiresBrowser(runtime) && manifest.requiresBrowser !== false) {
			addError(details, "RUNTIME_BROWSER_MISMATCH", `${runtime} runtime requires requiresBrowser: false`);
		}
	}

	// authRequired validation
	if (Object.hasOwn(manifest, "authRequired")) {
		const auth = manifest.authRequired;
		if (typeof auth !== "string" || !["required", "not-required", "unknown"].includes(auth)) {
			addError(
				details,
				"INVALID_AUTH_REQUIRED",
				'Manifest \'authRequired\' must be one of: "required", "not-required", "unknown"',
			);
		}
	}

	// secrets declaration validation
	if (Object.hasOwn(manifest, "secrets")) {
		details.push(...validateSecretsDeclaration(manifest.secrets, runtime));
	}

	// Prerequisites validation
	const prerequisites = manifest.prerequisites;
	if (prerequisites !== undefined) {
		if (!Array.isArray(prerequisites)) {
			addError(details, "INVALID_PREREQUISITES", "Manifest 'prerequisites' must be an array of strings");
		} else {
			for (let i = 0; i < prerequisites.length; i++) {
				if (typeof prerequisites[i] !== "string") {
					addError(
						details,
						"INVALID_PREREQUISITES",
						`Manifest 'prerequisites' must be an array of strings; element at index ${i} is not a string`,
					);
					break;
				}
			}
		}
	}

	// Parameter validation
	const parameters = manifest.parameters;
	if (parameters !== undefined) {
		if (!Array.isArray(parameters)) {
			addError(details, "INVALID_PARAMETERS", "Manifest 'parameters' must be an array");
		} else {
			const seenNames = new Set<string>();
			for (let i = 0; i < parameters.length; i++) {
				const param = parameters[i];
				if (param === null || typeof param !== "object") {
					addError(details, "INVALID_PARAMETERS", `Parameter at index ${i} must be an object`);
					continue;
				}
				const p = param as Record<string, unknown>;
				if (typeof p.name !== "string" || p.name.trim().length === 0) {
					addError(details, "MISSING_PARAM_NAME", `Parameter at index ${i} is missing a valid 'name'`);
				} else {
					if (seenNames.has(p.name)) {
						addError(details, "DUPLICATE_PARAM_NAME", `Duplicate parameter name: "${p.name}"`);
					}
					seenNames.add(p.name);
				}

				if (p.default !== undefined || p.type !== undefined) {
					if (p.type !== undefined && p.type !== "string" && p.type !== "boolean") {
						addError(
							details,
							"INVALID_PARAM_TYPE",
							`Parameter "${p.name ?? `"index ${i}`}" type must be "string" or "boolean"`,
						);
					} else if (p.default !== undefined) {
						const defaultType = typeof p.default;
						if (p.type === "boolean") {
							if (defaultType !== "boolean") {
								addError(
									details,
									"INVALID_PARAM_DEFAULT",
									`Parameter "${p.name ?? `"index ${i}`}" boolean default must be a boolean`,
								);
							}
						} else if (defaultType !== "string" && defaultType !== "number" && defaultType !== "boolean") {
							addError(
								details,
								"INVALID_PARAM_DEFAULT",
								`Parameter "${p.name ?? `"index ${i}`}" default must be a string, number, or boolean`,
							);
						}
					}
				}
			}
		}
	}
}

function validateL2Compliance(code: string, details: ValidationDetail[]): void {
	if (TEMP_REF_REGEX.test(code)) {
		addError(details, "TEMP_REF_FOUND", "Command code contains temporary snapshot references (e.g., e1, e15)");
	}
	for (const keyword of BROWSER_KEYWORDS) {
		// Simple word-boundary check to avoid false positives in substrings.
		const regex = new RegExp(`\\b${keyword}\\b`);
		if (regex.test(code)) {
			addError(
				details,
				"BROWSER_CONNECTION_FORBIDDEN",
				`Command code contains forbidden browser connection keyword: "${keyword}"`,
			);
		}
	}
	if (INLINE_IMPORT_REGEX.test(code)) {
		addError(details, "INLINE_IMPORT_FORBIDDEN", "Command code contains inline dynamic import (`await import(...)`)");
	}

	const importMatches = code.matchAll(IMPORT_FROM_REGEX);
	const sideEffectMatches = code.matchAll(IMPORT_SIDE_EFFECT_REGEX);
	const allSources = new Set<string>();
	for (const match of importMatches) {
		if (match[1]) allSources.add(match[1]);
	}
	for (const match of sideEffectMatches) {
		if (match[1]) allSources.add(match[1]);
	}
	for (const source of allSources) {
		if (!ALLOWED_IMPORTS.has(source)) {
			addError(
				details,
				"ILLEGAL_IMPORT_FORBIDDEN",
				`Import from "${source}" is not allowed. Only Node.js built-in modules are permitted.`,
			);
		}
	}
}

/**
 * Reports statically identifiable secret reads that the manifest does not declare.
 *
 * Only direct `ctx.secrets.get("field")` calls with a simple, unescaped quoted
 * literal are inferred. Dynamic expressions, template literals, escape sequences,
 * bracket notation, and aliased contexts remain subject to runtime authorization.
 */
function validateSecretUsage(manifest: Record<string, unknown>, code: string): ValidationDetail[] {
	const declared = new Set<string>(declaredSecretFields(normalizeSecretsDeclaration(manifest.secrets)));
	const details: ValidationDetail[] = [];
	const reported = new Set<string>();
	for (const match of code.matchAll(SECRET_ACCESS_REGEX)) {
		const field = match[2];
		if (field === undefined || declared.has(field) || reported.has(field)) {
			continue;
		}
		reported.add(field);
		addError(
			details,
			"UNDECLARED_SECRET",
			`Code reads ctx.secrets.get("${field}") but it is not declared in manifest.secrets.required or manifest.secrets.optional`,
		);
	}
	return details;
}

function validateL3Contract(manifest: Record<string, unknown>, code: string, details: ValidationDetail[]): void {
	const runtime = normalizeRuntime(manifest.runtime as string | undefined);

	// Syntax check for JS-based runtimes.
	const syntaxError = checkJsSyntax(code, runtime);
	if (syntaxError) {
		details.push(syntaxError);
	}

	const contract = getExportContract(runtime);
	if (contract.requireDefault && !EXPORT_DEFAULT_REGEX.test(code)) {
		addError(
			details,
			"MISSING_EXPORT_DEFAULT",
			`${runtime === "browser" ? "Browser" : runtime} runtime command must contain \`export default\`${runtime === "browser" ? " async function" : ""}`,
		);
	}
	if (!contract.requireDefault && !contract.allowNamedCommand) {
		// Non-JS runtimes have no export contract requirements.
	} else if (!contract.requireDefault && contract.allowNamedCommand) {
		if (!EXPORT_DEFAULT_REGEX.test(code) && !EXPORT_COMMAND_REGEX.test(code)) {
			addError(
				details,
				"MISSING_EXPORT_DEFAULT",
				"Node runtime command must contain `export default` or `export const command` / `export function command`",
			);
		}
	}

	// Parameter consistency check (warning level).
	const parameters = manifest.parameters;
	const declaredNames = new Set<string>();
	if (Array.isArray(parameters)) {
		for (const param of parameters) {
			if (param && typeof param === "object" && typeof (param as Record<string, unknown>).name === "string") {
				declaredNames.add((param as Record<string, unknown>).name as string);
			}
		}
	}
	const paramMatches = code.matchAll(PARAM_ACCESS_REGEX);
	const usedNames = new Set<string>();
	for (const match of paramMatches) {
		if (match[1]) usedNames.add(match[1]);
	}
	for (const name of usedNames) {
		if (!declaredNames.has(name)) {
			addError(
				details,
				"UNDECLARED_PARAM",
				`Code accesses params.${name} but it is not declared in manifest.parameters`,
			);
		}
	}

	if (runtime === "browser") {
		// Only browser commands receive a secrets context; other runtimes reject secret declarations at L1.
		details.push(...validateSecretUsage(manifest, code));
	}

	const lineCount = code.split("\n").length;
	if (lineCount > 1000) {
		addError(
			details,
			"CODE_TOO_LONG",
			`Command entry file has ${lineCount} lines, exceeding the maximum of 1000 lines`,
		);
	}
}

function validateAssets(hasReadme: boolean, hasContext: boolean, details: ValidationDetail[]): void {
	if (!hasReadme) {
		addWarning(details, "MISSING_README", "README.md is missing from the command package");
	}
	if (!hasContext) {
		addWarning(details, "MISSING_CONTEXT", "context.md is missing from the command package");
	}
}

const EXPECTED_README_SECTIONS = ["## Description", "## Parameters", "## Usage"];
const EXPECTED_CONTEXT_SECTIONS = [
	"## Precipitation Background",
	"## Page Structure",
	"## Environment Dependencies",
	"## Failure Signals",
	"## Repair Clues",
	"## Value Assessment",
];

function validateDocumentContent(
	readmeContent: string | undefined,
	contextContent: string | undefined,
	details: ValidationDetail[],
): void {
	if (readmeContent !== undefined) {
		for (const section of EXPECTED_README_SECTIONS) {
			if (!readmeContent.includes(section)) {
				addWarning(details, "MISSING_README_SECTION", `README.md is missing expected section: ${section.slice(3)}`);
			}
		}
	}

	if (contextContent !== undefined) {
		for (const section of EXPECTED_CONTEXT_SECTIONS) {
			if (!contextContent.includes(section)) {
				addWarning(
					details,
					"MISSING_CONTEXT_SECTION",
					`context.md is missing expected section: ${section.slice(3)}`,
				);
			}
		}
	}
}

export interface ValidateCommandSourceInput {
	/** Raw parsed manifest (may be any JSON value). */
	manifest: unknown;
	/** Command source code as a string. */
	code: string;
	/** Whether README.md exists in the source directory. */
	hasReadme: boolean;
	/** Whether context.md exists in the source directory. */
	hasContext: boolean;
	/** Content of README.md for content-quality checks. */
	readmeContent?: string;
	/** Content of context.md for content-quality checks. */
	contextContent?: string;
	/** Expected domain when validating for create/install. */
	expectedDomain?: string;
	/** Expected action when validating for create/install. */
	expectedAction?: string;
}

/**
 * Performs layered validation on a command package.
 *
 * L1: Structure validation (manifest shape, types, consistency).
 * L2: Compliance validation (prohibited code patterns).
 * L3: Contract validation (runtime-specific code requirements).
 * Assets: Completeness warnings for README.md and context.md.
 *
 * Returns a flat array of validation details. Callers determine success/failure
 * by checking for any "error"-level detail.
 */
export function validateCommandSource(input: ValidateCommandSourceInput): ValidationDetail[] {
	const details: ValidationDetail[] = [];

	if (input.manifest === null || typeof input.manifest !== "object") {
		addError(details, "INVALID_MANIFEST", "Manifest must be a non-null object");
		return details;
	}

	const manifest = input.manifest as Record<string, unknown>;

	validateL1Structure(manifest, details, input.expectedDomain, input.expectedAction);
	validateL2Compliance(input.code, details);
	validateL3Contract(manifest, input.code, details);
	validateAssets(input.hasReadme, input.hasContext, details);
	validateDocumentContent(input.readmeContent, input.contextContent, details);

	return details;
}
