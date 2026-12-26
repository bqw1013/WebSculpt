import type { Command } from "commander";
import { initStore } from "../../infra/store.js";
import { renderOutput } from "../output/index.js";
import type { ConfigInitResult } from "./config/render.js";
import { renderConfigInit } from "./config/render.js";
import { getFormat } from "./shared.js";

/** Initializes the WebSculpt environment and returns a normalized result. */
export async function handleConfigInit(): Promise<ConfigInitResult> {
	await initStore();
	return {
		success: true,
		message: "WebSculpt initialized.",
	};
}

/** Registers the `config init` sub-command on the given program. */
export function registerConfigMeta(program: Command): void {
	const format = (): "human" | "json" => getFormat(program);
	const cfg = program.command("config").description("Initialize and manage CLI configuration");
	cfg.command("init")
		.description("Initialize ~/.websculpt with config.json and log.jsonl")
		.action(async () => {
			renderOutput(await handleConfigInit(), format(), renderConfigInit);
		});
}
