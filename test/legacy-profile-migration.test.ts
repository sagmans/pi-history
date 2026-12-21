import { strict as assert } from "node:assert";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { link } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { prepareLegacyProfileMigration } from "../src/legacy-profile-migration.ts";
import {
	assertLaterProfileSkipsImport,
	HISTORY_DIRECTORY_NAME,
	LEGACY_AGENT_PATH,
	LOCK_OWNER_FILE_NAME,
	MIGRATION_BUNDLE_NAME,
	MIGRATION_COMPLETE_MARKER,
	MIGRATION_LOCK_NAME,
	PRIVATE_DIRECTORY_MODE,
	PRIVATE_FILE_MODE,
	PROFILE_IMPORT_COMPLETE_MARKER,
	PROJECT_HISTORY_FILE_NAME,
	SNAPSHOT_DIRECTORY_NAME,
	SOURCE_DIRECTORY_MODE,
	SOURCE_FILE_MODE,
	SYNTHETIC_HISTORY,
	seedLegacyGlobalHistory,
	withMigrationFixture,
} from "./migration-fixture.ts";

test("absent legacy source freezes an empty migration bundle", async () => {
	await withMigrationFixture(async ({ homeDir, agentDir }) => {
		const result = await prepareLegacyProfileMigration({ homeDir, agentDir });
		const bundleDir = path.join(homeDir, LEGACY_AGENT_PATH, MIGRATION_BUNDLE_NAME);

		assert.deepEqual(result.events, ["snapshot_empty"]);
		assert.equal(existsSync(path.join(bundleDir, MIGRATION_COMPLETE_MARKER)), true);
		assert.equal(existsSync(path.join(bundleDir, SNAPSHOT_DIRECTORY_NAME)), false);
		assert.equal(existsSync(path.join(agentDir, HISTORY_DIRECTORY_NAME)), false);
	});
});

test("completed empty bundle ignores legacy data created after the cutoff", async () => {
	await withMigrationFixture(async ({ homeDir, agentDir }) => {
		await prepareLegacyProfileMigration({ homeDir, agentDir });
		seedLegacyGlobalHistory(homeDir);
		await assertLaterProfileSkipsImport(homeDir, agentDir);
	});
});

test("populated legacy source freezes and imports exact bytes privately", async () => {
	await withMigrationFixture(async ({ homeDir, agentDir }) => {
		const legacyHistoryDir = path.join(homeDir, LEGACY_AGENT_PATH, HISTORY_DIRECTORY_NAME);
		const sourceFile = path.join(legacyHistoryDir, "global.json");
		mkdirSync(legacyHistoryDir, { recursive: true, mode: SOURCE_DIRECTORY_MODE });
		writeFileSync(sourceFile, SYNTHETIC_HISTORY, { mode: SOURCE_FILE_MODE });
		const sourceMode = statSync(sourceFile).mode;

		const result = await prepareLegacyProfileMigration({ homeDir, agentDir });
		const bundleSnapshot = path.join(
			homeDir,
			LEGACY_AGENT_PATH,
			MIGRATION_BUNDLE_NAME,
			SNAPSHOT_DIRECTORY_NAME,
			"global.json",
		);
		const importedFile = path.join(agentDir, HISTORY_DIRECTORY_NAME, "global.json");

		assert.deepEqual(result.events, ["snapshot_created", "profile_imported"]);
		assert.equal(readFileSync(bundleSnapshot, "utf8"), SYNTHETIC_HISTORY);
		assert.equal(readFileSync(importedFile, "utf8"), SYNTHETIC_HISTORY);
		assert.equal(statSync(path.dirname(importedFile)).mode & 0o777, PRIVATE_DIRECTORY_MODE);
		assert.equal(statSync(importedFile).mode & 0o777, PRIVATE_FILE_MODE);
		assert.equal(
			statSync(path.join(path.dirname(importedFile), PROFILE_IMPORT_COMPLETE_MARKER)).mode & 0o777,
			PRIVATE_FILE_MODE,
		);
		assert.equal(readFileSync(sourceFile, "utf8"), SYNTHETIC_HISTORY);
		assert.equal(statSync(sourceFile).mode, sourceMode);
	});
});

test("migration copies only recognized direct regular data files", async () => {
	await withMigrationFixture(async ({ homeDir, agentDir }) => {
		const legacyHistoryDir = path.join(homeDir, LEGACY_AGENT_PATH, HISTORY_DIRECTORY_NAME);
		mkdirSync(legacyHistoryDir, { recursive: true });
		writeFileSync(path.join(legacyHistoryDir, "config.json"), "{}\n");
		writeFileSync(path.join(legacyHistoryDir, PROJECT_HISTORY_FILE_NAME), SYNTHETIC_HISTORY);
		writeFileSync(path.join(legacyHistoryDir, "notes.json"), "private note\n");
		writeFileSync(path.join(legacyHistoryDir, "global.json.tmp"), "temporary\n");
		const linkedSource = path.join(homeDir, "linked-config.json");
		writeFileSync(linkedSource, "{}\n");
		symlinkSync(linkedSource, path.join(legacyHistoryDir, "config.local.json"));
		mkdirSync(path.join(legacyHistoryDir, `${PROJECT_HISTORY_FILE_NAME}.lock`));

		await prepareLegacyProfileMigration({ homeDir, agentDir });
		const importedDir = path.join(agentDir, HISTORY_DIRECTORY_NAME);

		assert.deepEqual(readdirSync(importedDir).sort(), [
			PROFILE_IMPORT_COMPLETE_MARKER,
			"config.json",
			PROJECT_HISTORY_FILE_NAME,
		]);
	});
});

