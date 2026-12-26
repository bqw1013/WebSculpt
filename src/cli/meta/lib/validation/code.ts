import { builtinModules } from "node:module";
import { declaredSecretFields, normalizeSecretsDeclaration } from "../../../../infra/secrets/declaration.js";
import type { ValidationDetail } from "../../../../types/index.js";
import { getExportContract, isJsBased, normalizeRuntime } from "../../../runtime/index.js";
import { addValidationError } from "./manifest.js";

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

/**
 * Validates command source compliance and runtime-specific code contracts.
 *
 * Runs L2 compliance checks (temporary references, browser connection keywords,
 * inline imports, import whitelist) followed by L3 code checks (syntax, exports,
 * parameters, secret usage, and file length).
 *
 * @param manifest Parsed manifest used for runtime, parameters, and secrets checks.
 * @param code Command entry source code.
 * @param details Shared list receiving validation details in deterministic order.
 */
export function validateCommandCode(
	manifest: Record<string, unknown>,
	code: string,
	details: ValidationDetail[],
): void {
	validateCodeCompliance(code, details);
	validateCodeContract(manifest, code, details);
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

function validateCodeCompliance(code: string, details: ValidationDetail[]): void {
	if (TEMP_REF_REGEX.test(code)) {
		addValidationError(
			details,
			"TEMP_REF_FOUND",
			"Command code contains temporary snapshot references (e.g., e1, e15)",
		);
	}
	for (const keyword of BROWSER_KEYWORDS) {
		// Simple word-boundary check to avoid false positives in substrings.
		const regex = new RegExp(`\\b${keyword}\\b`);
		if (regex.test(code)) {
			addValidationError(
				details,
				"BROWSER_CONNECTION_FORBIDDEN",
				`Command code contains forbidden browser connection keyword: "${keyword}"`,
			);
		}
	}
	if (INLINE_IMPORT_REGEX.test(code)) {
		addValidationError(
			details,
			"INLINE_IMPORT_FORBIDDEN",
			"Command code contains inline dynamic import (`await import(...)`)",
		);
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
			addValidationError(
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
		addValidationError(
			details,
			"UNDECLARED_SECRET",
			`Code reads ctx.secrets.get("${field}") but it is not declared in manifest.secrets.required or manifest.secrets.optional`,
		);
	}
	return details;
}

function validateCodeContract(manifest: Record<string, unknown>, code: string, details: ValidationDetail[]): void {
	const runtime = normalizeRuntime(manifest.runtime as string | undefined);

	// Syntax check for JS-based runtimes.
	const syntaxError = checkJsSyntax(code, runtime);
	if (syntaxError) {
		details.push(syntaxError);
	}

	const contract = getExportContract(runtime);
	if (contract.requireDefault && !EXPORT_DEFAULT_REGEX.test(code)) {
		addValidationError(
			details,
			"MISSING_EXPORT_DEFAULT",
			`${runtime === "browser" ? "Browser" : runtime} runtime command must contain \`export default\`${runtime === "browser" ? " async function" : ""}`,
		);
	}
	if (!contract.requireDefault && contract.allowNamedCommand) {
		if (!EXPORT_DEFAULT_REGEX.test(code) && !EXPORT_COMMAND_REGEX.test(code)) {
			addValidationError(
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
			addValidationError(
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
		addValidationError(
			details,
			"CODE_TOO_LONG",
			`Command entry file has ${lineCount} lines, exceeding the maximum of 1000 lines`,
		);
	}
}
