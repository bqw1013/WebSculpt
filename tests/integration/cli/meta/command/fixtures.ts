import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** A node command body that satisfies the export contract. */
export const NODE_COMMAND_CODE = "export default async function(params) { return { ok: true }; }\n";

/** README content containing every section the validator expects. */
export const COMPLETE_README =
	"# Command\n\n## Description\n\n## Parameters\n\n## Return Value\n\n## Usage\n\n## Common Error Codes\n";

/** Context content containing every section the validator expects. */
export const COMPLETE_CONTEXT =
	"## Precipitation Background\n\n## Value Assessment\n\n## Page Structure\n\n## Environment Dependencies\n\n## Failure Signals\n\n## Repair Clues\n";

/** Input files for {@link writeCommandFiles}. */
export interface CommandFiles {
	manifest: Record<string, unknown>;
	code: string;
	readme?: string;
	context?: string;
	evidence?: string;
	/** Entry file name; defaults to `command.js`. */
	entryFile?: string;
}

/**
 * Returns a complete node manifest for the given identity.
 *
 * Overrides are applied last so tests can change one field without restating the rest.
 */
export function commandManifest(
	domain: string,
	action: string,
	overrides: Record<string, unknown> = {},
): Record<string, unknown> {
	return {
		id: `${domain}-${action}`,
		domain,
		action,
		description: `${domain} ${action} command`,
		parameters: [],
		runtime: "node",
		requiresBrowser: false,
		...overrides,
	};
}

/** Writes a command package under `baseDir/<relativeDir>` and returns its absolute path. */
export async function writeCommandFiles(baseDir: string, relativeDir: string, files: CommandFiles): Promise<string> {
	const dirPath = join(baseDir, relativeDir);
	await mkdir(dirPath, { recursive: true });
	await writeFile(join(dirPath, "manifest.json"), JSON.stringify(files.manifest, null, 2), "utf8");
	await writeFile(join(dirPath, files.entryFile ?? "command.js"), files.code, "utf8");
	if (files.readme !== undefined) {
		await writeFile(join(dirPath, "README.md"), files.readme, "utf8");
	}
	if (files.context !== undefined) {
		await writeFile(join(dirPath, "context.md"), files.context, "utf8");
	}
	if (files.evidence !== undefined) {
		await writeFile(join(dirPath, "evidence.md"), files.evidence, "utf8");
	}
	return dirPath;
}

/** Reads and parses a JSON file. */
export async function readJsonFile<T>(filePath: string): Promise<T> {
	return JSON.parse(await readFile(filePath, "utf8")) as T;
}