test("snapshot copy failure leaves no bundle or profile target", async () => {
	await withMigrationFixture(async ({ homeDir, agentDir }) => {
		const legacyHistoryDir = path.join(homeDir, LEGACY_AGENT_PATH, HISTORY_DIRECTORY_NAME);
		mkdirSync(legacyHistoryDir, { recursive: true });
		writeFileSync(path.join(legacyHistoryDir, "config.json"), "{}\n");
		const unreadableFile = path.join(legacyHistoryDir, "global.json");
		writeFileSync(unreadableFile, SYNTHETIC_HISTORY);
		chmodSync(unreadableFile, 0o000);

		await assert.rejects(prepareLegacyProfileMigration({ homeDir, agentDir }));

		assert.equal(existsSync(path.join(homeDir, LEGACY_AGENT_PATH, MIGRATION_BUNDLE_NAME)), false);
		assert.equal(existsSync(path.join(agentDir, HISTORY_DIRECTORY_NAME)), false);
	});
});

test("profile publication failure preserves files created after target claim", async () => {
	await withMigrationFixture(async ({ homeDir, agentDir }) => {
		const legacyHistoryDir = path.join(homeDir, LEGACY_AGENT_PATH, HISTORY_DIRECTORY_NAME);
		mkdirSync(legacyHistoryDir, { recursive: true });
		writeFileSync(path.join(legacyHistoryDir, "global.json"), SYNTHETIC_HISTORY);
		const targetDir = path.join(agentDir, HISTORY_DIRECTORY_NAME);
		const concurrentFile = path.join(targetDir, "concurrent.json");

		await assert.rejects(
			prepareLegacyProfileMigration({
				homeDir,
				agentDir,
				publishFile: async (sourcePath, targetPath) => {
					if (path.dirname(targetPath) === targetDir) {
						writeFileSync(concurrentFile, "concurrent bytes\n");
						throw new Error("synthetic publication failure");
					}
					await link(sourcePath, targetPath);
				},
			}),
		);

		assert.equal(readFileSync(concurrentFile, "utf8"), "concurrent bytes\n");
	});
});

test("bundle publication failure preserves files created after bundle claim", async () => {
	await withMigrationFixture(async ({ homeDir, agentDir }) => {
		const legacyHistoryDir = path.join(homeDir, LEGACY_AGENT_PATH, HISTORY_DIRECTORY_NAME);
		mkdirSync(legacyHistoryDir, { recursive: true });
		writeFileSync(path.join(legacyHistoryDir, "global.json"), SYNTHETIC_HISTORY);
		const bundleDir = path.join(homeDir, LEGACY_AGENT_PATH, MIGRATION_BUNDLE_NAME);
		const concurrentFile = path.join(bundleDir, "concurrent");

		await assert.rejects(
			prepareLegacyProfileMigration({
				homeDir,
				agentDir,
				publishFile: async (sourcePath, targetPath) => {
					if (targetPath.startsWith(`${bundleDir}${path.sep}`)) {
						writeFileSync(concurrentFile, "concurrent bundle bytes\n");
						throw new Error("synthetic bundle publication failure");
					}
					await link(sourcePath, targetPath);
				},
			}),
		);

		assert.equal(readFileSync(concurrentFile, "utf8"), "concurrent bundle bytes\n");
	});
});

test("bundle publication resumes exact staged bytes after failure", async () => {
	await withMigrationFixture(async ({ homeDir, agentDir }) => {
		const legacyAgentDir = path.join(homeDir, LEGACY_AGENT_PATH);
		const legacyHistoryDir = path.join(legacyAgentDir, HISTORY_DIRECTORY_NAME);
		const bundleDir = path.join(legacyAgentDir, MIGRATION_BUNDLE_NAME);
		mkdirSync(legacyHistoryDir, { recursive: true });
		writeFileSync(path.join(legacyHistoryDir, "config.json"), "before cutoff config\n");
		writeFileSync(path.join(legacyHistoryDir, "global.json"), "before cutoff history\n");
		let publications = 0;

		await assert.rejects(
			prepareLegacyProfileMigration({
				homeDir,
				agentDir,
				publishFile: async (sourcePath, targetPath) => {
					if (targetPath.startsWith(`${bundleDir}${path.sep}`) && ++publications === 2) {
						throw new Error("synthetic bundle interruption");
					}
					await link(sourcePath, targetPath);
				},
			}),
		);
		writeFileSync(path.join(legacyHistoryDir, "global.json"), "after cutoff history\n");

		const result = await prepareLegacyProfileMigration({ homeDir, agentDir });

		assert.deepEqual(result.events, ["snapshot_created", "profile_imported"]);
		assert.equal(
			readFileSync(path.join(bundleDir, SNAPSHOT_DIRECTORY_NAME, "global.json"), "utf8"),
			"before cutoff history\n",
		);
	});
});

