import type { Command } from "commander";
import { renderOutput } from "../../output/index.js";
import { getFormat } from "../shared.js";
import { renderSkillResults, renderSkillStatus } from "./render.js";
import { handleSkillInstall, handleSkillStatus, handleSkillUninstall } from "./service.js";

/** Registers skill sub-commands on the given program. */
export function registerSkillMeta(program: Command): void {
	const format = () => getFormat(program);
	const skill = program.command("skill").description("Install strategy docs to AI agent directories");

	skill
		.command("install")
		.description("Install WebSculpt skills to agent directories")
		.argument("[name]", "Skill name to install (e.g., capture, explore)")
		.option("-g, --global", "Install to global agent directories")
		.option("-a, --agents <agents>", "Target specific agents (claude,codex,agents,workbuddy,all)")
		.option("--from <path>", "Explicit skill source path")
		.option("--lang <lang>", "Language: en (default) or zh")
		.option("--force", "Replace existing installation")
		.action(
			async (
				name: string | undefined,
				options: { global?: boolean; agents?: string; from?: string; force?: boolean; lang?: string },
			) => {
				renderOutput(handleSkillInstall({ ...options, name }), format(), renderSkillResults);
			},
		);

	skill
		.command("uninstall")
		.description("Uninstall WebSculpt skills from agent directories")
		.argument("[name]", "Skill name to uninstall (e.g., capture, explore)")
		.option("-g, --global", "Uninstall from global agent directories")
		.option("-a, --agents <agents>", "Target specific agents")
		.action(async (name: string | undefined, options: { global?: boolean; agents?: string }) => {
			const result = handleSkillUninstall({ ...options, name });
			renderOutput(result, format(), renderSkillResults);
			if (result.success && result.results.every((r) => r.status === "not_found")) {
				process.exitCode = 1;
			}
		});

	skill
		.command("status")
		.description("Show skill installation status")
		.action(async () => {
			renderOutput(handleSkillStatus(), format(), renderSkillStatus);
		});
}
