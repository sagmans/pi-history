import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import installPiHistory, { shouldCaptureInput } from "../index.ts";
import { IsolationLevel } from "../src/config.ts";
import { GLOBAL_SCOPE_KEY, type ProjectIdentity } from "../src/project.ts";
import {
	createRuntimeFixture,
	FakeContext,
	FakePi,
	HOME_ENV,
	NON_TUI_MODES,
	notificationText,
	PI_AGENT_DIR_ENV,
	setupTransientRecordDegradation,
	withEnvironmentVariables,
} from "./runtime-harness.ts";

test("config loading waits for TUI session start", async () => {
	const fixture = createRuntimeFixture();
	let configReads = 0;
	fixture.install({
		readConfig: () => {
			configReads++;
			return {};
		},
	});

	assert.equal(configReads, 0);

	await fixture.emitSessionStart();

	assert.equal(configReads, 1);
});

test("migration preparation runs once before the first config read", async () => {
	const fixture = createRuntimeFixture();
	const sequence: string[] = [];
	fixture.install({
		prepareStorage: async () => {
			sequence.push("migration");
			return { events: [] };
		},
		readConfig: () => {
			sequence.push("config");
			return {};
		},
	});

	await fixture.emitSessionStart();
	await fixture.emitSessionStart();

	assert.deepEqual(sequence, ["migration", "config"]);
});

test("migration events emit fixed privacy-safe operational notices", async () => {
	const fixture = createRuntimeFixture();
	fixture.install({
		prepareStorage: async () => ({
			events: ["snapshot_created", "profile_imported"],
		}),
	});

	await fixture.emitSessionStart();

	assert.deepEqual(fixture.context.notifications.slice(0, 2), [
		{
			message:
				"pi-history froze legacy data for profile migration; pre-snapshot history may be shared across profiles",
			type: "warning",
		},
		{
			message:
				"pi-history imported frozen legacy data into this profile; review or clear history if needed",
			type: "warning",
		},
	]);
	assert.doesNotMatch(notificationText(fixture.context), /\/private|prompt|agent/);
});

test("migration failure warns safely and retries on the next session", async () => {
	const fixture = createRuntimeFixture();
	let preparationCalls = 0;
	let configReads = 0;
	fixture.install({
		prepareStorage: async () => {
			preparationCalls++;
			throw new Error("private prompt at /private/history");
		},
		readConfig: () => {
			configReads++;
			return {};
		},
	});

	await fixture.emitSessionStart();
	await fixture.emitSessionStart();

	assert.equal(preparationCalls, 2);
	assert.equal(configReads, 1);
	assert.deepEqual(fixture.context.notifications[0], {
		message: "pi-history profile migration failed; isolated storage remains active",
		type: "warning",
	});
	assert.doesNotMatch(notificationText(fixture.context), /private prompt|\/private/);
});

test("production installer prepares migration only inside disposable Pi state", async () => {
	const root = mkdtempSync(path.join(tmpdir(), "pi-history-runtime-migration-"));
	const homeDir = path.join(root, "home");
	const agentDir = path.join(root, "profile");
	const pi = new FakePi();
	const context = new FakeContext(true, "tui");
	try {
		await withEnvironmentVariables(
			{
				[HOME_ENV]: homeDir,
				[PI_AGENT_DIR_ENV]: agentDir,
			},
			async () => {
				installPiHistory(pi as never);
				await pi.sessionStartHandler?.({}, context);
			},
		);

		assert.equal(
			existsSync(
				path.join(homeDir, ".pi", "agent", "pi-history-profile-migration-v1", ".complete"),
			),
			true,
		);
	} finally {
		rmSync(root, { force: true, recursive: true });
	}
});

test("status observes state without initializing the runtime", async () => {
	const fixture = createRuntimeFixture();
	let preparationCalls = 0;
	let configReads = 0;
	fixture.install({
		prepareStorage: async () => {
			preparationCalls++;
			return { events: [] };
		},
		readConfig: () => {
			configReads++;
			return {};
		},
	});

	await fixture.runCommand("status");

	assert.equal(preparationCalls, 0);
	assert.equal(configReads, 0);
	assert.deepEqual(fixture.context.notifications.at(-1), {
		message: "pi-history is not initialized",
		type: "info",
	});
});

