import { strict as assert } from "node:assert";
import test from "node:test";

import type { WrappedHistoryEditor } from "../src/history-editor.ts";
import {
	CompatiblePassthroughEditor,
	createRuntimeFixture,
	entry,
	instantiateInstalledEditor,
	NORMAL_EDITOR_INPUT,
	notificationText,
	RuntimeEditor,
	setupTransientRecordDegradation,
	TEST_EDITOR_WIDTH,
} from "./runtime-harness.ts";

test("capture errors notify the user but do not block prompt flow", async () => {
	const fixture = createRuntimeFixture();
	fixture.store.recordError = new Error("disk full");
	fixture.install();
	await fixture.emitSessionStart();

	const result = await fixture.emitInput({
		text: "save me",
		source: "interactive",
	});
	await fixture.runCommand("status");

	assert.deepEqual(result, { action: "continue" });
	assert.match(notificationText(fixture.context), /capture failed: disk full/);
	assert.deepEqual(fixture.context.notifications.at(-1), {
		message:
			"pi-history: diagnosticsVersion=2; state=storage_degraded; initialization=ready; storage=degraded; storageReason=record_failed; editor=ready; cap=500; scope=project",
		type: "warning",
	});
});

test("successful capture restores storage readiness", async () => {
	const fixture = await setupTransientRecordDegradation();

	fixture.store.recordError = undefined;
	await fixture.emitInput({ text: "second", source: "interactive" });
	await fixture.runCommand("status");

	assert.deepEqual(fixture.context.notifications.at(-1), {
		message:
			"pi-history: diagnosticsVersion=2; state=healthy; initialization=ready; storage=ready; editor=ready; entries=1; cap=500; scope=project",
		type: "info",
	});
});

test("persistent write blocking outranks transient storage degradation", async () => {
	const fixture = await setupTransientRecordDegradation();

	fixture.store.blockReason = "project_root_mismatch";
	await fixture.runCommand("status");

	assert.deepEqual(fixture.context.notifications.at(-1), {
		message:
			"pi-history: diagnosticsVersion=2; state=write_blocked; initialization=ready; storage=write_blocked; storageReason=project_root_mismatch; editor=ready; cap=500; scope=project",
		type: "warning",
	});
});

test("blocked input capture warns once and continues", async () => {
	const fixture = createRuntimeFixture();
	fixture.store.blockReason = "project_root_mismatch";
	fixture.install();
	await fixture.emitSessionStart();

	const first = await fixture.emitInput({
		text: "alpha",
		source: "interactive",
	});
	const second = await fixture.emitInput({
		text: "beta",
		source: "interactive",
	});

	assert.deepEqual(first, { action: "continue" });
	assert.deepEqual(second, { action: "continue" });
	assert.equal(notificationText(fixture.context).match(/write blocked/g)?.length, 1);
	assert.doesNotMatch(notificationText(fixture.context), /alpha|beta/);
});

test("healthy project status omits private data without mutating runtime state", async () => {
	const fixture = createRuntimeFixture({ configMaxEntries: 42 });
	fixture.store.entriesSnapshot = [entry("secret prompt text")];
	const runtime = fixture.install();
	await fixture.emitSessionStart();
	const initializedState = runtime.getState();

	await fixture.runCommand("status");
	await fixture.runCommand("status");

	assert.deepEqual(runtime.getState(), initializedState);
	assert.equal(fixture.store.clearCount, 0);
	assert.deepEqual(fixture.context.notifications.at(-1), {
		message:
			"pi-history: diagnosticsVersion=2; state=healthy; initialization=ready; storage=ready; editor=ready; entries=1; cap=42; scope=project",
		type: "info",
	});
});

