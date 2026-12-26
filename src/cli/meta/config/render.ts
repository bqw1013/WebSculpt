import type { CommandSuccessBase } from "../../output/types.js";

/** Successful result of `config init`. */
export interface ConfigInitResult extends CommandSuccessBase {
	message: string;
}

/** Prints the `config init` success message. */
export function renderConfigInit(result: ConfigInitResult): void {
	console.log(result.message);
}
