import { describe, expect, it } from "vitest";
import type { RegistryIndex, ResolvedCommand } from "../../../../src/cli/engine/contract.js";
import { hasBuiltinRegistryDrift } from "../../../../src/cli/engine/registry.js";
import type { CommandManifest } from "../../../../src/types/index.js";

type IndexedEntry = RegistryIndex["commands"][number];

function manifest(overrides: Partial<CommandManifest> = {}): CommandManifest {
	return {
		id: "demo-login",
		domain: "demo",
		action: "login",
		description: "Demo login",
		parameters: [],
		requiresBrowser: true,
		runtime: "browser",
		...overrides,
	};
}

function indexed(m: CommandManifest, overrides: Partial<IndexedEntry> = {}): IndexedEntry {
	return { manifest: m, source: "builtin", runtime: "browser", ...overrides };
}

function scanned(m: CommandManifest, overrides: Partial<ResolvedCommand> = {}): ResolvedCommand {
	return {
		manifest: m,
		commandPath: `/tmp/builtin/${m.domain}/${m.action}/command.js`,
		source: "builtin",
		runtime: "browser",
		...overrides,
	};
}

describe("hasBuiltinRegistryDrift", () => {
	it("reports no drift when complete manifests match", () => {
		const m = manifest({ secrets: { required: ["username"], optional: ["totp"] } });
		expect(hasBuiltinRegistryDrift([indexed(m)], [scanned(m)])).toBe(false);
	});

	it("detects parameter definition changes", () => {
		const before = manifest({ parameters: [{ name: "limit", default: 10 }] });
		const after = manifest({ parameters: [{ name: "limit", default: 20 }] });
		expect(hasBuiltinRegistryDrift([indexed(before)], [scanned(after)])).toBe(true);
	});

	it("detects parameter array order changes", () => {
		const before = manifest({ parameters: [{ name: "a" }, { name: "b" }] });
		const after = manifest({ parameters: [{ name: "b" }, { name: "a" }] });
		expect(hasBuiltinRegistryDrift([indexed(before)], [scanned(after)])).toBe(true);
	});

	it("detects credential declaration changes", () => {
		const before = manifest({ secrets: { required: ["username"] } });
		const after = manifest({ secrets: { required: ["username", "password"] } });
		expect(hasBuiltinRegistryDrift([indexed(before)], [scanned(after)])).toBe(true);
	});

	it("detects changes to other manifest fields", () => {
		const before = manifest({ description: "Old description" });
		const after = manifest({ description: "New description" });
		expect(hasBuiltinRegistryDrift([indexed(before)], [scanned(after)])).toBe(true);
	});

	it("detects an added builtin command", () => {
		const first = manifest();
		const second = manifest({ id: "demo-logout", action: "logout" });
		expect(hasBuiltinRegistryDrift([indexed(first)], [scanned(first), scanned(second)])).toBe(true);
	});

	it("detects a removed builtin command", () => {
		const first = manifest();
		const second = manifest({ id: "demo-logout", action: "logout" });
		expect(hasBuiltinRegistryDrift([indexed(first), indexed(second)], [scanned(first)])).toBe(true);
	});

	it("detects a replaced builtin command with the same count", () => {
		const first = manifest();
		const other = manifest({ id: "demo-logout", action: "logout" });
		expect(hasBuiltinRegistryDrift([indexed(first)], [scanned(other)])).toBe(true);
	});

	it("detects runtime drift", () => {
		const m = manifest();
		expect(hasBuiltinRegistryDrift([indexed(m)], [scanned(m, { runtime: "node" })])).toBe(true);
	});

	it("treats an indexed user command as shadowing the packaged builtin", () => {
		const packaged = manifest({ description: "Packaged" });
		const override = manifest({ description: "User override" });
		expect(hasBuiltinRegistryDrift([indexed(override, { source: "user" })], [scanned(packaged)])).toBe(false);
	});

	it("ignores packaged builtin changes when a user command shadows it", () => {
		const packaged = manifest({ description: "Changed packaged definition" });
		const override = manifest({ description: "User override" });
		expect(hasBuiltinRegistryDrift([indexed(override, { source: "user" })], [scanned(packaged)])).toBe(false);
	});
});