for (const storageReason of [
	"corrupt_history",
	"unsupported_schema",
	"project_root_mismatch",
] as const) {
	test(`${storageReason} status omits prompts and filesystem paths`, async () => {
		const fixture = createRuntimeFixture({ configMaxEntries: 42 });
		fixture.store.entriesSnapshot = [entry("secret prompt text")];
		fixture.store.blockReason = storageReason;
		fixture.install();
		await fixture.emitSessionStart();

		await fixture.runCommand("status");

		assert.deepEqual(fixture.context.notifications.at(-1), {
			message: `pi-history: diagnosticsVersion=2; state=write_blocked; initialization=ready; storage=write_blocked; storageReason=${storageReason}; editor=ready; cap=42; scope=project`,
			type: "warning",
		});
	});
}

test("clear confirms and clears active in-memory store", async () => {
	const fixture = createRuntimeFixture();
	fixture.install();
	await fixture.emitSessionStart();
	await fixture.emitInput({ text: "alpha", source: "interactive" });

	await fixture.runCommand("clear");

	assert.equal(fixture.store.clearCount, 1);
	assert.deepEqual(fixture.store.recorded, []);
	assert.match(fixture.context.notifications.at(-1)?.message ?? "", /cleared/);
});

test("unsupported schema keeps confirmed clear blocked", async () => {
	const fixture = createRuntimeFixture();
	fixture.store.clearBlockReason = "unsupported_schema";
	fixture.install();
	await fixture.emitSessionStart();
	await fixture.emitInput({ text: "alpha", source: "interactive" });

	await fixture.runCommand("clear");

	assert.equal(fixture.store.clearCount, 1);
	assert.deepEqual(fixture.store.recorded, ["alpha"]);
	assert.deepEqual(fixture.context.notifications.at(-1), {
		message: "pi-history clear blocked: unsupported_schema",
		type: "warning",
	});
});

test("clear errors notify locally and report safe storage degradation", async () => {
	const fixture = createRuntimeFixture();
	fixture.store.clearError = new Error("clear secret at /private/history");
	fixture.install();
	await fixture.emitSessionStart();

	await fixture.runCommand("clear");
	await fixture.runCommand("status");

	assert.match(
		notificationText(fixture.context),
		/clear failed: clear secret at \/private\/history/,
	);
	assert.deepEqual(fixture.context.notifications.at(-1), {
		message:
			"pi-history: diagnosticsVersion=2; state=storage_degraded; initialization=ready; storage=degraded; storageReason=clear_failed; editor=ready; cap=500; scope=project",
		type: "warning",
	});
});

test("successful clear restores storage readiness", async () => {
	const fixture = createRuntimeFixture();
	fixture.store.clearError = new Error("transient clear failure");
	fixture.install();
	await fixture.emitSessionStart();
	await fixture.runCommand("clear");
	await fixture.runCommand("status");
	assert.match(fixture.context.notifications.at(-1)?.message ?? "", /state=storage_degraded/);

	fixture.store.clearError = undefined;
	await fixture.runCommand("clear");
	await fixture.runCommand("status");

	assert.deepEqual(fixture.context.notifications.at(-1), {
		message:
			"pi-history: diagnosticsVersion=2; state=healthy; initialization=ready; storage=ready; editor=ready; entries=0; cap=500; scope=project",
		type: "info",
	});
});

test("clear cancellation leaves store intact", async () => {
	const fixture = createRuntimeFixture({ confirmResult: false });
	fixture.install();
	await fixture.emitSessionStart();
	await fixture.emitInput({ text: "alpha", source: "interactive" });

	await fixture.runCommand("clear");

	assert.equal(fixture.store.clearCount, 0);
	assert.deepEqual(fixture.store.recorded, ["alpha"]);
});

test("session start installs editor wrapper when editor UI is available", async () => {
	const fixture = createRuntimeFixture();
	fixture.install();

	await fixture.emitSessionStart();

	assert.equal(typeof fixture.context.editorFactory, "function");
});

