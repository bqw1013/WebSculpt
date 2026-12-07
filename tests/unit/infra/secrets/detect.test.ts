import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { detectKeepassxcExecutable } from "../../../../src/infra/secrets/detect.js";

interface Recorder {
	calls: string[];
	isExecutable: (path: string) => Promise<boolean>;
}

function executableSet(paths: string[]): Recorder {
	const available = new Set(paths);
	const calls: string[] = [];
	return {
		calls,
		isExecutable: async (path: string) => {
			calls.push(path);
			return available.has(path);
		},
	};
}

describe("detectKeepassxcExecutable on Windows", () => {
	it("prefers a PATH candidate and uses the ; delimiter without splitting drive letters", async () => {
		const recorder = executableSet([
			"C:\\Tools\\keepassxc-cli.EXE",
			"C:\\Program Files\\KeePassXC\\keepassxc-cli.exe",
		]);

		const detected = await detectKeepassxcExecutable({
			platform: "win32",
			env: {
				PATH: "C:\\Tools;D:\\Bin",
				PATHEXT: ".EXE;.CMD",
				ProgramFiles: "C:\\Program Files",
			},
			isExecutable: recorder.isExecutable,
		});

		expect(detected).toBe("C:\\Tools\\keepassxc-cli.EXE");
		expect(recorder.calls[0]).toBe("C:\\Tools\\keepassxc-cli.EXE");
	});

	it("does not split a PATH entry on a colon", async () => {
		const recorder = executableSet(["C:\\Tools:C:\\Other\\keepassxc-cli.EXE"]);

		const detected = await detectKeepassxcExecutable({
			platform: "win32",
			env: { PATH: "C:\\Tools:C:\\Other", PATHEXT: ".EXE" },
			isExecutable: recorder.isExecutable,
		});

		expect(detected).toBe("C:\\Tools:C:\\Other\\keepassxc-cli.EXE");
		expect(recorder.calls).toEqual(["C:\\Tools:C:\\Other\\keepassxc-cli.EXE"]);
	});

	it("follows PATHEXT order when resolving executable names", async () => {
		const recorder = executableSet(["C:\\Tools\\keepassxc-cli.CMD"]);

		const detected = await detectKeepassxcExecutable({
			platform: "win32",
			env: { PATH: "C:\\Tools", PATHEXT: ".CMD" },
			isExecutable: recorder.isExecutable,
		});

		expect(detected).toBe("C:\\Tools\\keepassxc-cli.CMD");
	});

	it("checks ProgramFiles, ProgramFiles(x86), and LocalAppData after PATH", async () => {
		const recorder = executableSet(["C:\\Users\\me\\AppData\\Local\\Programs\\KeePassXC\\keepassxc-cli.exe"]);

		const detected = await detectKeepassxcExecutable({
			platform: "win32",
			env: {
				PATH: "C:\\Empty",
				PATHEXT: ".EXE",
				ProgramFiles: "C:\\Program Files",
				"ProgramFiles(x86)": "C:\\Program Files (x86)",
				LocalAppData: "C:\\Users\\me\\AppData\\Local",
			},
			isExecutable: recorder.isExecutable,
		});

		expect(detected).toBe("C:\\Users\\me\\AppData\\Local\\Programs\\KeePassXC\\keepassxc-cli.exe");
		expect(recorder.calls).toEqual([
			"C:\\Empty\\keepassxc-cli.EXE",
			"C:\\Program Files\\KeePassXC\\keepassxc-cli.exe",
			"C:\\Program Files (x86)\\KeePassXC\\keepassxc-cli.exe",
			"C:\\Users\\me\\AppData\\Local\\Programs\\KeePassXC\\keepassxc-cli.exe",
		]);
	});

	it("ignores an empty LocalAppData instead of producing a relative candidate", async () => {
		const recorder = executableSet([]);

		const detected = await detectKeepassxcExecutable({
			platform: "win32",
			env: { PATH: "", LocalAppData: "" },
			isExecutable: recorder.isExecutable,
		});

		expect(detected).toBeNull();
		expect(recorder.calls).toEqual([]);
	});
});