test("global isolation resolves the global identity without git discovery", async () => {
	const fixture = createRuntimeFixture({
		isolationLevel: IsolationLevel.Global,
	});
	let execCalls = 0;
	fixture.pi.exec = async () => {
		execCalls++;
		return { stdout: "", stderr: "", code: 1, killed: false };
	};
	let loadedIdentity: ProjectIdentity | undefined;
	fixture.install({
		resolveIdentity: undefined,
		loadStore: async (input) => {
			loadedIdentity = input.identity;
			return fixture.store;
		},
	});

	await fixture.emitSessionStart();

	assert.equal(execCalls, 0);
	assert.equal(loadedIdentity?.kind, "global");
	assert.equal(loadedIdentity?.isolationLevel, IsolationLevel.Global);
	assert.equal(loadedIdentity?.projectRoot, GLOBAL_SCOPE_KEY);
});

test("project isolation keeps git-based identity resolution", async () => {
	const fixture = createRuntimeFixture({
		isolationLevel: IsolationLevel.Project,
	});
	let loadedIdentity: ProjectIdentity | undefined;
	fixture.install({
		resolveIdentity: undefined,
		loadStore: async (input) => {
			loadedIdentity = input.identity;
			return fixture.store;
		},
	});

	await fixture.emitSessionStart();

	// FakePi.exec fails git discovery, so project isolation falls back to cwd.
	assert.equal(loadedIdentity?.kind, "directory");
	assert.equal(loadedIdentity?.isolationLevel, IsolationLevel.Project);
	assert.notEqual(loadedIdentity?.projectRoot, GLOBAL_SCOPE_KEY);
});

test("healthy global status uses the versioned diagnostic contract", async () => {
	const fixture = createRuntimeFixture({
		isolationLevel: IsolationLevel.Global,
	});
	fixture.install({ resolveIdentity: undefined });
	await fixture.emitSessionStart();

	await fixture.runCommand("status");

	assert.deepEqual(fixture.context.notifications.at(-1), {
		message:
			"pi-history: diagnosticsVersion=2; state=healthy; initialization=ready; storage=ready; editor=ready; entries=0; cap=500; scope=global",
		type: "info",
	});
});

test("configuration loading failure omits unavailable metadata", async () => {
	const fixture = createRuntimeFixture();
	fixture.install({
		readConfig: () => {
			throw new Error("config secret at /private/config");
		},
	});
	await fixture.emitSessionStart();

	await fixture.runCommand("status");

	assert.deepEqual(fixture.context.notifications.at(-1), {
		message:
			"pi-history: diagnosticsVersion=2; state=initialization_failed; initialization=failed; initializationReason=configuration_load_failed; storage=unavailable; editor=ready",
		type: "warning",
	});
	assert.match(notificationText(fixture.context), /config secret at \/private\/config/);
});

test("new TUI session retries failed initialization", async () => {
	const fixture = createRuntimeFixture();
	let configReads = 0;
	fixture.install({
		readConfig: () => {
			configReads++;
			if (configReads === 1) throw new Error("transient config failure");
			return {};
		},
	});

	await fixture.emitSessionStart();
	await fixture.runCommand("status");
	await fixture.runCommand("status");
	assert.equal(configReads, 1);

	await fixture.emitSessionStart();
	await fixture.runCommand("status");

	assert.equal(configReads, 2);
	assert.match(fixture.context.notifications.at(-1)?.message ?? "", /state=healthy/);
});

test("new TUI session clears a stale storage degradation from the previous session", async () => {
	const fixture = await setupTransientRecordDegradation();

	// A new session reloads a healthy store; the prior transient degradation
	// must not persist into the fresh session's status.
	fixture.store.recordError = undefined;
	await fixture.emitSessionStart();
	await fixture.runCommand("status");

	assert.deepEqual(fixture.context.notifications.at(-1), {
		message:
			"pi-history: diagnosticsVersion=2; state=healthy; initialization=ready; storage=ready; editor=ready; entries=0; cap=500; scope=project",
		type: "info",
	});
});

test("identity resolution failure reports a safe stage code", async () => {
	const fixture = createRuntimeFixture();
	fixture.install({
		resolveIdentity: async () => {
			throw new Error("identity secret at /private/project");
		},
	});
	await fixture.emitSessionStart();

	await fixture.runCommand("status");

	assert.deepEqual(fixture.context.notifications.at(-1), {
		message:
			"pi-history: diagnosticsVersion=2; state=initialization_failed; initialization=failed; initializationReason=identity_resolution_failed; storage=unavailable; editor=ready; cap=500; scope=project",
		type: "warning",
	});
	assert.match(notificationText(fixture.context), /identity secret at \/private\/project/);
});

