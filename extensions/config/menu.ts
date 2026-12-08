/**
 * Custom TUI menu component for `/config`.
 *
 * Provides:
 *   - Wrap-around Up/Down navigation (top <-> bottom)
 *   - Single-line two-column aligned rows truncated cleanly to terminal width
 *   - Live multi-line detail preview panel for the currently highlighted category
 *   - Cursor memory (`initialIndex`) across toggles and submenu returns
 *   - Automatic fallback to `ctx.ui.select` outside the TUI (RPC / tests)
 */

export interface MenuDetailRow {
	label: string;
	value: string;
}

export interface ConfigMenuRow {
	label: string;
	value?: string;
	details?: MenuDetailRow[];
}

export interface ConfigMenuOptions {
	title: string;
	rows: ConfigMenuRow[];
	initialIndex?: number;
	cancelLabel?: string;
	maxVisible?: number;
}

export interface TuiWidthHelpers {
	truncateToWidth: (text: string, maxWidth: number, ellipsis?: string) => string;
	visibleWidth: (text: string) => number;
}

const DEFAULT_MAX_VISIBLE = 12;
const MAX_DETAIL_LINES = 8;

/** Strip ANSI escape sequences for fallback width calculation when pi-tui isn't loaded. */
function stripAnsi(text: string): string {
	return text.replace(/\x1b\[[0-9;]*m/g, "");
}

const FALLBACK_WIDTH_HELPERS: TuiWidthHelpers = {
	visibleWidth: (text: string) => stripAnsi(text).length,
	truncateToWidth: (text: string, maxWidth: number, ellipsis = "…") => {
		if (maxWidth <= 0) return "";
		const plain = stripAnsi(text);
		if (plain.length <= maxWidth) return text;
		if (maxWidth <= ellipsis.length) return plain.slice(0, maxWidth);
		return plain.slice(0, maxWidth - ellipsis.length) + ellipsis;
	},
};

async function loadWidthHelpers(): Promise<TuiWidthHelpers> {
	try {
		const mod = (await import("@earendil-works/pi-tui")) as Partial<TuiWidthHelpers>;
		if (typeof mod.truncateToWidth === "function" && typeof mod.visibleWidth === "function") {
			return { truncateToWidth: mod.truncateToWidth, visibleWidth: mod.visibleWidth };
		}
	} catch {
		/* fall back to plain width helpers */
	}
	return FALLBACK_WIDTH_HELPERS;
}

/** Wrap-around index helper: moving up at 0 goes to length - 1; down at length - 1 goes to 0. */
export function wrapIndex(current: number, delta: number, length: number): number {
	if (length <= 0) return 0;
	return ((current + delta) % length + length) % length;
}

function padRightVisible(text: string, targetWidth: number, visibleWidth: (t: string) => number): string {
	const pad = Math.max(0, targetWidth - visibleWidth(text));
	return pad > 0 ? text + " ".repeat(pad) : text;
}

function fgOrRaw(theme: any, color: string, text: string): string {
	return typeof theme?.fg === "function" ? theme.fg(color, text) : text;
}

function boldOrRaw(theme: any, text: string): string {
	return typeof theme?.bold === "function" ? theme.bold(text) : text;
}

/**
 * Format a single menu row as one non-wrapping line aligned into two columns.
 */
export function formatSingleLineRow(
	row: ConfigMenuRow,
	labelColWidth: number,
	isSelected: boolean,
	width: number,
	theme: any,
	helpers: TuiWidthHelpers = FALLBACK_WIDTH_HELPERS,
): string {
	const safeWidth = Math.max(10, width);
	const prefix = isSelected ? fgOrRaw(theme, "accent", " → ") : "   ";
	const prefixWidth = 3;
	const maxLabelWidth = Math.max(8, safeWidth - prefixWidth);
	const truncatedLabel = helpers.truncateToWidth(row.label, maxLabelWidth);
	const styledLabel = isSelected
		? fgOrRaw(theme, "accent", boldOrRaw(theme, truncatedLabel))
		: fgOrRaw(theme, "text", truncatedLabel);

	const value = row.value?.trim();
	if (!value) {
		return helpers.truncateToWidth(`${prefix}${styledLabel}`, safeWidth);
	}

	const labelCellWidth = Math.min(labelColWidth, maxLabelWidth);
	const paddedLabel =
		helpers.visibleWidth(truncatedLabel) < labelCellWidth
			? padRightVisible(styledLabel, labelCellWidth, helpers.visibleWidth)
			: styledLabel;
	const gap = "  ";
	const remaining = safeWidth - prefixWidth - helpers.visibleWidth(paddedLabel) - gap.length;
	if (remaining <= 3) {
		return helpers.truncateToWidth(`${prefix}${styledLabel}`, safeWidth);
	}

	const truncatedValue = helpers.truncateToWidth(value, remaining);
	const styledValue = fgOrRaw(theme, isSelected ? "text" : "muted", truncatedValue);
	return helpers.truncateToWidth(`${prefix}${paddedLabel}${gap}${styledValue}`, safeWidth);
}

function isKeyMatch(kb: any, data: string, action: string, fallbacks: readonly string[]): boolean {
	if (typeof kb?.matches === "function" && kb.matches(data, action)) return true;
	return fallbacks.includes(data);
}

export class ConfigMenuComponent {
	selectedIndex: number;
	private tui: any;
	private theme: any;
	private kb: any;
	private options: ConfigMenuOptions;
	private onSelect: (index: number) => void;
	private onCancel: () => void;
	private helpers: TuiWidthHelpers;

	constructor(
		tui: any,
		theme: any,
		kb: any,
		options: ConfigMenuOptions,
		onSelect: (index: number) => void,
		onCancel: () => void,
		helpers: TuiWidthHelpers = FALLBACK_WIDTH_HELPERS,
	) {
		this.tui = tui;
		this.theme = theme;
		this.kb = kb;
		this.options = options;
		this.onSelect = onSelect;
		this.onCancel = onCancel;
		this.helpers = helpers;
		const len = options.rows.length;
		this.selectedIndex = len > 0 ? Math.max(0, Math.min(options.initialIndex ?? 0, len - 1)) : 0;
	}

	invalidate(): void {
		/* stateless render */
	}

	dispose(): void {
		/* nothing to clean up */
	}

	handleInput(data: string): void {
		const len = this.options.rows.length;
		if (isKeyMatch(this.kb, data, "tui.select.up", ["\x1b[A", "k"])) {
			if (len > 0) {
				this.selectedIndex = wrapIndex(this.selectedIndex, -1, len);
				this.tui?.requestRender?.();
			}
			return;
		}
		if (isKeyMatch(this.kb, data, "tui.select.down", ["\x1b[B", "j"])) {
			if (len > 0) {
				this.selectedIndex = wrapIndex(this.selectedIndex, 1, len);
				this.tui?.requestRender?.();
			}
			return;
		}
		if (isKeyMatch(this.kb, data, "tui.select.confirm", ["\r", "\n"])) {
			if (len > 0) this.onSelect(this.selectedIndex);
			return;
		}
		if (isKeyMatch(this.kb, data, "tui.select.cancel", ["\x1b", "\x03"])) {
			this.onCancel();
		}
	}

	render(width: number): string[] {
		const innerWidth = Math.max(20, width);
		const lines: string[] = [];
		const border = fgOrRaw(this.theme, "border", "─".repeat(innerWidth));
		const rows = this.options.rows;
		const maxVisible = Math.max(1, this.options.maxVisible ?? DEFAULT_MAX_VISIBLE);

		lines.push(border);
		lines.push("");
		const titleText = this.helpers.truncateToWidth(this.options.title, innerWidth - 2);
		lines.push(` ${fgOrRaw(this.theme, "accent", boldOrRaw(this.theme, titleText))}`);
		lines.push("");

		const startIndex =
			rows.length <= maxVisible
				? 0
				: Math.max(0, Math.min(this.selectedIndex - Math.floor(maxVisible / 2), rows.length - maxVisible));
		const endIndex = Math.min(startIndex + maxVisible, rows.length);

		const maxLabel = rows.reduce((m, r) => Math.max(m, this.helpers.visibleWidth(r.label)), 16);
		const labelColWidth = Math.min(maxLabel, Math.max(14, Math.floor(innerWidth * 0.46)));

		for (let i = startIndex; i < endIndex; i++) {
			const row = rows[i]!;
			lines.push(formatSingleLineRow(row, labelColWidth, i === this.selectedIndex, innerWidth, this.theme, this.helpers));
		}

		if (startIndex > 0 || endIndex < rows.length) {
			lines.push(fgOrRaw(this.theme, "muted", `   (${this.selectedIndex + 1}/${rows.length})`));
		}

		const hasAnyDetails = rows.some((r) => (r.details?.length ?? 0) > 0);
		if (hasAnyDetails) {
			const selectedRow = rows[this.selectedIndex];
			const details = selectedRow?.details ?? [];
			lines.push("");
			lines.push(` ${fgOrRaw(this.theme, "border", "─".repeat(Math.max(10, innerWidth - 2)))}`);
			const headerLabel = (selectedRow?.label ?? "").replace(/^▸\s*/, "").trim();
			lines.push(
				this.helpers.truncateToWidth(
					`  ${fgOrRaw(this.theme, "muted", boldOrRaw(this.theme, headerLabel))}`,
					innerWidth,
				),
			);
			const shown = details.slice(0, MAX_DETAIL_LINES);
			const detailColWidth = Math.min(
				shown.reduce((m, d) => Math.max(m, this.helpers.visibleWidth(d.label)), 16),
				Math.max(14, Math.floor(innerWidth * 0.42)),
			);
			for (const d of shown) {
				const dLabel = this.helpers.truncateToWidth(d.label, detailColWidth);
				const padded = padRightVisible(fgOrRaw(this.theme, "muted", dLabel), detailColWidth, this.helpers.visibleWidth);
				const remaining = Math.max(4, innerWidth - 4 - detailColWidth - 2);
				const dVal = this.helpers.truncateToWidth(d.value, remaining);
				lines.push(this.helpers.truncateToWidth(`    ${padded}  ${fgOrRaw(this.theme, "text", dVal)}`, innerWidth));
			}
			if (details.length > MAX_DETAIL_LINES) {
				lines.push(fgOrRaw(this.theme, "muted", `    … +${details.length - MAX_DETAIL_LINES} more`));
			}
		}

		lines.push("");
		const cancelHint = this.options.cancelLabel ?? "cancel";
		const hint = this.helpers.truncateToWidth(` ↑↓ navigate  enter select  esc ${cancelHint}`, innerWidth);
		lines.push(fgOrRaw(this.theme, "muted", hint));
		lines.push("");
		lines.push(border);
		return lines;
	}
}

/**
 * Show a wrap-around `/config` menu in the TUI, or fall back to `ctx.ui.select` outside the TUI.
 */
export async function selectConfigMenu(ctx: any, options: ConfigMenuOptions): Promise<number | undefined> {
	if (ctx.mode === "tui" && typeof ctx.ui?.custom === "function") {
		const helpers = await loadWidthHelpers();
		return ctx.ui.custom((tui: any, theme: any, kb: any, done: (index: number | undefined) => void) => {
			return new ConfigMenuComponent(
				tui,
				theme,
				kb,
				options,
				(index) => done(index),
				() => done(undefined),
				helpers,
			);
		});
	}

	const fallbackRows = options.rows.map((row) => (row.value ? `${row.label}: ${row.value}` : row.label));
	const choice = await ctx.ui.select(options.title, fallbackRows);
	if (choice === undefined) return undefined;
	const idx = fallbackRows.indexOf(choice);
	return idx >= 0 ? idx : undefined;
}
