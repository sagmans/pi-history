import { KeybindingsManager, matchesKey, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";

import { HistoryEditor, type WrappedHistoryEditor } from "../src/history-editor.ts";
import type { HistoryEntry } from "../src/history-store.ts";
import { testTheme } from "./theme-fixture.ts";

export const TEST_EDITOR_WIDTH = 80;
export const CTRL_E = "\x05";
export const CTRL_R = "\x12";
export const CTRL_X = "\x18";
export const ALT_RIGHT = "\x1b[1;3C";
export const ENTER = "\r";
export const BACKSPACE = "\x7f";
export const ESCAPE_SEQ = "\x1b";
export const ESCAPE = "\x1b";
export const CURSOR_RENDER = "\x1b[7m \x1b[0m";

export const theme = {
	borderColor: (value: string) => value,
	selectList: {
		selectedPrefix: (value: string) => value,
		selectedText: (value: string) => value,
		description: (value: string) => value,
		scrollInfo: (value: string) => value,
		noMatch: (value: string) => value,
	},
};

export const keybindings = new KeybindingsManager(TUI_KEYBINDINGS);

export type TestTui = {
	terminal: { rows: number };
	renders: number;
	requestRender(): void;
};

export type EditorFixture = {
	editor: HistoryEditor;
	inner: FakeInner;
	renderCount: () => number;
};

export function createEditorFixture(
	options: { text?: string; cursor?: { line: number; col: number }; entries?: HistoryEntry[] } = {},
): EditorFixture {
	const inner = new FakeInner(options.text ?? "", options.cursor);
	const tui = createTui();
	const editor = createHistoryEditor({
		inner,
		entries: options.entries ?? [],
		tui,
	});
	return { editor, inner, renderCount: () => tui.renders };
}

export function createTui(): TestTui {
	return {
		terminal: { rows: 24 },
		renders: 0,
		requestRender() {
			this.renders += 1;
		},
	};
}

export function createHistoryEditor(input: {
	inner: WrappedHistoryEditor;
	entries: HistoryEntry[];
	tui?: TestTui;
	keybindingsManager?: KeybindingsManager;
	onGhostUnavailable?: (reason: string) => void;
}): HistoryEditor {
	return new HistoryEditor(
		(input.tui ?? { terminal: { rows: 24 }, requestRender: () => {} }) as never,
		theme,
		(input.keybindingsManager ?? keybindings) as never,
		input.inner,
		{
			getEntries: () => input.entries,
			getSearchMatchColorSgr: () => testTheme.getFgAnsi("mdCode"),
			getSearchSelectedColorSgr: () => testTheme.getFgAnsi("accent"),
			onGhostUnavailable: input.onGhostUnavailable,
		},
	);
}

export class FakeInner implements WrappedHistoryEditor {
	actionHandlers = new Map();
	handled: string[] = [];
	submissions: string[] = [];
	focused = false;
	onSubmit?: (text: string) => void;
	onChange?: (text: string) => void;
	disableSubmit = false;
	borderColor?: (text: string) => string;

	public text: string;
	private cursorOverride: { line: number; col: number } | undefined;

	constructor(text: string, cursorOverride?: { line: number; col: number }) {
		this.text = text;
		this.cursorOverride = cursorOverride;
	}

	render(width: number): string[] {
		const line = `${this.text}${CURSOR_RENDER}`;
		return [line.padEnd(width, " ")];
	}

	handleInput(data: string): void {
		this.handled.push(data);
		if (matchesKey(data, "enter") && !this.disableSubmit) {
			this.submissions.push(this.text);
			this.onSubmit?.(this.text);
			return;
		}
		if (data.length === 1 && data.charCodeAt(0) >= 32) {
			this.text += data;
			this.onChange?.(this.text);
		}
	}

	invalidate(): void {}

	getText(): string {
		return this.text;
	}

	setText(text: string): void {
		this.text = text;
		this.onChange?.(text);
	}

	insertTextAtCursor(text: string): void {
		this.text += text;
		this.onChange?.(this.text);
	}

	getExpandedText(): string {
		return this.text;
	}

	getLines(): string[] {
		return this.text.split("\n");
	}

	getCursor(): { line: number; col: number } {
		if (this.cursorOverride) return this.cursorOverride;
		const lines = this.getLines();
		const line = lines.length - 1;
		return { line, col: lines[line]?.length ?? 0 };
	}
}

export class BorderInner extends FakeInner {
	render(): string[] {
		return [`${this.text}${CURSOR_RENDER}   │`];
	}
}

export class SeamlessInner extends FakeInner {
	render(width: number): string[] {
		return [this.text.padEnd(width, " ")];
	}
}

export class FlickerInner extends FakeInner {
	cursorMarkerVisible = true;

	render(width: number): string[] {
		const cursor = this.cursorMarkerVisible ? CURSOR_RENDER : "";
		return [`${this.text}${cursor}`.padEnd(width, " ")];
	}
}

export function entry(text: string): HistoryEntry {
	return {
		text,
		createdAt: "2026-07-01T00:00:00.000Z",
		updatedAt: "2026-07-01T00:00:00.000Z",
		useCount: 1,
	};
}
