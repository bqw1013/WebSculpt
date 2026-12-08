import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveEntryFile } from "../../src/cli/runtime/index.js";
import type { CommandRuntime } from "../../src/types/index.js";

export interface UserCommandManifest {
	action: string;
	description: string;
	domain: string;
	id?: string;
	parameters?: Array<{
		name: string;
		description?: string;
		required?: boolean;
		default?: string | number | boolean;
		type?: "string" | "boolean";
	}>;
	runtime?: CommandRuntime;
	requiresBrowser: boolean;
	authRequired?: "required" | "not-required" | "unknown";
	secrets?: { required?: string[]; optional?: string[] };
}

export interface UserCommandPackage {
	manifest: UserCommandManifest;
	code: string;
	readme?: string;
	context?: string;
	evidence?: string;
}

export interface InstalledCommandOptions {
	domain: string;
	action: string;
	runtime?: CommandRuntime;
	description?: string;
	/** Entry file code; defaults to a minimal valid handler for the runtime. */
	code?: string;
	/** Extra manifest fields (parameters, secrets, ...); identity fields are always derived. */
	manifest?: Record<string, unknown>;
	/** README.md content; `null` omits the file, `undefined` writes the default. */
	readme?: string | null;
	/** context.md content; `null` omits the file, `undefined` writes the default. */
	context?: string | null;
	/** evidence.md content; `null` omits the file, `undefined` writes the default. */
	evidence?: string | null;
}

/**
 * Writes an installed command directory with the layout `command create`
 * produces, for import, finalize-conflict, and restore fixtures.
 *
 * @param commandsDir - Absolute user command library directory
 * @returns The absolute installed command directory
 */
export async function writeInstalledCommand(commandsDir: string, options: InstalledCommandOptions): Promise<string> {
	const runtime = options.runtime ?? "node";
	const { domain, action } = options;
	const commandDir = join(commandsDir, domain, action);
	await mkdir(commandDir, { recursive: true });

	const identity = { id: `${domain}-${action}`, domain, action, runtime };
	const manifest =
		options.manifest === undefined
			? {
					description: `Installed ${domain}/${action} command`,
					parameters: [],
					requiresBrowser: runtime === "browser",
					...(options.description === undefined ? {} : { description: options.description }),
					...identity,
				}
			: { ...options.manifest, ...identity };
	await writeFile(join(commandDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
	await writeFile(
		join(commandDir, resolveEntryFile(runtime)),
		options.code ??
			(runtime === "browser"
				? "export default async (page, params) => { return { ok: true }; };\n"
				: "export default async function(params) { return { ok: true }; }\n"),
		"utf8",
	);

	const defaultAssets: Record<"README.md" | "context.md" | "evidence.md", string> = {
		"README.md": `# ${domain}/${action}\n\nInstalled command.\n`,
		"context.md": `# Context\n\nInstalled ${domain}/${action} command.\n`,
		"evidence.md": `# Evidence: ${domain}/${action}

## Exploration Path

Checked the command library and found no overlap.

## Verified URLs

- https://example.com/api

## Structural Evidence

The API returns JSON with a "data" field.

## Failure Signals

Returns EMPTY_RESULT when no data is available.

## Capture Assessment

This command should be captured because it provides reusable data collection.
`,
	};
	const assets = {
		"README.md": options.readme === undefined ? defaultAssets["README.md"] : options.readme,
		"context.md": options.context === undefined ? defaultAssets["context.md"] : options.context,
		"evidence.md": options.evidence === undefined ? defaultAssets["evidence.md"] : options.evidence,
	};
	for (const [fileName, content] of Object.entries(assets)) {
		if (content !== null) {
			await writeFile(join(commandDir, fileName), content, "utf8");
		}
	}

	return commandDir;
}

/**
 * Installs a user command directly into an isolated home.
 *
 * It reproduces the installed layout of `command create` and drops the cached
 * registry index so the next CLI invocation rescans. Use it when an installed
 * command is setup rather than the behavior under test; installation and
 * validation rules stay covered by the `command create` and `command import`
 * tests. Fixture equivalence with `command create` is asserted by
 * `tests/e2e/command-registry-execution.test.ts`.
 *
 * @returns The installed command directory
 */
export async function installUserCommandPackage(homeDir: string, pkg: UserCommandPackage): Promise<string> {
	const commandDir = await writeInstalledCommand(join(homeDir, ".websculpt", "commands"), {
		domain: pkg.manifest.domain,
		action: pkg.manifest.action,
		runtime: pkg.manifest.runtime,
		code: pkg.code,
		manifest: pkg.manifest,
		readme: pkg.readme ?? null,
		context: pkg.context ?? null,
		evidence: pkg.evidence ?? null,
	});
	await rm(join(homeDir, ".websculpt", "registry-index.json"), { force: true });
	return commandDir;
}
