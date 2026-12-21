import assert from "node:assert/strict";
import test from "node:test";

import { CustomEditor } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";

import {
	ALT_RIGHT,
	BACKSPACE,
	BorderInner,
	CTRL_E,
	CTRL_R,
	CTRL_X,
	createEditorFixture,
	createHistoryEditor,
	createTui,
	ENTER,
	ESCAPE,
	ESCAPE_SEQ,
	entry,
	FakeInner,
	FlickerInner,
	keybindings,
	SeamlessInner,
	TEST_EDITOR_WIDTH,
	theme,
} from "./history-editor-harness.ts";

test("wrapper delegates normal input to the previous editor", () => {
	const fixture = createEditorFixture();

	fixture.editor.handleInput("a");

	assert.deepEqual(fixture.inner.handled, ["a"]);
});

test("ghost is absent for empty and exact buffers", () => {
	const emptyFixture = createEditorFixture({
		entries: [entry("review the diff")],
	});
	const exactFixture = createEditorFixture({
		text: "review the diff",
		entries: [entry("review the diff")],
	});

	assert.doesNotMatch(emptyFixture.editor.render(80).join("\n"), /for bugs/);
	assert.doesNotMatch(exactFixture.editor.render(80).join("\n"), /for bugs/);
});

test("ghost appears for newest prefix match when cursor is at end", () => {
	const fixture = createEditorFixture({
		text: "review the",
		entries: [entry("review the diff"), entry("review the docs")],
	});

	assert.match(fixture.editor.render(80).join("\n"), /diff/);
});

test("ghost rendering preserves trailing editor chrome", () => {
	const inner = new BorderInner("review the");
	const editor = createHistoryEditor({
		inner,
		entries: [entry("review the diff")],
	});

	const rendered = editor.render(80).join("\n");

	assert.match(rendered, /diff/);
	assert.match(rendered, /│/);
});

test("history display escapes stored terminal controls in ghost rendering", () => {
	const fixture = createEditorFixture({
		entries: [entry("review \x1b]52;c;secret\x07"), entry("review \x1b[31mred")],
	});

	fixture.inner.text = "review ";
	const ghostRendered = fixture.editor.render(80).join("\n");

	assert.doesNotMatch(ghostRendered, /\x1b\]52/);
});

test("ghost is absent when cursor is not at end", () => {
	const fixture = createEditorFixture({
		text: "review the",
		cursor: { line: 0, col: 3 },
		entries: [entry("review the diff")],
	});

	assert.doesNotMatch(fixture.editor.render(80).join("\n"), /diff/);
});

test("Ctrl+E accepts a visible ghost suffix", () => {
	const fixture = createEditorFixture({
		text: "review the",
		entries: [entry("review the diff")],
	});
	const changes: string[] = [];
	fixture.editor.onChange = (text) => changes.push(text);

	fixture.editor.handleInput(CTRL_E);

	assert.equal(fixture.inner.text, "review the diff");
	assert.deepEqual(fixture.inner.handled, []);
	assert.deepEqual(changes, ["review the diff"]);
});

test("Ctrl+E passes through when no ghost exists", () => {
	const fixture = createEditorFixture({ text: "review the" });

	fixture.editor.handleInput(CTRL_E);

	assert.deepEqual(fixture.inner.handled, [CTRL_E]);
});

test("Alt+Right accepts one visible ghost word", () => {
	const fixture = createEditorFixture({
		text: "review",
		entries: [entry("review the diff")],
	});
	const changes: string[] = [];
	fixture.editor.onChange = (text) => changes.push(text);

	fixture.editor.handleInput(ALT_RIGHT);
	fixture.editor.handleInput(ALT_RIGHT);

	assert.equal(fixture.inner.text, "review the diff");
	assert.deepEqual(fixture.inner.handled, []);
	assert.deepEqual(changes, ["review the", "review the diff"]);
});

test("Alt+Right passes through when no ghost exists", () => {
	const fixture = createEditorFixture({ text: "review" });

	fixture.editor.handleInput(ALT_RIGHT);

	assert.deepEqual(fixture.inner.handled, [ALT_RIGHT]);
});

test("partial ghost accept follows configured cursor-word-right keybinding", () => {
	const customKeybindings = new KeybindingsManager(TUI_KEYBINDINGS, {
		"tui.editor.cursorWordRight": "ctrl+e",
	});
	const inner = new FakeInner("review");
	const editor = createHistoryEditor({
		inner,
		entries: [entry("review the diff")],
		keybindingsManager: customKeybindings,
	});

	editor.handleInput(ALT_RIGHT);
	editor.handleInput(CTRL_E);

	assert.equal(inner.text, "review the");
	assert.deepEqual(inner.handled, [ALT_RIGHT]);
});

