import type { Command } from "commander";
import { mergeSecretsConfig, readSecretsConfig, type SecretsConfigUpdate } from "../../../infra/secrets/config.js";
import { clearSecretsConfig, writeSecretsConfig } from "../../../infra/secrets/config-store.js";
import { detectKeepassxcExecutable } from "../../../infra/secrets/detect.js";
import { createKeepassxcBackend } from "../../../infra/secrets/keepassxc.js";
import type { KeepassxcSecretsConfig, SecretsBackend } from "../../../infra/secrets/types.js";
import { renderOutput } from "../../output/index.js";
import type { OutputFormat } from "../../output/types.js";
import {
	renderSecretConfigClear,
	renderSecretConfigSet,
	renderSecretConfigShow,
	type SecretCommandFailure,
	type SecretConfigClearResult,
	type SecretConfigSetResult,
	type SecretConfigShowResult,
} from "./render.js";
import { secretFailureResult } from "./shared.js";

/**
 * Path and dependency overrides for the configuration handlers; production uses
 * the real config file, detector, and backend.
 */
export interface SecretConfigOptions {
	/** Overrides the global config file path. */
	configPath?: string;
	/** Backend factory used only for the pre-write probe. */
	createBackend?: (config: KeepassxcSecretsConfig) => Pick<SecretsBackend, "probe">;
	/** Overrides executable detection. */
	detectExecutable?: () => Promise<string | null>;
}

/**
 * Builds the `secret config` result.
 *
 * A missing file or missing `secrets` field is a successful "not configured"
 * state; an invalid document or invalid secrets structure fails instead of
 * being silently treated as unconfigured.
 */
export async function handleSecretConfigShow(
	options: SecretConfigOptions = {},
): Promise<SecretConfigShowResult | SecretCommandFailure> {
	try {
		const config = await readSecretsConfig(options.configPath);
		if (config === null) {
			return { success: true, configured: false };
		}
		return { success: true, configured: true, config };
	} catch (error: unknown) {
		return secretFailureResult(error);
	}
}

/** Field updates accepted by `secret config set`; paths may use `~` or be relative. */
export interface SecretConfigSetInput extends SecretsConfigUpdate {
	/** Defaults to true; false writes without probing the vault. */
	verify?: boolean;
}

/**
 * Builds the `secret config set` result.
 *
 * The candidate configuration is merged and validated first. When neither the
 * input nor the existing configuration provides an executable (and none is
 * being cleared), a detected path is filled in before probing. Unless
 * verification is skipped, the configuration is probed before any write; a
 * failure leaves the existing file untouched. Only a successful probe (or an
 * explicit skip) commits the file.
 */
export async function handleSecretConfigSet(
	input: SecretConfigSetInput,
	options: SecretConfigOptions = {},
): Promise<SecretConfigSetResult | SecretCommandFailure> {
	const { verify = true, ...update } = input;
	try {
		const existing = await readSecretsConfig(options.configPath);
		const candidate = mergeSecretsConfig(existing, update);
		// Fill in a detected CLI only when the user neither configured nor cleared one.
		const detectedExecutable =
			candidate.executable === undefined && !update.clearExecutable
				? await (options.detectExecutable ?? detectKeepassxcExecutable)()
				: null;
		const config =
			detectedExecutable === null
				? candidate
				: mergeSecretsConfig(existing, { ...update, executable: detectedExecutable });

		if (verify) {
			const createBackend =
				options.createBackend ?? ((config: KeepassxcSecretsConfig) => createKeepassxcBackend({ config }));
			await createBackend(config).probe();
		}

		await writeSecretsConfig(config, options.configPath);
		const result: SecretConfigSetResult = {
			success: true,
			config,
			verified: verify,
			...(detectedExecutable === null ? {} : { detectedExecutable }),
		};
		return result;
	} catch (error: unknown) {
		return secretFailureResult(error);
	}
}

/**
 * Builds the `secret config clear` result.
 *
 * Clearing is idempotent: an absent file or absent `secrets` field succeeds
 * without writing. An invalid `secrets` structure is removed rather than
 * blocking the repair path.
 */
export async function handleSecretConfigClear(
	options: SecretConfigOptions = {},
): Promise<SecretConfigClearResult | SecretCommandFailure> {
	try {
		const cleared = await clearSecretsConfig(options.configPath);
		const result: SecretConfigClearResult = { success: true, cleared };
		return result;
	} catch (error: unknown) {
		return secretFailureResult(error);
	}
}

interface SecretConfigSetCliOptions {
	database?: string;
	keyfile?: string;
	group?: string;
	executable?: string;
	clearGroup?: boolean;
	clearExecutable?: boolean;
	verify?: boolean;
}

/** Registers `secret config`, `secret config set`, and `secret config clear`. */
export function registerSecretConfig(group: Command, format: () => OutputFormat): void {
	const config = group
		.command("config")
		.description("Show, set, or clear the KeePassXC secrets configuration")
		.action(async () => {
			renderOutput(await handleSecretConfigShow(), format(), renderSecretConfigShow);
		});

	config
		.command("set")
		.description("Write or update the KeePassXC secrets configuration")
		.option("--database <path>", "Path to the .kdbx database")
		.option("--keyfile <path>", "Path to the .keyx keyfile")
		.option("--group <name>", "Group whose direct children are searched")
		.option("--executable <path>", "Path to keepassxc-cli")
		.option("--clear-group", "Remove the configured group")
		.option("--clear-executable", "Remove the configured executable without re-detecting it")
		.option("--no-verify", "Write without checking files or probing KeePassXC")
		.action(async (options: SecretConfigSetCliOptions) => {
			renderOutput(
				await handleSecretConfigSet({
					database: options.database,
					keyfile: options.keyfile,
					group: options.group,
					executable: options.executable,
					clearGroup: options.clearGroup,
					clearExecutable: options.clearExecutable,
					verify: options.verify,
				}),
				format(),
				renderSecretConfigSet,
			);
		});

	config
		.command("clear")
		.description("Remove the secrets configuration")
		.action(async () => {
			renderOutput(await handleSecretConfigClear(), format(), renderSecretConfigClear);
		});
}