test("storage loading failure reports a safe stage code", async () => {
	const fixture = createRuntimeFixture();
	fixture.install({
		loadStore: async () => {
			throw new Error("storage secret at /private/history");
		},
	});
	await fixture.emitSessionStart();

	await fixture.runCommand("status");

	assert.deepEqual(fixture.context.notifications.at(-1), {
		message:
			"pi-history: diagnosticsVersion=2; state=initialization_failed; initialization=failed; initializationReason=storage_load_failed; storage=unavailable; editor=ready; cap=500; scope=project",
		type: "warning",
	});
	assert.match(notificationText(fixture.context), /storage secret at \/private\/history/);
});

test("clear on global scope confirms with active-profile wording", async () => {
	const fixture = createRuntimeFixture({
		isolationLevel: IsolationLevel.Global,
	});
	fixture.install({ resolveIdentity: undefined });
	await fixture.emitSessionStart();

	await fixture.runCommand("clear");

	assert.equal(fixture.store.clearCount, 1);
	assert.match(fixture.context.confirmMessages.at(-1) ?? "", /all projects in this Pi profile/);
	assert.doesNotMatch(fixture.context.confirmMessages.at(-1) ?? "", /host/);
	assert.match(fixture.context.notifications.at(-1)?.message ?? "", /global scope/);
});

test("interactive input records a prompt and continues", async () => {
	const fixture = createRuntimeFixture();
	fixture.install();
	await fixture.emitSessionStart();

	const result = await fixture.emitInput({
		text: "review the diff",
		source: "interactive",
	});

	assert.deepEqual(result, { action: "continue" });
	assert.deepEqual(fixture.store.recorded, ["review the diff"]);
});

for (const mode of NON_TUI_MODES) {
	test(`${mode} mode keeps only static command metadata`, async () => {
		const fixture = createRuntimeFixture({ mode });
		let preparationCalls = 0;
		let configReads = 0;
		let identityResolutions = 0;
		let storeLoads = 0;
		const resolveIdentity = fixture.options.resolveIdentity;
		const loadStore = fixture.options.loadStore;
		assert.ok(resolveIdentity);
		assert.ok(loadStore);
		fixture.install({
			prepareStorage: async () => {
				preparationCalls++;
				return { events: [] };
			},
			readConfig: () => {
				configReads++;
				return {};
			},
			resolveIdentity: async (ctx) => {
				identityResolutions++;
				return resolveIdentity(ctx);
			},
			loadStore: async (input) => {
				storeLoads++;
				return loadStore(input);
			},
		});

		assert.equal(fixture.pi.commands.has("pi-history"), true);

		await fixture.emitSessionStart();
		const result = await fixture.emitInput({ text: "private prompt", source: "rpc" });
		await fixture.runCommand("status");
		await fixture.runCommand("clear");

		assert.deepEqual(result, { action: "continue" });
		assert.equal(preparationCalls, 0);
		assert.equal(configReads, 0);
		assert.equal(identityResolutions, 0);
		assert.equal(storeLoads, 0);
		assert.deepEqual(fixture.store.recorded, []);
		assert.equal(fixture.store.clearCount, 0);
		assert.equal(fixture.context.uiAccessCount, 0);
	});
}

test("extension input and empty input are ignored", async () => {
	const fixture = createRuntimeFixture();
	fixture.install();
	await fixture.emitSessionStart();

	await fixture.emitInput({ text: "automation", source: "extension" });
	await fixture.emitInput({ text: " \n\t ", source: "interactive" });

	assert.deepEqual(fixture.store.recorded, []);
});

test("shouldCaptureInput is limited to real non-empty non-extension text", () => {
	assert.equal(shouldCaptureInput({ text: "hello", source: "interactive" }), true);
	assert.equal(shouldCaptureInput({ text: "hello", source: "rpc" }), true);
	assert.equal(shouldCaptureInput({ text: "hello", source: "extension" }), false);
	assert.equal(shouldCaptureInput({ text: " ", source: "interactive" }), false);
});
