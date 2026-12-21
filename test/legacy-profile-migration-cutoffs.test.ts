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
import path from "node:path";
import test from "node:test";

import { prepareLegacyProfileMigration } from "../src/legacy-profile-migration.ts";
import {
	assertLaterProfileSkipsImport,
	HISTORY_DIRECTORY_NAME,
	LEGACY_AGENT_PATH,
	MIGRATION_BUNDLE_NAME,
	MIGRATION_COMPLETE_MARKER,
	PROFILE_IMPORT_COMPLETE_MARKER,
	SNAPSHOT_DIRECTORY_NAME,
	SOURCE_DIRECTORY_MODE,
	SOURCE_FILE_MODE,
	seedLegacyGlobalHistory,
	withMigrationFixture,
} from "./migration-fixture.ts";

test("existing populated profile target wins without byte or mode changes", async () => {
	await withMigrationFixture(async ({ homeDir, agentDir }) => {
		seedLegacyGlobalHistory(homeDir);
		const targetDir = path.join(agentDir, HISTORY_DIRECTORY_NAME);
		const targetFile = path.join(targetDir, "global.json");
		mkdirSync(targetDir, { recursive: true, mode: SOURCE_DIRECTORY_MODE });
		writeFileSync(targetFile, "existing target bytes\n", { mode: SOURCE_FILE_MODE });
		const targetMode = statSync(targetFile).mode;

		const result = await prepareLegacyProfileMigration({ homeDir, agentDir });

		assert.deepEqual(result.events, ["snapshot_created"]);
		assert.equal(readFileSync(targetFile, "utf8"), "existing target bytes\n");
		assert.equal(statSync(targetFile).mode, targetMode);
		assert.equal(existsSync(path.join(targetDir, PROFILE_IMPORT_COMPLETE_MARKER)), false);
	});
});

test("existing profile target wins even when snapshot cannot be read", async () => {
	await withMigrationFixture(async ({ homeDir, agentDir }) => {
		seedLegacyGlobalHistory(homeDir);
		await prepareLegacyProfileMigration({ homeDir, agentDir });
		const snapshotFile = path.join(
			homeDir,
			LEGACY_AGENT_PATH,
			MIGRATION_BUNDLE_NAME,
			SNAPSHOT_DIRECTORY_NAME,
			"global.json",
		);
		chmodSync(snapshotFile, 0o000);
		const laterAgentDir = path.join(path.dirname(agentDir), "later-profile");
		const targetDir = path.join(laterAgentDir, HISTORY_DIRECTORY_NAME);
		const targetFile = path.join(targetDir, "global.json");
		mkdirSync(targetDir, { recursive: true });
		writeFileSync(targetFile, "existing target bytes\n");

		const result = await prepareLegacyProfileMigration({ homeDir, agentDir: laterAgentDir });

		assert.deepEqual(result.events, []);
		assert.equal(readFileSync(targetFile, "utf8"), "existing target bytes\n");
	});
});

test("existing empty profile target wins unchanged", async () => {
	await withMigrationFixture(async ({ homeDir, agentDir }) => {
		seedLegacyGlobalHistory(homeDir);
		const targetDir = path.join(agentDir, HISTORY_DIRECTORY_NAME);
		mkdirSync(targetDir, { recursive: true, mode: SOURCE_DIRECTORY_MODE });
		const targetMode = statSync(targetDir).mode;

		await prepareLegacyProfileMigration({ homeDir, agentDir });

		assert.deepEqual(readdirSync(targetDir), []);
		assert.equal(statSync(targetDir).mode, targetMode);
	});
});

test("later profiles import the frozen cutoff instead of live legacy changes", async () => {
	await withMigrationFixture(async ({ homeDir, agentDir }) => {
		const sourceFile = seedLegacyGlobalHistory(homeDir, "before cutoff\n");
		await prepareLegacyProfileMigration({ homeDir, agentDir });
		writeFileSync(sourceFile, "after cutoff\n");
		const laterAgentDir = path.join(path.dirname(agentDir), "later-profile");

		const result = await prepareLegacyProfileMigration({ homeDir, agentDir: laterAgentDir });
		const importedFile = path.join(laterAgentDir, HISTORY_DIRECTORY_NAME, "global.json");

		assert.deepEqual(result.events, ["profile_imported"]);
		assert.equal(readFileSync(importedFile, "utf8"), "before cutoff\n");
		assert.equal(readFileSync(sourceFile, "utf8"), "after cutoff\n");
	});
});

