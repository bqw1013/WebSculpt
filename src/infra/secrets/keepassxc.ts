import type { SecretField } from "../../types/index.js";
import { detectKeepassxcExecutable } from "./detect.js";
import { assertReadableFile, isKeePassxcProcessError, type KeepassxcProcessResult, runKeepassxc } from "./process.js";
import {
	type KeepassxcSecretsConfig,
	type SecretEntry,
	type SecretFieldValues,
	type SecretsBackend,
	secretsUnavailable,
} from "./types.js";

/** Injected process runner, overridable in tests. */
export type KeepassxcRunner = typeof runKeepassxc;

/** Options for {@link createKeepassxcBackend}. */
export interface KeepassxcBackendOptions {
	config: KeepassxcSecretsConfig;
	run?: KeepassxcRunner;
	/** Detection hook used to suggest an executable when PATH lookup fails. */
	detectExecutable?: () => Promise<string | null>;
}

function splitOutput(stdout: string): string[] {
	return stdout.replaceAll("\r", "").split("\n");
}

/** Parses `ls` output into direct child entry titles, skipping groups and empty markers. */
function parseChildEntries(stdout: string): string[] {
	const titles: string[] = [];
	for (const line of splitOutput(stdout)) {
		const title = line.trim();
		if (!title || title.endsWith("/") || /^\[.*\]$/.test(title)) continue;
		titles.push(title);
	}
	return titles;
}

/** Reports whether `show --all` output contains a TOTP configuration attribute. */
function hasTotpAttribute(stdout: string): boolean {
	return /^otp:\s*\S/im.test(stdout);
}

function parseAttributeValues(stdout: string, fields: SecretField[]): SecretFieldValues {
	const lines = splitOutput(stdout);
	// Drop the single trailing newline artifact; internal empty lines are data.
	if (lines.at(-1) === "") {
		lines.pop();
	}
	if (lines.length > fields.length) {
		// A multi-line value cannot be mapped back to field positions safely.
		throw secretsUnavailable("KeePassXC returned a multi-line credential value, which is not supported.");
	}
	if (lines.length < fields.length) {
		throw secretsUnavailable("KeePassXC returned fewer credential fields than requested.");
	}
	const values: SecretFieldValues = {};
	for (let index = 0; index < fields.length; index++) {
		const field = fields[index];
		const line = lines[index];
		if (field === undefined || line === undefined) continue;
		if (line.length > 0) {
			values[field] = line;
		}
	}
	return values;
}

function parseTotpCode(stdout: string): string | null {
	for (const line of splitOutput(stdout)) {
		const value = line.trim();
		if (!value) continue;
		return /^\d{6,8}$/.test(value) ? value : null;
	}
	return null;
}

function createExecutableNotFoundMessage(executable: string | undefined, detected: string | null): string {
	if (executable !== undefined) {
		return `KeePassXC CLI not found at "${executable}". Update it with "websculpt secret config set --executable <path>".`;
	}
	if (detected !== null) {
		return `KeePassXC CLI "keepassxc-cli" was not found on PATH. Use the detected installation: run 'websculpt secret config set --executable "${detected}"'.`;
	}
	return 'KeePassXC CLI "keepassxc-cli" was not found on PATH. Install KeePassXC or run "websculpt secret config set --executable <path>".';
}

/**
 * Creates a KeePassXC backend that locates entries before reading values.
 *
 * All CLI details, output parsing, and error classification stay in this
 * adapter; raw stdout/stderr never leave it.
 */
