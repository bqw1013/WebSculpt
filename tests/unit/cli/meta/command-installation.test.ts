import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	CommandInstallationError,
	installCommand,
	planCommandInstallation,
} from "../../../../src/cli/meta/lib/command-installation.js";

const WORK_ROOT = join("/virtual/home", ".websculpt");
const WORK_DIR = join(WORK_ROOT, "import-test");
const STAGED_DIR = join(WORK_DIR, "staged");
const BACKUP_DIR = join(WORK_DIR, "backup");
const SOURCE_DIR = join("/virtual/package", "notes", "save");
const TARGET_DIR = join(WORK_ROOT, "commands", "notes", "save");

const mocks = vi.hoisted(() => ({
	copyFile: vi.fn(),
	mkdir: vi.fn(),
	mkdtemp: vi.fn(),
	readdir: vi.fn(),
	rename: vi.fn(),
	rm: vi.fn(),
	stat: vi.fn(),
	utimes: vi.fn(),
}));

vi.mock("node:fs/promises", () => mocks);

function fileEntry(name: string): { name: string; isFile: () => boolean } {
	return { name, isFile: () => true };
}

function directoryEntry(name: string): { name: string; isFile: () => boolean } {
	return { name, isFile: () => false };
}

function errno(code: string): NodeJS.ErrnoException {
	const err = new Error(code) as NodeJS.ErrnoException;
	err.code = code;
	return err;
}

async function rejectionOf(promise: Promise<unknown>): Promise<CommandInstallationError> {
	try {
		await promise;
	} catch (err) {
		if (err instanceof CommandInstallationError) return err;
		throw err;
	}
	throw new Error("Expected the installation to fail");
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.mkdir.mockResolvedValue(undefined);
	mocks.mkdtemp.mockResolvedValue(WORK_DIR);
	mocks.readdir.mockResolvedValue([fileEntry("manifest.json"), fileEntry("command.js"), directoryEntry("nested")]);
	mocks.copyFile.mockResolvedValue(undefined);
	mocks.utimes.mockResolvedValue(undefined);
	mocks.rename.mockResolvedValue(undefined);
	mocks.rm.mockResolvedValue(undefined);
});

describe("planCommandInstallation", () => {
	it("plans a fresh install when the target is missing", async () => {
		mocks.stat.mockRejectedValue(errno("ENOENT"));

		await expect(planCommandInstallation(TARGET_DIR, { force: false })).resolves.toBe("installed");
	});

	it("plans a skip when the target exists without force", async () => {
		mocks.stat.mockResolvedValue({});

		await expect(planCommandInstallation(TARGET_DIR, { force: false })).resolves.toBe("skipped");
	});

	it("plans an overwrite when the target exists with force", async () => {
		mocks.stat.mockResolvedValue({});

		await expect(planCommandInstallation(TARGET_DIR, { force: true })).resolves.toBe("overwritten");
	});

	it("rejects with a check error instead of treating non-ENOENT failures as missing", async () => {
		mocks.stat.mockRejectedValue(errno("EACCES"));

		const error = await rejectionOf(planCommandInstallation(TARGET_DIR, { force: false }));

		expect(error.stage).toBe("check");
		expect(error.message).toContain("EACCES");
	});
});

