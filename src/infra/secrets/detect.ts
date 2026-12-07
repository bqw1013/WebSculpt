import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { posix, win32 } from "node:path";

const CLI_NAME = "keepassxc-cli";
const DEFAULT_WINDOWS_EXTENSIONS = [".exe"];

/**
 * Overridable platform, environment, and filesystem checks for
 * {@link detectKeepassxcExecutable}.
 */
export interface DetectKeepassxcExecutableOptions {
	/** Target platform; defaults to the running platform. */
	platform?: NodeJS.Platform;
	/** Environment supplying `PATH`, `PATHEXT`, and default install roots. */
	env?: NodeJS.ProcessEnv;
	/** Whether a candidate path may be executed; defaults to an fs access check. */
	isExecutable?: (path: string) => Promise<boolean>;
}

type PathApi = typeof win32;

function pathApi(platform: NodeJS.Platform): PathApi {
	return platform === "win32" ? win32 : posix;
}

async function canExecute(path: string, platform: NodeJS.Platform): Promise<boolean> {
	try {
		if (!(await stat(path)).isFile()) {
			return false;
		}
		// Windows has no POSIX execute bit, so only file existence is meaningful there.
		await access(path, platform === "win32" ? constants.F_OK : constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

function executableNames(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
	if (platform !== "win32") {
		return [CLI_NAME];
	}
	const extensions = env.PATHEXT?.split(";").filter((extension) => extension.length > 0);
	return (extensions && extensions.length > 0 ? extensions : DEFAULT_WINDOWS_EXTENSIONS).map(
		(extension) => `${CLI_NAME}${extension}`,
	);
}

function pathCandidates(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
	const api = pathApi(platform);
	const delimiter = platform === "win32" ? ";" : ":";
	const names = executableNames(platform, env);
	return (env.PATH ?? "")
		.split(delimiter)
		.filter((directory) => api.isAbsolute(directory))
		.flatMap((directory) => names.map((name) => api.join(directory, name)));
}

function defaultCandidates(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
	const api = pathApi(platform);
	switch (platform) {
		case "win32": {
			const localAppData =
				env.LocalAppData === undefined || env.LocalAppData.length === 0
					? undefined
					: api.join(env.LocalAppData, "Programs");
			const roots = [env.ProgramFiles, env["ProgramFiles(x86)"], localAppData];
			return roots
				.filter((root): root is string => root !== undefined && api.isAbsolute(root))
				.map((root) => api.join(root, "KeePassXC", `${CLI_NAME}.exe`));
		}
		case "darwin":
			return [
				"/Applications/KeePassXC.app/Contents/MacOS/keepassxc-cli",
				"/opt/homebrew/bin/keepassxc-cli",
				"/usr/local/bin/keepassxc-cli",
			];
		default:
			return ["/usr/bin/keepassxc-cli", "/usr/local/bin/keepassxc-cli", "/snap/bin/keepassxc-cli"];
	}
}

/**
 * Detects a usable `keepassxc-cli` path for the target platform.
 *
 * PATH entries are checked first, then well-known install locations. PATH
 * entries must be absolute, and Windows candidates follow `PATHEXT`. The
 * function only inspects candidate files; it never mutates the environment or
 * installs anything. Returns the first usable absolute path, or `null`.
 */
export async function detectKeepassxcExecutable(
	options: DetectKeepassxcExecutableOptions = {},
): Promise<string | null> {
	const platform = options.platform ?? process.platform;
	const env = options.env ?? process.env;
	const isExecutable = options.isExecutable ?? ((path: string) => canExecute(path, platform));

	for (const candidate of [...pathCandidates(platform, env), ...defaultCandidates(platform, env)]) {
		if (await isExecutable(candidate)) {
			return candidate;
		}
	}
	return null;
}