describe("detectKeepassxcExecutable on macOS", () => {
	it("prefers PATH over the Applications bundle", async () => {
		const recorder = executableSet([
			"/usr/local/bin/keepassxc-cli",
			"/Applications/KeePassXC.app/Contents/MacOS/keepassxc-cli",
		]);

		const detected = await detectKeepassxcExecutable({
			platform: "darwin",
			env: { PATH: "/usr/local/bin" },
			isExecutable: recorder.isExecutable,
		});

		expect(detected).toBe("/usr/local/bin/keepassxc-cli");
	});

	it("falls back to the platform default locations in order", async () => {
		const recorder = executableSet(["/opt/homebrew/bin/keepassxc-cli"]);

		const detected = await detectKeepassxcExecutable({
			platform: "darwin",
			env: { PATH: "/nowhere" },
			isExecutable: recorder.isExecutable,
		});

		expect(detected).toBe("/opt/homebrew/bin/keepassxc-cli");
		expect(recorder.calls).toContain("/Applications/KeePassXC.app/Contents/MacOS/keepassxc-cli");
	});
});

describe("detectKeepassxcExecutable on Linux", () => {
	it("uses the : delimiter and skips relative PATH entries", async () => {
		const recorder = executableSet(["/usr/bin/keepassxc-cli"]);

		const detected = await detectKeepassxcExecutable({
			platform: "linux",
			env: { PATH: "relative/bin:/usr/bin" },
			isExecutable: recorder.isExecutable,
		});

		expect(detected).toBe("/usr/bin/keepassxc-cli");
		expect(recorder.calls[0]).toBe("/usr/bin/keepassxc-cli");
	});

	it("checks /usr/local/bin and /snap/bin defaults", async () => {
		const recorder = executableSet(["/snap/bin/keepassxc-cli"]);

		const detected = await detectKeepassxcExecutable({
			platform: "linux",
			env: { PATH: "" },
			isExecutable: recorder.isExecutable,
		});

		expect(detected).toBe("/snap/bin/keepassxc-cli");
		expect(recorder.calls).toEqual([
			"/usr/bin/keepassxc-cli",
			"/usr/local/bin/keepassxc-cli",
			"/snap/bin/keepassxc-cli",
		]);
	});
});

describe("detectKeepassxcExecutable edge cases", () => {
	it("returns null when no candidate is usable", async () => {
		const recorder = executableSet([]);

		await expect(
			detectKeepassxcExecutable({
				platform: "linux",
				env: { PATH: "/usr/bin" },
				isExecutable: recorder.isExecutable,
			}),
		).resolves.toBeNull();
	});
	it("continues after a candidate fails the execution check", async () => {
		const recorder = executableSet(["/usr/local/bin/keepassxc-cli"]);

		const detected = await detectKeepassxcExecutable({
			platform: "linux",
			env: { PATH: "/usr/bin" },
			isExecutable: recorder.isExecutable,
		});

		expect(detected).toBe("/usr/local/bin/keepassxc-cli");
		expect(recorder.calls[0]).toBe("/usr/bin/keepassxc-cli");
	});

	it("does not mutate the supplied environment", async () => {
		const env: NodeJS.ProcessEnv = { PATH: "/usr/bin", PATHEXT: ".EXE" };
		const snapshot = { ...env };

		await detectKeepassxcExecutable({
			platform: "linux",
			env,
			isExecutable: executableSet(["/usr/bin/keepassxc-cli"]).isExecutable,
		});

		expect(env).toEqual(snapshot);
	});
});

describe("default filesystem checks", () => {
	const tempDirs: string[] = [];

	afterEach(async () => {
		await Promise.all(tempDirs.splice(0).map(async (dir) => await rm(dir, { recursive: true, force: true })));
	});

	it("rejects a directory and accepts a regular executable file", async () => {
		const dir = await mkdtemp(join(tmpdir(), "ws-detect-"));
		tempDirs.push(dir);
		const name = process.platform === "win32" ? "keepassxc-cli.EXE" : "keepassxc-cli";
		const candidate = join(dir, name);
		const env: NodeJS.ProcessEnv = { PATH: dir, PATHEXT: ".EXE" };

		await mkdir(candidate);
		await expect(detectKeepassxcExecutable({ platform: process.platform, env })).resolves.not.toBe(candidate);

		await rm(candidate, { recursive: true });
		await writeFile(candidate, "", "utf8");
		if (process.platform !== "win32") {
			await chmod(candidate, 0o755);
		}
		await expect(detectKeepassxcExecutable({ platform: process.platform, env })).resolves.toBe(candidate);
	});
});