test("missing editor hooks report unavailable integration with warning severity", async () => {
	const fixture = createRuntimeFixture();
	fixture.context.ui.getEditorComponent = undefined;
	fixture.context.ui.setEditorComponent = undefined;
	fixture.install();
	await fixture.emitSessionStart();

	await fixture.runCommand("status");

	assert.match(
		notificationText(fixture.context),
		/editor integration unavailable: missing editor hooks/,
	);
	assert.deepEqual(fixture.context.notifications.at(-1), {
		message:
			"pi-history: diagnosticsVersion=2; state=editor_degraded; initialization=ready; storage=ready; editor=unavailable; editorReason=missing_editor_hooks; entries=0; cap=500; scope=project",
		type: "warning",
	});
});

for (const { editorReason, missingMethod, notice } of [
	{
		editorReason: "missing_lines",
		missingMethod: "getLines",
		notice: "wrapped editor does not expose lines",
	},
	{
		editorReason: "missing_cursor",
		missingMethod: "getCursor",
		notice: "wrapped editor does not expose cursor",
	},
	{
		editorReason: "missing_insertion",
		missingMethod: "insertTextAtCursor",
		notice: "wrapped editor cannot accept ghost text",
	},
] as const) {
	test(`${editorReason} reports ghost degradation with information severity`, async () => {
		const fixture = createRuntimeFixture();
		fixture.store.entriesSnapshot = [entry("review the diff")];
		const inner = new RuntimeEditor("review the");
		if (missingMethod) Object.defineProperty(inner, missingMethod, { value: undefined });
		fixture.context.editorFactory = () => inner;
		fixture.install();
		await fixture.emitSessionStart();

		instantiateInstalledEditor(fixture.context).render(80);
		await fixture.runCommand("status");

		assert.match(notificationText(fixture.context), new RegExp(notice));
		assert.deepEqual(fixture.context.notifications.at(-1), {
			message: `pi-history: diagnosticsVersion=2; state=editor_degraded; initialization=ready; storage=ready; editor=degraded; editorReason=${editorReason}; entries=1; cap=500; scope=project`,
			type: "info",
		});
	});
}

test("editor status stays ready until degradation is observed", async () => {
	const fixture = createRuntimeFixture();
	const inner = new RuntimeEditor("");
	Object.defineProperty(inner, "getLines", { value: undefined });
	fixture.context.editorFactory = () => inner;
	fixture.install();
	await fixture.emitSessionStart();

	await fixture.runCommand("status");

	assert.match(fixture.context.notifications.at(-1)?.message ?? "", /editor=ready/);
});

test("missing cursor marker stays silent and keeps editor status ready", async () => {
	const fixture = createRuntimeFixture();
	fixture.store.entriesSnapshot = [entry("review the diff")];
	fixture.context.editorFactory = () => new RuntimeEditor("review the", false);
	fixture.install();
	await fixture.emitSessionStart();

	const editor = instantiateInstalledEditor(fixture.context);
	assert.doesNotMatch(editor.render(TEST_EDITOR_WIDTH).join("\n"), /diff/);
	assert.doesNotMatch(editor.render(TEST_EDITOR_WIDTH).join("\n"), /diff/);
	await fixture.runCommand("status");

	assert.deepEqual(fixture.context.notifications.at(-1), {
		message:
			"pi-history: diagnosticsVersion=2; state=healthy; initialization=ready; storage=ready; editor=ready; entries=1; cap=500; scope=project",
		type: "info",
	});
	assert.doesNotMatch(
		notificationText(fixture.context),
		/ghost completion disabled|safe ghost render seam/,
	);
});

test("initialization failure outranks and retains unavailable editor detail", async () => {
	const fixture = createRuntimeFixture();
	fixture.context.ui.getEditorComponent = undefined;
	fixture.context.ui.setEditorComponent = undefined;
	fixture.install({
		readConfig: () => {
			throw new Error("private failure at /private/config");
		},
	});
	await fixture.emitSessionStart();

	await fixture.runCommand("status");

	const status = fixture.context.notifications.at(-1);
	assert.deepEqual(status, {
		message:
			"pi-history: diagnosticsVersion=2; state=initialization_failed; initialization=failed; initializationReason=configuration_load_failed; storage=unavailable; editor=unavailable; editorReason=missing_editor_hooks",
		type: "warning",
	});
	assert.doesNotMatch(status?.message ?? "", /private failure|\/private/);
	assert.match(notificationText(fixture.context), /private failure at \/private\/config/);
});

