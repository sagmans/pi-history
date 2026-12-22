import {
	type AppKeybinding,
	CustomEditor,
	type KeybindingsManager,
} from "@earendil-works/pi-coding-agent";
import {
	type AutocompleteProvider,
	decodeKittyPrintable,
	type EditorComponent,
	type EditorTheme,
	fuzzyFilter,
	matchesKey,
	type SelectItem,
	SelectList,
	type SelectListLayoutOptions,
	type TUI,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";

import type { GhostDegradationReason } from "./diagnostics.ts";
import type { HistoryEntry } from "./history-store.ts";
import {
	type EditorCursor,
	findGhostSuggestion,
	highlightMatches,
	removeLastGrapheme,
	segmentGraphemes,
	truncateGraphemes,
} from "./search.ts";

const DEFAULT_SEARCH_LIMIT = 7;
// The ghost anchors on the editor's end-of-text cursor block, whose encoding
// depends on the Pi host. Before Pi 1.2.0 it is a reverse-video space. From
// Pi 1.2.0 the space sits between zero-width APC fake-cursor markers that the
// TUI resolves at paint time. pi-tui's own marker exports do not exist on older
// hosts, so both forms are spelled out here to keep every supported host
// loading and showing the ghost.
const LEGACY_CURSOR_AT_END_RENDER = "\x1b[7m \x1b[0m";
const FAKE_CURSOR_START = "\x1b_pi:fc\x07";
const FAKE_CURSOR_END = "\x1b_pi:/fc\x07";
const FAKE_CURSOR_AT_END_RENDER = `${FAKE_CURSOR_START} ${FAKE_CURSOR_END}`;
const CURSOR_AT_END_RENDERS: readonly string[] = [
	FAKE_CURSOR_AT_END_RENDER,
	LEGACY_CURSOR_AT_END_RENDER,
];
const ANSI_DIM = "\x1b[2m";
// Dim + reverse video: renders the first ghost grapheme inside the cursor
// block so the suggestion starts at the cursor cell, not one column after it.
const ANSI_DIM_REVERSE = "\x1b[2;7m";
const ANSI_RESET = "\x1b[0m";
const NEWLINE_MARKER = "↵";
const CONTROL_DISPLAY = "�";
const C0_C1_CONTROL_SEQUENCE = /[\u0000-\u001f\u007f-\u009f]/g;
const HAS_C0_C1_CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const ESC = "\x1b";
const BEL = "\x07";
const BRACKETED_PASTE_START = `${ESC}[200~`;
const BRACKETED_PASTE_END = `${ESC}[201~`;
const MAX_SEARCH_QUERY_LENGTH = 512;
const MAX_SEARCH_QUERY_CODE_UNITS = 2048;
const MAX_SEARCH_PASTE_BUFFER_LENGTH = 8192;
const HIGH_SURROGATE_START = 0xd800;
const HIGH_SURROGATE_END = 0xdbff;
const LOW_SURROGATE_START = 0xdc00;
const LOW_SURROGATE_END = 0xdfff;
const PASTE_WHITESPACE_PATTERN = /[\r\n\t]+/g;
const ANSI_CSI_OSC_PATTERN = new RegExp(
	`${ESC}(?:\\[[0-?]*[ -/]*[@-~]|\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\))`,
	"g",
);
const ANSI_DEFAULT_FOREGROUND = "\x1b[39m";
const NEXT_GHOST_WORD_PATTERN = /^[^\S\n]*\S+/u;

// Search input owned by SelectList: navigation, confirm, and cancel. Kept as a
// readonly list so handleSearchInput delegates with one .some() pass instead of
// one keybindingsManager.matches branch per action (keeps cyclomatic complexity
// in check) and can request a render once for all delegated movement.
type SearchKeybinding = Parameters<KeybindingsManager["matches"]>[1];
const DELEGATED_SEARCH_ACTIONS: readonly SearchKeybinding[] = [
	"tui.select.cancel",
	"tui.select.confirm",
	"tui.select.up",
	"tui.select.down",
	"tui.select.pageUp",
	"tui.select.pageDown",
];

export type HistoryEditorOptions = {
	getEntries: () => readonly HistoryEntry[];
	getSearchMatchColorSgr: () => string;
	getSearchSelectedColorSgr: () => string;
	onGhostUnavailable?: (reason: GhostDegradationReason) => void;
	searchLimit?: number;
};

export type WrappedHistoryEditor = EditorComponent & {
	actionHandlers?: Map<AppKeybinding, () => void>;
	onEscape?: () => void;
	onCtrlD?: () => void;
	onPasteImage?: () => void;
	onExtensionShortcut?: (data: string) => boolean;
	disableSubmit?: boolean;
	focused?: boolean;
	getLines?(): string[];
	getCursor?(): EditorCursor;
};

type GhostCapableEditor = WrappedHistoryEditor & {
	getLines(): string[];
	getCursor(): EditorCursor;
	insertTextAtCursor(text: string): void;
};

type SearchPasteState = {
	head: string;
	tail: string;
	truncated: boolean;
};

type SearchState = {
	draft: string;
	query: string;
	paste: SearchPasteState | undefined;
};

export class HistoryEditor extends CustomEditor {
	private searchState: SearchState | undefined;
	private selectList: SelectList | undefined;
	private ghostDisabledReason: GhostDegradationReason | undefined;
	private ghostUnavailableNotified = false;
	private readonly editorTheme: EditorTheme;

	private readonly appTui: TUI;
	private readonly keybindingsManager: KeybindingsManager;
	private readonly inner: WrappedHistoryEditor;
	private readonly options: HistoryEditorOptions;

	constructor(
		appTui: TUI,
		theme: EditorTheme,
		keybindingsManager: KeybindingsManager,
		inner: WrappedHistoryEditor,
		options: HistoryEditorOptions,
	) {
		super(appTui, theme, keybindingsManager);
		this.appTui = appTui;
		this.keybindingsManager = keybindingsManager;
		this.inner = inner;
		this.options = options;
		this.editorTheme = theme;
		const missingReason = missingGhostMethodReason(inner);
		if (missingReason) this.disableGhost(missingReason);
	}

	private syncAppHandlers(): void {
		if (this.inner.actionHandlers instanceof Map) {
			this.inner.actionHandlers.clear();
			for (const [action, handler] of this.actionHandlers) {
				this.inner.actionHandlers.set(action, handler);
			}
		}
		this.inner.onSubmit = this.onSubmit;
		this.inner.onChange = this.onChange;
		this.inner.disableSubmit = this.disableSubmit;
		this.inner.onEscape = this.onEscape;
		this.inner.onCtrlD = this.onCtrlD;
		this.inner.onPasteImage = this.onPasteImage;
		this.inner.onExtensionShortcut = this.onExtensionShortcut;
		this.inner.focused = this.focused;
	}

	private openSearch(): void {
		const draft = this.inner.getText();
		this.searchState = {
			draft,
			query: draft,
			paste: undefined,
		};
		this.selectList = this.buildSelectList(draft);
		this.appTui.requestRender();
	}

	private closeSearch(): void {
		this.searchState = undefined;
		this.selectList = undefined;
		this.appTui.requestRender();
	}

	private cancelSearch(): void {
		const state = this.searchState;
		if (!state) return;
		this.finishSearch(state.draft);
	}

	private confirmSearch(): void {
		const state = this.searchState;
		if (!state) return;
		const selected = this.selectList?.getSelectedItem();
		// Placeholder rows (No match / No history yet) carry an empty value; fall
		// back to the current query so Enter keeps what the user typed and sees in
		// the editor instead of reverting to the pre-search draft. Cancel (escape)
		// is the only path that restores the draft.
		this.finishSearch(selected?.value || state.query);
	}

	// Keep both search exits identical so handler sync cannot drift.
	private finishSearch(text: string): void {
		this.syncAppHandlers();
		this.inner.setText(text);
		this.closeSearch();
	}

	private buildSelectList(query: string): SelectList {
		const entries = [...this.options.getEntries()];
		const limit = this.options.searchLimit ?? DEFAULT_SEARCH_LIMIT;
		const filtered =
			query.length > 0
				? fuzzyFilter(entries, query, (entry) => entry.text).slice(0, limit)
				: entries.slice(0, limit);
		const items: SelectItem[] =
			filtered.length > 0
				? filtered.map((entry) => ({
						value: entry.text,
						label: safeDisplayText(singleLine(entry.text)),
					}))
				: [
						{
							value: "",
							label: entries.length > 0 ? "No match" : "No history yet",
						},
					];
		const selectList = new SelectList(
			items,
			limit,
			this.editorTheme.selectList,
			this.searchListLayout(query),
		);
		selectList.setSelectedIndex(0);
		// Wire confirm/cancel once at construction so openSearch and
		// updateSearchQuery cannot drift apart on handler wiring.
		selectList.onSelect = () => this.confirmSearch();
		selectList.onCancel = () => this.cancelSearch();
		return selectList;
	}

	private searchListLayout(query: string): SelectListLayoutOptions {
		return {
			truncatePrimary: ({ text, maxWidth, isSelected }) => {
				const truncated = truncateToWidth(text, maxWidth, "");
				return highlightMatches(truncated, query, {
					match: this.options.getSearchMatchColorSgr(),
					restore: isSelected ? this.options.getSearchSelectedColorSgr() : ANSI_DEFAULT_FOREGROUND,
				});
			},
		};
	}

	private updateSearchQuery(query: string): void {
		const state = this.searchState;
		if (!state) return;
		state.query = query;
		this.inner.setText(query);
		this.selectList = this.buildSelectList(query);
		this.appTui.requestRender();
	}

	private appendSearchText(state: SearchState, text: string): void {
		if (text.length === 0 || state.query.length >= MAX_SEARCH_QUERY_CODE_UNITS) return;
		const nextQuery = truncateGraphemes(
			`${state.query}${text}`,
			MAX_SEARCH_QUERY_LENGTH,
			MAX_SEARCH_QUERY_CODE_UNITS,
		);
		if (nextQuery.length > state.query.length && nextQuery.startsWith(state.query)) {
			this.updateSearchQuery(nextQuery);
		}
	}

	private finishSearchPaste(state: SearchState, paste: SearchPasteState): void {
		const pasted = sanitizeSearchPaste(paste.head);
		state.paste = undefined;
		this.appendSearchText(state, pasted);
	}

	private consumeSearchPaste(
		state: SearchState,
		paste: SearchPasteState,
		data: string,
		offset: number,
	): number {
		const tailLen = BRACKETED_PASTE_END.length - 1;
		// Check end markers crossing paste.tail -> data[offset..] without splicing
		// the capped head to the tail, which could forge a marker across dropped bytes.
		if (paste.tail.length > 0) {
			const bridge = `${paste.tail}${data.slice(offset, offset + tailLen)}`;
			const bridgeEnd = bridge.indexOf(BRACKETED_PASTE_END);
			if (bridgeEnd >= 0) {
				appendPasteHead(paste, bridge.slice(0, bridgeEnd));
				this.finishSearchPaste(state, paste);
				return offset + bridgeEnd + BRACKETED_PASTE_END.length - paste.tail.length;
			}
		}
		const endIndex = data.indexOf(BRACKETED_PASTE_END, offset);
		if (endIndex >= 0) {
			appendPasteHead(paste, paste.tail, data.charCodeAt(offset));
			appendPasteHead(paste, data.slice(offset, endIndex));
			this.finishSearchPaste(state, paste);
			return endIndex + BRACKETED_PASTE_END.length;
		}
		const combinedLen = paste.tail.length + (data.length - offset);
		const safeLen = Math.max(0, combinedLen - tailLen);
		if (safeLen > 0) {
			const fromTail = Math.min(safeLen, paste.tail.length);
			const tailNext =
				fromTail < paste.tail.length ? paste.tail.charCodeAt(fromTail) : data.charCodeAt(offset);
			appendPasteHead(paste, paste.tail.slice(0, fromTail), tailNext);
			const fromData = safeLen - fromTail;
			const dataEnd = offset + fromData;
			appendPasteHead(paste, data.slice(offset, dataEnd), data.charCodeAt(dataEnd));
			paste.tail = `${paste.tail.slice(fromTail)}${data.slice(dataEnd)}`;
		} else {
			paste.tail = `${paste.tail}${data.slice(offset)}`;
		}
		return data.length;
	}

	private handleSearchSegment(state: SearchState, data: string): void {
		// Navigation, confirm, and cancel are delegated to SelectList. SelectList
		// has no TUI handle and cannot request a render itself; confirm/cancel
		// still reach requestRender via onSelect/onCancel, but arrow/page movement
		// only fires onSelectionChange — request explicitly or the moved marker
		// never redraws.
		if (DELEGATED_SEARCH_ACTIONS.some((action) => this.keybindingsManager.matches(data, action))) {
			this.selectList?.handleInput(data);
			this.appTui.requestRender();
			return;
		}

		if (matchesKey(data, "backspace")) {
			this.updateSearchQuery(removeLastGrapheme(state.query));
			return;
		}

		const printable = decodePrintable(data);
		if (printable !== undefined) this.appendSearchText(state, printable);
	}

	private handleSearchInput(data: string): void {
		// Iterate instead of recursing so repeated paste frames stay O(1) stack and O(n) time.
		let offset = 0;
		while (offset < data.length && this.searchState) {
			const state = this.searchState;
			if (state.paste) {
				offset = this.consumeSearchPaste(state, state.paste, data, offset);
				continue;
			}
			const pasteStart = data.indexOf(BRACKETED_PASTE_START, offset);
			if (pasteStart === offset) {
				state.paste = { head: "", tail: "", truncated: false };
				offset += BRACKETED_PASTE_START.length;
				continue;
			}
			const segmentEnd = pasteStart > offset ? pasteStart : data.length;
			const segment = data.slice(offset, segmentEnd);
			offset = segmentEnd;
			this.handleSearchSegment(state, segment);
		}
	}

	private currentGhostSuffix(): string | undefined {
		if (this.ghostDisabledReason) return undefined;
		if (!hasGhostMethods(this.inner)) return undefined;
		return findGhostSuggestion({
			entries: this.options.getEntries(),
			text: this.inner.getText(),
			lines: this.inner.getLines(),
			cursor: this.inner.getCursor(),
		});
	}

	private acceptGhost(): boolean {
		return this.acceptGhostPart((suffix) => suffix);
	}

	private acceptGhostWord(): boolean {
		return this.acceptGhostPart(nextGhostWord);
	}

	private acceptGhostPart(selectPart: (suffix: string) => string | undefined): boolean {
		if (!hasGhostMethods(this.inner)) return false;
		const suffix = this.currentGhostSuffix();
		if (!suffix) return false;
		const part = selectPart(suffix);
		if (!part) return false;
		this.syncAppHandlers();
		this.inner.insertTextAtCursor(part);
		this.appTui.requestRender();
		return true;
	}

	private handleGhostInput(data: string): boolean {
		if (this.keybindingsManager.matches(data, "tui.editor.cursorWordRight")) {
			return this.acceptGhostWord();
		}
		if (matchesKey(data, "ctrl+e")) return this.acceptGhost();
		return false;
	}

	private renderGhost(lines: string[], width: number, suffix: string): string[] {
		const renderedSuffix = safeDisplayText(firstGhostLine(suffix));
		if (!renderedSuffix) return lines;
		const target = this.findGhostTarget(lines);
		if (!target) return lines;

		// Ghost text owns the cursor cell: slice the typed text up to the cursor
		// block and drop the block so its first grapheme can render inside it
		// (see renderGhostLine). Without this the suggestion lands one column
		// right of the cursor.
		const beforeGhost = target.line.slice(0, target.cursorStart);
		const afterCursor = target.line.slice(target.cursorEnd);
		const remainingWidth = Math.max(0, width - visibleWidth(beforeGhost));
		if (remainingWidth === 0) return lines;

		const visibleGhost = truncateToWidth(renderedSuffix, remainingWidth, "");
		if (!visibleGhost) return lines;

		const nextLines = [...lines];
		nextLines[target.index] = HistoryEditor.renderGhostLine({
			beforeGhost,
			visibleGhost,
			afterCursor,
		});
		return nextLines;
	}

	private static renderGhostLine(input: {
		beforeGhost: string;
		visibleGhost: string;
		afterCursor: string;
	}): string {
		const [cursorGhost = "", ...rest] = segmentGraphemes(input.visibleGhost);
		const restGhost = rest.join("");
		const leadingSpaces = HistoryEditor.leadingSpacesOf(input.afterCursor);
		const nonSpaces = input.afterCursor.slice(leadingSpaces.length);
		// The cursor block used to occupy one cell; removing it frees that cell
		// for the first grapheme, so only the remaining ghost width eats into
		// trailing padding. Without the +1, trailing chrome shifts one column
		// left.
		const remainingSpaces = " ".repeat(
			Math.max(0, visibleWidth(leadingSpaces) + 1 - visibleWidth(input.visibleGhost)),
		);
		return `${input.beforeGhost}${ANSI_DIM_REVERSE}${cursorGhost}${ANSI_RESET}${ANSI_DIM}${restGhost}${ANSI_RESET}${remainingSpaces}${nonSpaces}`;
	}

	private static leadingSpacesOf(text: string): string {
		return text.match(/^ */)?.[0] ?? "";
	}

	// cursorEnd is returned with cursorStart because the two cursor encodings
	// differ in length, so renderGhost cannot derive it from a single constant.
	private findGhostTarget(
		lines: string[],
	): { index: number; line: string; cursorStart: number; cursorEnd: number } | undefined {
		for (const [index, line] of lines.entries()) {
			const cursor = HistoryEditor.findCursorAtEnd(line);
			if (cursor) return { index, line, ...cursor };
		}
		return undefined;
	}

	// Locates the end-of-text cursor in whichever encoding the running host
	// emits; the order of CURSOR_AT_END_RENDERS puts current hosts first.
	private static findCursorAtEnd(
		line: string,
	): { cursorStart: number; cursorEnd: number } | undefined {
		for (const render of CURSOR_AT_END_RENDERS) {
			const cursorStart = line.indexOf(render);
			if (cursorStart >= 0) return { cursorStart, cursorEnd: cursorStart + render.length };
		}
		return undefined;
	}

	private disableGhost(reason: GhostDegradationReason): void {
		this.ghostDisabledReason = reason;
		if (this.ghostUnavailableNotified) return;
		this.ghostUnavailableNotified = true;
		this.options.onGhostUnavailable?.(reason);
	}

	render(width: number): string[] {
		this.inner.borderColor = this.borderColor;
		this.inner.focused = this.focused;
		let renderedLines = this.inner.render(width);
		const ghost = this.currentGhostSuffix();
		if (ghost) renderedLines = this.renderGhost(renderedLines, width, ghost);
		if (this.selectList) return [...this.selectList.render(width), ...renderedLines];
		return renderedLines;
	}

	handleInput(data: string): void {
		if (this.searchState) {
			this.handleSearchInput(data);
			return;
		}
		if (matchesKey(data, "ctrl+r")) {
			this.openSearch();
			return;
		}
		if (this.handleGhostInput(data)) return;
		this.syncAppHandlers();
		this.inner.handleInput(data);
	}

	invalidate(): void {
		this.inner.invalidate();
	}

	getText(): string {
		return this.inner.getText();
	}

	setText(text: string): void {
		this.searchState = undefined;
		this.syncAppHandlers();
		this.inner.setText(text);
	}

	addToHistory(text: string): void {
		this.inner.addToHistory?.(text);
	}

	insertTextAtCursor(text: string): void {
		this.syncAppHandlers();
		this.inner.insertTextAtCursor?.(text);
	}

	getExpandedText(): string {
		return this.inner.getExpandedText?.() ?? this.inner.getText();
	}

	getLines(): string[] {
		return this.inner.getLines?.() ?? this.inner.getText().split("\n");
	}

	getCursor(): EditorCursor {
		const cursor = this.inner.getCursor?.();
		if (cursor) return cursor;
		const lines = this.getLines();
		const lastLineIndex = Math.max(0, lines.length - 1);
		return {
			line: lastLineIndex,
			col: lines[lastLineIndex]?.length ?? 0,
		};
	}

	setAutocompleteProvider(provider: AutocompleteProvider): void {
		this.inner.setAutocompleteProvider?.(provider);
	}

	setPaddingX(padding: number): void {
		this.inner.setPaddingX?.(padding);
	}

	setAutocompleteMaxVisible(maxVisible: number): void {
		this.inner.setAutocompleteMaxVisible?.(maxVisible);
	}
}

function missingGhostMethodReason(
	editor: WrappedHistoryEditor,
): GhostDegradationReason | undefined {
	if (typeof editor.getLines !== "function") return "missing_lines";
	if (typeof editor.getCursor !== "function") return "missing_cursor";
	if (typeof editor.insertTextAtCursor !== "function") return "missing_insertion";
	return undefined;
}

function hasGhostMethods(editor: WrappedHistoryEditor): editor is GhostCapableEditor {
	return missingGhostMethodReason(editor) === undefined;
}

function appendPasteHead(paste: SearchPasteState, chunk: string, nextCode?: number): void {
	if (paste.truncated || chunk.length === 0) return;
	const remaining = MAX_SEARCH_PASTE_BUFFER_LENGTH - paste.head.length;
	if (remaining <= 0) {
		paste.truncated = true;
		return;
	}
	let end = Math.min(chunk.length, remaining);
	if (end < chunk.length) paste.truncated = true;
	const boundaryCode = end < chunk.length ? chunk.charCodeAt(end) : nextCode;
	if (end === remaining && boundaryCode !== undefined && !Number.isNaN(boundaryCode)) {
		const lastCode = chunk.charCodeAt(end - 1);
		if (
			lastCode >= HIGH_SURROGATE_START &&
			lastCode <= HIGH_SURROGATE_END &&
			boundaryCode >= LOW_SURROGATE_START &&
			boundaryCode <= LOW_SURROGATE_END
		) {
			paste.truncated = true;
			end -= 1;
		}
	}
	if (end > 0) paste.head += chunk.slice(0, end);
}

function sanitizeSearchPaste(text: string): string {
	return text
		.replace(ANSI_CSI_OSC_PATTERN, "")
		.replace(PASTE_WHITESPACE_PATTERN, " ")
		.replace(C0_C1_CONTROL_SEQUENCE, "");
}

function decodePrintable(data: string): string | undefined {
	const kitty = decodeKittyPrintable(data);
	if (kitty !== undefined) return HAS_C0_C1_CONTROL.test(kitty) ? undefined : kitty;
	if (data.length === 0 || HAS_C0_C1_CONTROL.test(data)) return undefined;
	return data;
}

function nextGhostWord(text: string): string | undefined {
	// Keep leading whitespace with the word so partial accept preserves spacing.
	return text.match(NEXT_GHOST_WORD_PATTERN)?.[0];
}

function firstGhostLine(text: string): string {
	const newlineIndex = text.indexOf("\n");
	if (newlineIndex < 0) return text;
	const firstLine = text.slice(0, newlineIndex);
	return firstLine.length > 0 ? `${firstLine}${NEWLINE_MARKER}` : NEWLINE_MARKER;
}

function singleLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function safeDisplayText(text: string): string {
	return text.replace(C0_C1_CONTROL_SEQUENCE, CONTROL_DISPLAY);
}
