import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { prepareLegacyProfileMigration } from "../src/legacy-profile-migration.ts";

export const LEGACY_AGENT_PATH = path.join(".pi", "agent");
export const MIGRATION_BUNDLE_NAME = "pi-history-profile-migration-v1";
export const HISTORY_DIRECTORY_NAME = "pi-history";
export const MIGRATION_COMPLETE_MARKER = ".complete";
export const PROFILE_IMPORT_COMPLETE_MARKER = ".pi-history-profile-migration-v1.complete";
export const MIGRATION_LOCK_NAME = ".pi-history-profile-migration-v1.lock";
export const LOCK_OWNER_FILE_NAME = "owner.json";
export const SNAPSHOT_DIRECTORY_NAME = "snapshot";
export const SYNTHETIC_HISTORY = "synthetic history\n";
export const PROJECT_HISTORY_FILE_NAME = `project-${"a".repeat(64)}.json`;
export const SOURCE_DIRECTORY_MODE = 0o750;
export const SOURCE_FILE_MODE = 0o640;
export const PRIVATE_DIRECTORY_MODE = 0o700;
export const PRIVATE_FILE_MODE = 0o600;

export async function withMigrationFixture(
	testBody: (fixture: { homeDir: string; agentDir: string }) => Promise<void>,
): Promise<void> {
	const root = mkdtempSync(path.join(tmpdir(), "pi-history-migration-"));
	try {
		await testBody({
			homeDir: path.join(root, "home"),
			agentDir: path.join(root, "profiles", "custom"),
		});
	} finally {
		rmSync(root, { force: true, recursive: true });
	}
}

export function seedLegacyGlobalHistory(homeDir: string, content = SYNTHETIC_HISTORY): string {
	const legacyHistoryDir = path.join(homeDir, LEGACY_AGENT_PATH, HISTORY_DIRECTORY_NAME);
	const sourceFile = path.join(legacyHistoryDir, "global.json");
	mkdirSync(legacyHistoryDir, { recursive: true });
	writeFileSync(sourceFile, content);
	return sourceFile;
}

export async function assertLaterProfileSkipsImport(
	homeDir: string,
	agentDir: string,
): Promise<void> {
	const laterAgentDir = path.join(path.dirname(agentDir), "later-profile");
	const result = await prepareLegacyProfileMigration({ homeDir, agentDir: laterAgentDir });
	assert.deepEqual(result.events, []);
	assert.equal(existsSync(path.join(laterAgentDir, HISTORY_DIRECTORY_NAME)), false);
}