test("write blocking outranks and retains ghost degradation detail", async () => {
	const fixture = createRuntimeFixture();
	fixture.store.blockReason = "project_root_mismatch";
	const inner = new RuntimeEditor("");
	Object.defineProperty(inner, "getCursor", { value: undefined });
	fixture.context.editorFactory = () => inner;
	fixture.install();
	await fixture.emitSessionStart();
	instantiateInstalledEditor(fixture.context);

	await fixture.runCommand("status");

	assert.deepEqual(fixture.context.notifications.at(-1), {
		message:
			"pi-history: diagnosticsVersion=2; state=write_blocked; initialization=ready; storage=write_blocked; storageReason=project_root_mismatch; editor=degraded; editorReason=missing_cursor; cap=500; scope=project",
		type: "warning",
	});
});

test("storage degradation outranks and retains ghost degradation detail", async () => {
	const fixture = createRuntimeFixture();
	fixture.store.entriesSnapshot = [entry("review the diff")];
	fixture.store.recordError = new Error("private failure at /private/history");
	const inner = new RuntimeEditor("");
	Object.defineProperty(inner, "getCursor", { value: undefined });
	fixture.context.editorFactory = () => inner;
	fixture.install();
	await fixture.emitSessionStart();
	instantiateInstalledEditor(fixture.context).render(80);
	await fixture.emitInput({ text: "private prompt", source: "interactive" });

	await fixture.runCommand("status");

	const status = fixture.context.notifications.at(-1);
	assert.deepEqual(status, {
		message:
			"pi-history: diagnosticsVersion=2; state=storage_degraded; initialization=ready; storage=degraded; storageReason=record_failed; editor=degraded; editorReason=missing_cursor; cap=500; scope=project",
		type: "warning",
	});
	assert.doesNotMatch(status?.message ?? "", /private prompt|private failure|\/private/);
});

test("ghost composes with a compatible wrapper installed before pi-history", async () => {
	const fixture = createRuntimeFixture();
	fixture.store.entriesSnapshot = [entry("review the diff")];
	const base = new RuntimeEditor("review the");
	fixture.context.editorFactory = () => new CompatiblePassthroughEditor(base);
	fixture.install();
	await fixture.emitSessionStart();

	const editor = instantiateInstalledEditor(fixture.context);
	assert.match(editor.render(TEST_EDITOR_WIDTH).join("\n"), /diff/);
	editor.handleInput(NORMAL_EDITOR_INPUT);
	assert.deepEqual(base.handled, [NORMAL_EDITOR_INPUT]);
});

test("ghost composes with a compatible wrapper installed after pi-history", async () => {
	const fixture = createRuntimeFixture();
	fixture.store.entriesSnapshot = [entry("review the diff")];
	const base = new RuntimeEditor("review the");
	fixture.context.editorFactory = () => base;
	fixture.install();
	await fixture.emitSessionStart();

	const piHistoryFactory = fixture.context.editorFactory;
	assert.ok(piHistoryFactory, "pi-history factory should be installed");
	fixture.context.editorFactory = (tui, theme, keybindings) =>
		new CompatiblePassthroughEditor(
			piHistoryFactory(tui, theme, keybindings) as WrappedHistoryEditor,
		);

	const editor = instantiateInstalledEditor(fixture.context);
	assert.match(editor.render(TEST_EDITOR_WIDTH).join("\n"), /diff/);
	editor.handleInput(NORMAL_EDITOR_INPUT);
	assert.deepEqual(base.handled, [NORMAL_EDITOR_INPUT]);
});

test("unknown command keeps bounded usage behavior", async () => {
	const fixture = createRuntimeFixture();
	fixture.install();
	await fixture.emitSessionStart();

	await fixture.runCommand("unknown private argument");

	assert.deepEqual(fixture.context.notifications.at(-1), {
		message: "Usage: /pi-history status|clear",
		type: "warning",
	});
});