export function createKeepassxcBackend(options: KeepassxcBackendOptions): SecretsBackend {
	const { config } = options;
	const run = options.run ?? runKeepassxc;
	const detectExecutable = options.detectExecutable ?? detectKeepassxcExecutable;

	const baseArgs = ["-q", "-k", config.keyfile, "--no-password"];

	function entryPath(domain: string): string {
		return config.group ? `${config.group}/${domain}` : domain;
	}

	function precheck(): void {
		try {
			assertReadableFile(config.database, "the KeePassXC database");
			assertReadableFile(config.keyfile, "the KeePassXC keyfile");
		} catch (error) {
			if (isKeePassxcProcessError(error)) {
				throw secretsUnavailable(error.message);
			}
			throw error;
		}
	}

	async function execute(
		args: string[],
		signal: AbortSignal | undefined,
		action: string,
	): Promise<KeepassxcProcessResult> {
		let result: KeepassxcProcessResult;
		try {
			result = await run({ executable: config.executable, args, signal });
		} catch (error) {
			if (isKeePassxcProcessError(error)) {
				if (error.reason === "aborted") throw error;
				if (error.reason === "executable_missing") {
					const detected = error.executable === undefined ? await detectExecutable() : null;
					throw secretsUnavailable(createExecutableNotFoundMessage(error.executable, detected));
				}
				throw secretsUnavailable(error.message);
			}
			throw secretsUnavailable(`KeePassXC failed while trying to ${action}.`);
		}
		if (result.exitCode !== 0) {
			throw secretsUnavailable(
				`KeePassXC could not ${action}. Check whether the database requires a master password, whether the keyfile matches, and whether the configured group exists.`,
			);
		}
		return result;
	}

	async function listChildEntries(signal?: AbortSignal): Promise<string[]> {
		const args = ["ls", ...baseArgs, config.database];
		if (config.group) args.push(config.group);
		const result = await execute(args, signal, "list database entries");
		return parseChildEntries(result.stdout);
	}

	async function readAttributeValues(
		domain: string,
		fields: SecretField[],
		signal?: AbortSignal,
	): Promise<SecretFieldValues> {
		const args = ["show", ...baseArgs];
		for (const field of fields) {
			args.push("-a", field);
		}
		args.push(config.database, entryPath(domain));
		const result = await execute(args, signal, `read fields from "${domain}"`);
		return parseAttributeValues(result.stdout, fields);
	}

	async function hasTotp(domain: string, signal?: AbortSignal): Promise<boolean> {
		const args = ["show", ...baseArgs, "--all", config.database, entryPath(domain)];
		const result = await execute(args, signal, `inspect "${domain}"`);
		return hasTotpAttribute(result.stdout);
	}

	async function generateTotp(domain: string, signal?: AbortSignal): Promise<string> {
		const args = ["show", ...baseArgs, "-t", config.database, entryPath(domain)];
		const result = await execute(args, signal, `generate a TOTP for "${domain}"`);
		const code = parseTotpCode(result.stdout);
		if (!code) {
			throw secretsUnavailable(`KeePassXC returned an unexpected TOTP value for "${domain}".`);
		}
		return code;
	}

	return {
		async probe(signal) {
			precheck();
			await listChildEntries(signal);
		},

		async listEntries(signal) {
			precheck();
			const titles = await listChildEntries(signal);
			const entries: SecretEntry[] = [];
			for (const title of titles) {
				const values = await readAttributeValues(title, ["username", "password"], signal);
				const fields: SecretField[] = [];
				if (values.username !== undefined) fields.push("username");
				if (values.password !== undefined) fields.push("password");
				if (await hasTotp(title, signal)) fields.push("totp");
				entries.push({ domain: title, fields });
			}
			return entries;
		},

		async readDomain(domain, fields, signal) {
			precheck();
			const titles = await listChildEntries(signal);
			const matches = titles.filter((title) => title === domain);
			if (matches.length === 0) {
				return { status: "missing", values: {}, missing: [...fields] };
			}
			if (matches.length > 1) {
				return { status: "duplicate", values: {}, missing: [...fields] };
			}

			const values: SecretFieldValues = {};
			const missing: SecretField[] = [];

			const staticFields = fields.filter((field) => field !== "totp");
			if (staticFields.length > 0) {
				const read = await readAttributeValues(domain, staticFields, signal);
				for (const field of staticFields) {
					const value = read[field];
					if (value === undefined) {
						missing.push(field);
					} else {
						values[field] = value;
					}
				}
			}

			if (fields.includes("totp")) {
				if (await hasTotp(domain, signal)) {
					values.totp = await generateTotp(domain, signal);
				} else {
					missing.push("totp");
				}
			}

			return { status: "ok", values, missing };
		},
	};
}