test("Alt+Right does not accept ghost words across newlines", () => {
	const fixture = createEditorFixture({
		text: "review",
		entries: [entry("review\nnext")],
	});

	fixture.editor.handleInput(ALT_RIGHT);

	assert.equal(fixture.inner.text, "review");
	assert.deepEqual(fixture.inner.handled, [ALT_RIGHT]);
});

for (const { method, expectedReason } of [
	{ method: "getLines", expectedReason: "missing_lines" },
	{ method: "getCursor", expectedReason: "missing_cursor" },
	{ method: "insertTextAtCursor", expectedReason: "missing_insertion" },
] as const) {
	test(`${expectedReason} disables ghost and keeps Ctrl+R usable`, () => {
		const reasons: string[] = [];
		const inner = new FakeInner("");
		Object.defineProperty(inner, method, { value: undefined });
		const editor = createHistoryEditor({
			inner,
			entries: [entry("review the diff")],
			onGhostUnavailable: (reason) => reasons.push(reason),
		});

		editor.handleInput(CTRL_E);
		editor.handleInput(CTRL_R);
		editor.handleInput(ENTER);

		assert.deepEqual(reasons, [expectedReason]);
		assert.deepEqual(inner.handled, [CTRL_E]);
		assert.equal(inner.text, "review the diff");
	});
}

test("multiple missing ghost capabilities use fixed primary priority", () => {
	const reasons: string[] = [];
	const inner = new FakeInner("");
	for (const method of ["getLines", "getCursor", "insertTextAtCursor"] as const) {
		Object.defineProperty(inner, method, { value: undefined });
	}

	createHistoryEditor({
		inner,
		entries: [],
		onGhostUnavailable: (reason) => reasons.push(reason),
	});

	assert.deepEqual(reasons, ["missing_lines"]);
});

test("missing cursor marker leaves renders unchanged and keeps Ctrl+R usable", () => {
	const notifications: string[] = [];
	const inner = new SeamlessInner("review the");
	const editor = createHistoryEditor({
		inner,
		entries: [entry("review the diff")],
		onGhostUnavailable: (reason) => notifications.push(reason),
	});

	assert.doesNotMatch(editor.render(TEST_EDITOR_WIDTH).join("\n"), /diff/);
	assert.doesNotMatch(editor.render(TEST_EDITOR_WIDTH).join("\n"), /diff/);
	assert.deepEqual(notifications, []);

	editor.handleInput(CTRL_R);
	editor.handleInput(ENTER);
	assert.equal(inner.text, "review the diff");
});

test("missing cursor marker affects only that render", () => {
	const reasons: string[] = [];
	const inner = new FlickerInner("review the");
	const editor = createHistoryEditor({
		inner,
		entries: [entry("review the diff")],
		onGhostUnavailable: (reason) => reasons.push(reason),
	});

	assert.match(editor.render(TEST_EDITOR_WIDTH).join("\n"), /diff/);
	inner.cursorMarkerVisible = false;
	assert.doesNotMatch(editor.render(TEST_EDITOR_WIDTH).join("\n"), /diff/);
	inner.cursorMarkerVisible = true;
	assert.match(editor.render(TEST_EDITOR_WIDTH).join("\n"), /diff/);
	assert.deepEqual(reasons, []);
});

test("Ctrl+R with empty history shows No history yet message", () => {
	const fixture = createEditorFixture({ entries: [] });

	fixture.editor.handleInput(CTRL_R);
	const rendered = fixture.editor.render(80).join("\n");

	assert.match(rendered, /No history yet/);
});

test("Ctrl+X prefix behavior still reaches the wrapped editor", () => {
	const fixture = createEditorFixture();

	fixture.editor.handleInput(CTRL_X);

	assert.deepEqual(fixture.inner.handled, [CTRL_X]);
});

test("Ctrl+R enters search mode and preserves previous draft", () => {
	const fixture = createEditorFixture({
		text: "draft",
		entries: [entry("review the diff")],
	});
	const changes: string[] = [];
	fixture.editor.onChange = (text) => changes.push(text);

	fixture.editor.handleInput(CTRL_R);
	fixture.editor.handleInput("x");
	fixture.editor.handleInput(ESCAPE);

	assert.equal(fixture.inner.text, "draft");
	assert.equal(fixture.inner.submissions.length, 0);
	assert.deepEqual(changes, ["draft"]);
});

test("reverse search filters history and replaces editor buffer without submitting", () => {
	const fixture = createEditorFixture({
		entries: [entry("review the diff"), entry("write docs")],
	});
	const changes: string[] = [];
	fixture.editor.onChange = (text) => changes.push(text);

	fixture.editor.handleInput(CTRL_R);
	for (const char of "docs") fixture.editor.handleInput(char);
	fixture.editor.handleInput(ENTER);

	assert.equal(fixture.inner.text, "write docs");
	assert.equal(fixture.inner.submissions.length, 0);
	assert.deepEqual(changes, ["write docs"]);
});