test("symlinked legacy history directory is rejected", async () => {
	await withMigrationFixture(async ({ homeDir, agentDir }) => {
		const legacyAgentDir = path.join(homeDir, LEGACY_AGENT_PATH);
		const externalHistoryDir = path.join(homeDir, "external-history");
		mkdirSync(legacyAgentDir, { recursive: true });
		mkdirSync(externalHistoryDir);
		writeFileSync(path.join(externalHistoryDir, "global.json"), "external bytes\n");
		symlinkSync(externalHistoryDir, path.join(legacyAgentDir, HISTORY_DIRECTORY_NAME));

		await assert.rejects(prepareLegacyProfileMigration({ homeDir, agentDir }));

		assert.equal(existsSync(path.join(agentDir, HISTORY_DIRECTORY_NAME)), false);
	});
});

test("symlinked completed bundle directory is rejected", async () => {
	await withMigrationFixture(async ({ homeDir, agentDir }) => {
		const legacyAgentDir = path.join(homeDir, LEGACY_AGENT_PATH);
		const bundleDir = path.join(legacyAgentDir, MIGRATION_BUNDLE_NAME);
		await prepareLegacyProfileMigration({ homeDir, agentDir });
		rmSync(bundleDir, { recursive: true });
		const externalBundleDir = path.join(homeDir, "external-bundle");
		const externalSnapshotDir = path.join(externalBundleDir, SNAPSHOT_DIRECTORY_NAME);
		mkdirSync(externalSnapshotDir, { recursive: true });
		writeFileSync(path.join(externalBundleDir, MIGRATION_COMPLETE_MARKER), "1\n");
		writeFileSync(path.join(externalSnapshotDir, "global.json"), "external bytes\n");
		symlinkSync(externalBundleDir, bundleDir);
		const laterAgentDir = path.join(path.dirname(agentDir), "later-profile");

		await assert.rejects(prepareLegacyProfileMigration({ homeDir, agentDir: laterAgentDir }));

		assert.equal(existsSync(path.join(laterAgentDir, HISTORY_DIRECTORY_NAME)), false);
	});
});

test("symlinked completed snapshot directory is rejected", async () => {
	await withMigrationFixture(async ({ homeDir, agentDir }) => {
		seedLegacyGlobalHistory(homeDir);
		await prepareLegacyProfileMigration({ homeDir, agentDir });
		const snapshotDir = path.join(
			homeDir,
			LEGACY_AGENT_PATH,
			MIGRATION_BUNDLE_NAME,
			SNAPSHOT_DIRECTORY_NAME,
		);
		rmSync(snapshotDir, { recursive: true });
		const externalSnapshotDir = path.join(homeDir, "external-snapshot");
		mkdirSync(externalSnapshotDir);
		writeFileSync(path.join(externalSnapshotDir, "global.json"), "external bytes\n");
		symlinkSync(externalSnapshotDir, snapshotDir);
		const laterAgentDir = path.join(path.dirname(agentDir), "later-profile");

		await assert.rejects(prepareLegacyProfileMigration({ homeDir, agentDir: laterAgentDir }));

		assert.equal(existsSync(path.join(laterAgentDir, HISTORY_DIRECTORY_NAME)), false);
	});
});

test("removed snapshot retires future automatic imports without refreezing", async () => {
	await withMigrationFixture(async ({ homeDir, agentDir }) => {
		seedLegacyGlobalHistory(homeDir);
		await prepareLegacyProfileMigration({ homeDir, agentDir });
		const snapshotDir = path.join(
			homeDir,
			LEGACY_AGENT_PATH,
			MIGRATION_BUNDLE_NAME,
			SNAPSHOT_DIRECTORY_NAME,
		);
		rmSync(snapshotDir, { recursive: true });
		await assertLaterProfileSkipsImport(homeDir, agentDir);
	});
});