describe("installCommand", () => {
	it("returns skipped without staging when an existing command is not forced", async () => {
		mocks.stat.mockResolvedValue({});

		await expect(installCommand(SOURCE_DIR, TARGET_DIR, { force: false, workRoot: WORK_ROOT })).resolves.toBe(
			"skipped",
		);

		expect(mocks.mkdtemp).not.toHaveBeenCalled();
		expect(mocks.readdir).not.toHaveBeenCalled();
		expect(mocks.rename).not.toHaveBeenCalled();
	});

	it("installs a new command from top-level regular files only", async () => {
		mocks.stat.mockRejectedValue(errno("ENOENT"));

		await expect(installCommand(SOURCE_DIR, TARGET_DIR, { force: false, workRoot: WORK_ROOT })).resolves.toBe(
			"installed",
		);

		expect(mocks.mkdtemp).toHaveBeenCalledWith(join(WORK_ROOT, "import-"));
		expect(mocks.copyFile).toHaveBeenCalledTimes(2);
		expect(mocks.copyFile).toHaveBeenCalledWith(join(SOURCE_DIR, "manifest.json"), join(STAGED_DIR, "manifest.json"));
		expect(mocks.copyFile).toHaveBeenCalledWith(join(SOURCE_DIR, "command.js"), join(STAGED_DIR, "command.js"));
		expect(mocks.rename).toHaveBeenCalledWith(STAGED_DIR, TARGET_DIR);
		expect(mocks.rm).toHaveBeenCalledWith(WORK_DIR, { recursive: true, force: true });
	});

	it("moves the existing command aside before committing an overwrite", async () => {
		mocks.stat.mockResolvedValue({});

		await expect(installCommand(SOURCE_DIR, TARGET_DIR, { force: true, workRoot: WORK_ROOT })).resolves.toBe(
			"overwritten",
		);

		expect(mocks.rename).toHaveBeenNthCalledWith(1, TARGET_DIR, BACKUP_DIR);
		expect(mocks.rename).toHaveBeenNthCalledWith(2, STAGED_DIR, TARGET_DIR);
		expect(mocks.rm).toHaveBeenCalledWith(WORK_DIR, { recursive: true, force: true });
	});

	it("leaves the target untouched when staging fails", async () => {
		mocks.stat.mockRejectedValue(errno("ENOENT"));
		mocks.copyFile.mockRejectedValue(errno("EACCES"));

		const error = await rejectionOf(installCommand(SOURCE_DIR, TARGET_DIR, { workRoot: WORK_ROOT }));

		expect(error.stage).toBe("staging");
		expect(mocks.rename).not.toHaveBeenCalled();
		expect(mocks.rm).toHaveBeenCalledWith(WORK_DIR, { recursive: true, force: true });
	});

	it("keeps the existing command untouched when overwrite staging fails", async () => {
		mocks.stat.mockResolvedValue({});
		mocks.copyFile.mockRejectedValue(errno("EACCES"));

		const error = await rejectionOf(installCommand(SOURCE_DIR, TARGET_DIR, { force: true, workRoot: WORK_ROOT }));

		expect(error.stage).toBe("staging");
		expect(mocks.rename).not.toHaveBeenCalled();
		expect(mocks.rm).toHaveBeenCalledWith(WORK_DIR, { recursive: true, force: true });
	});

	it("leaves the target untouched when the target parent cannot be prepared", async () => {
		mocks.stat.mockRejectedValue(errno("ENOENT"));
		mocks.mkdir.mockImplementation(async (path: string) => {
			if (path === dirname(TARGET_DIR)) throw errno("EACCES");
		});

		const error = await rejectionOf(installCommand(SOURCE_DIR, TARGET_DIR, { workRoot: WORK_ROOT }));

		expect(error.stage).toBe("commit");
		expect(mocks.rename).not.toHaveBeenCalled();
		expect(mocks.rm).toHaveBeenCalledWith(WORK_DIR, { recursive: true, force: true });
	});

	it("leaves the target untouched when the existing command cannot be moved aside", async () => {
		mocks.stat.mockResolvedValue({});
		mocks.rename.mockRejectedValueOnce(errno("EPERM"));

		const error = await rejectionOf(installCommand(SOURCE_DIR, TARGET_DIR, { force: true, workRoot: WORK_ROOT }));

		expect(error.stage).toBe("backup");
		expect(mocks.rename).toHaveBeenCalledTimes(1);
		expect(mocks.rm).toHaveBeenCalledWith(WORK_DIR, { recursive: true, force: true });
	});

	it("restores the previous command when committing the new version fails", async () => {
		mocks.stat.mockResolvedValue({});
		mocks.rename
			.mockResolvedValueOnce(undefined)
			.mockRejectedValueOnce(errno("EBUSY"))
			.mockResolvedValueOnce(undefined);

		const error = await rejectionOf(installCommand(SOURCE_DIR, TARGET_DIR, { force: true, workRoot: WORK_ROOT }));

		expect(error.stage).toBe("commit");
		expect(error.recoveryPath).toBeUndefined();
		expect(mocks.rename).toHaveBeenNthCalledWith(3, BACKUP_DIR, TARGET_DIR);
		expect(mocks.rm).toHaveBeenCalledWith(WORK_DIR, { recursive: true, force: true });
	});

	it("keeps the previous command when both the commit and the restore fail", async () => {
		mocks.stat.mockResolvedValue({});
		mocks.rename
			.mockResolvedValueOnce(undefined)
			.mockRejectedValueOnce(errno("EBUSY"))
			.mockRejectedValueOnce(errno("EPERM"));

		const error = await rejectionOf(installCommand(SOURCE_DIR, TARGET_DIR, { force: true, workRoot: WORK_ROOT }));

		expect(error.stage).toBe("rollback");
		expect(error.recoveryPath).toBe(BACKUP_DIR);
		expect(error.message).toContain("restoring the previous version also failed");
		expect(mocks.rm).not.toHaveBeenCalled();
	});

	it("keeps a committed command when work directory cleanup fails", async () => {
		mocks.stat.mockRejectedValue(errno("ENOENT"));
		mocks.rm.mockRejectedValue(errno("EPERM"));

		await expect(installCommand(SOURCE_DIR, TARGET_DIR, { workRoot: WORK_ROOT })).resolves.toBe("installed");
	});
});