test("reverse search selection follows configured up and down keybindings", () => {
	const fixture = createEditorFixture({
		entries: [entry("first"), entry("second"), entry("third")],
	});

	fixture.editor.handleInput(CTRL_R);
	fixture.editor.handleInput("\x1b[B");
	fixture.editor.handleInput("\x1b[B");
	fixture.editor.handleInput("\x1b[A");
	fixture.editor.handleInput(ENTER);

	assert.equal(fixture.inner.text, "second");
});

test("reverse search arrow keys request a render so selection moves redraw", () => {
	const fixture = createEditorFixture({
		entries: [entry("first"), entry("second")],
	});

	fixture.editor.handleInput(CTRL_R);
	const rendersBefore = fixture.renderCount();
	fixture.editor.handleInput("\x1b[B"); // down

	// SelectList.handleInput fires only onSelectionChange for arrows; without
	// an explicit requestRender the live TUI would never redraw the moved marker.
	assert.equal(fixture.renderCount(), rendersBefore + 1);
});

test("reverse-search backspace deletes a whole grapheme, not a UTF-16 unit", () => {
	const fixture = createEditorFixture({ entries: [] });

	fixture.editor.handleInput(CTRL_R);
	fixture.editor.handleInput("\u{1F525}"); // astral emoji = surrogate pair
	fixture.editor.handleInput(BACKSPACE);
	assert.equal(fixture.inner.text, "");

	fixture.editor.handleInput("a");
	fixture.editor.handleInput(BACKSPACE);
	assert.equal(fixture.inner.text, "");
});

test("enter on no reverse-search match applies the typed query", () => {
	const fixture = createEditorFixture({
		text: "draft",
		entries: [entry("review the diff")],
	});

	fixture.editor.handleInput(CTRL_R);
	for (const char of "zzz") fixture.editor.handleInput(char);
	fixture.editor.handleInput(ENTER);

	// openSearch seeds the query with the draft, so typing "zzz" yields query
	// "draftzzz" (visible in the editor via setText). Enter keeps that visible
	// query instead of reverting to the pre-search draft; cancel restores draft.
	assert.equal(fixture.inner.text, "draftzzz");
});

test("ghost rendering works against the real CustomEditor seam", () => {
	const tui = createTui();
	const inner = new CustomEditor(tui as never, theme, keybindings as never);
	inner.setText("review the");
	const editor = createHistoryEditor({
		inner,
		entries: [entry("review the diff")],
		tui,
	});

	const rendered = editor.render(80).join("\n");

	// First ghost grapheme (the space) renders inside the cursor cell as
	// dim + reverse video; the remainder ("diff") stays dim. Use includes with
	// a shared ESC string instead of a regex literal so static analyzers do not
	// flag raw control bytes in the pattern.
	assert.ok(
		rendered.includes(`${ESCAPE_SEQ}[2;7m ${ESCAPE_SEQ}[0m${ESCAPE_SEQ}[2mdiff${ESCAPE_SEQ}[0m`),
	);
});

test("ghost first char sits in the cursor cell, not one column right", () => {
	const fixture = createEditorFixture({
		text: "review the",
		entries: [entry("review the diff")],
	});

	const rendered = fixture.editor.render(80).join("\n");

	// Cursor block (reverse-video space) must be gone; its cell now holds the
	// first ghost char. Old buggy form kept the block and appended the ghost,
	// producing a double space and a +1 column shift.
	assert.ok(!rendered.includes(`review the${ESCAPE_SEQ}[7m ${ESCAPE_SEQ}[0m${ESCAPE_SEQ}[2m diff`));
	assert.ok(
		rendered.includes(
			`review the${ESCAPE_SEQ}[2;7m ${ESCAPE_SEQ}[0m${ESCAPE_SEQ}[2mdiff${ESCAPE_SEQ}[0m`,
		),
	);
});

test("ghost keeps a multi-codepoint grapheme whole inside the cursor cell", () => {
	// A ZWJ emoji is multiple code points perceived as one character. Splitting
	// the ghost by code points would insert an ANSI reset mid-cluster and corrupt
	// it; grapheme segmentation must keep it intact inside the cursor cell.
	const emoji = "\u{1F469}\u200D\u{1F4BB}";
	const fixture = createEditorFixture({
		text: "review the",
		entries: [entry(`review the${emoji} done`)],
	});

	const rendered = fixture.editor.render(80).join("\n");

	assert.ok(
		rendered.includes(`${ESCAPE_SEQ}[2;7m${emoji}${ESCAPE_SEQ}[0m`),
		"expected the ZWJ emoji whole inside the cursor cell",
	);
});