test("profile publication resumes missing files after failure", async () => {
	await withMigrationFixture(async ({ homeDir, agentDir }) => {
		const legacyHistoryDir = path.join(homeDir, LEGACY_AGENT_PATH, HISTORY_DIRECTORY_NAME);
		const targetDir = path.join(agentDir, HISTORY_DIRECTORY_NAME);
		mkdirSync(legacyHistoryDir, { recursive: true });
		writeFileSync(path.join(legacyHistoryDir, "config.json"), "config bytes\n");
		writeFileSync(path.join(legacyHistoryDir, "global.json"), "history bytes\n");
		let targetPublications = 0;

		await assert.rejects(
			prepareLegacyProfileMigration({
				homeDir,
				agentDir,
				publishFile: async (sourcePath, targetPath) => {
					if (path.dirname(targetPath) === targetDir && ++targetPublications === 2) {
						throw new Error("synthetic profile interruption");
					}
					await link(sourcePath, targetPath);
				},
			}),
		);

		const result = await prepareLegacyProfileMigration({ homeDir, agentDir });

		assert.deepEqual(result.events, ["profile_imported"]);
		assert.equal(readFileSync(path.join(targetDir, "config.json"), "utf8"), "config bytes\n");
		assert.equal(readFileSync(path.join(targetDir, "global.json"), "utf8"), "history bytes\n");
		assert.equal(existsSync(path.join(targetDir, PROFILE_IMPORT_COMPLETE_MARKER)), true);
	});
});

test("pre-existing incomplete bundle is preserved and blocks migration", async () => {
	await withMigrationFixture(async ({ homeDir, agentDir }) => {
		const bundleDir = path.join(homeDir, LEGACY_AGENT_PATH, MIGRATION_BUNDLE_NAME);
		const sentinelPath = path.join(bundleDir, "sentinel");
		mkdirSync(bundleDir, { recursive: true });
		writeFileSync(sentinelPath, "existing bundle bytes\n");

		await assert.rejects(prepareLegacyProfileMigration({ homeDir, agentDir }));

		assert.deepEqual(readdirSync(bundleDir), ["sentinel"]);
		assert.equal(readFileSync(sentinelPath, "utf8"), "existing bundle bytes\n");
		assert.equal(existsSync(path.join(agentDir, HISTORY_DIRECTORY_NAME)), false);
	});
});

test("dead migration lock owner is reclaimed", async () => {
	await withMigrationFixture(async ({ homeDir, agentDir }) => {
		const lockPath = path.join(homeDir, LEGACY_AGENT_PATH, MIGRATION_LOCK_NAME);
		mkdirSync(lockPath, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
		writeFileSync(
			path.join(lockPath, LOCK_OWNER_FILE_NAME),
			`${JSON.stringify({
				pid: 999_999,
				host: hostname(),
				createdAt: "2000-01-01T00:00:00.000Z",
				token: "dead-owner",
			})}\n`,
		);

		const result = await prepareLegacyProfileMigration({ homeDir, agentDir });

		assert.deepEqual(result.events, ["snapshot_empty"]);
		assert.equal(existsSync(lockPath), false);
	});
});

test("live migration owner is awaited beyond the former timeout", async () => {
	await withMigrationFixture(async ({ homeDir, agentDir }) => {
		const lockPath = path.join(homeDir, LEGACY_AGENT_PATH, MIGRATION_LOCK_NAME);
		mkdirSync(lockPath, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
		writeFileSync(
			path.join(lockPath, LOCK_OWNER_FILE_NAME),
			`${JSON.stringify({
				pid: process.pid,
				host: hostname(),
				createdAt: new Date().toISOString(),
				token: "live-owner",
			})}\n`,
		);
		const release = delay(2_100).then(() => rmSync(lockPath, { force: true, recursive: true }));

		const result = await prepareLegacyProfileMigration({ homeDir, agentDir });
		await release;

		assert.deepEqual(result.events, ["snapshot_empty"]);
	});
});

test("concurrent initializers serialize one complete snapshot and import", async () => {
	await withMigrationFixture(async ({ homeDir, agentDir }) => {
		const legacyHistoryDir = path.join(homeDir, LEGACY_AGENT_PATH, HISTORY_DIRECTORY_NAME);
		mkdirSync(legacyHistoryDir, { recursive: true });
		writeFileSync(path.join(legacyHistoryDir, "global.json"), SYNTHETIC_HISTORY);

		const results = await Promise.all([
			prepareLegacyProfileMigration({ homeDir, agentDir }),
			prepareLegacyProfileMigration({ homeDir, agentDir }),
		]);
		const events = results.flatMap((result) => result.events);
		const importedFile = path.join(agentDir, HISTORY_DIRECTORY_NAME, "global.json");

		assert.deepEqual(events, ["snapshot_created", "profile_imported"]);
		assert.equal(readFileSync(importedFile, "utf8"), SYNTHETIC_HISTORY);
	});
});
