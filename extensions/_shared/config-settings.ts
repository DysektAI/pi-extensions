/**
 * Cross-extension config settings registry.
 *
 * Other extensions can register toggles, searchable model pickers, or actions
 * that appear in `/config` without each extension owning the command. Storage is
 * on globalThis so a single registry is shared even if multiple package copies
 * load.
 *
 * Example:
 *
 *   import { registerConfigSetting } from "./config-settings.ts";
 *   registerConfigSetting({
 *     id: "recaps",
 *     label: "Session recaps",
 *     group: "UI & Session",
 *     values: ["on", "off"],
 *     get: () => enabled ? "on" : "off",
 *     set: (v) => { enabled = v === "on"; },
 *   });
 */

export type ConfigSettingKind = "enum" | "model" | "action";

export interface ConfigSetting {
	/** Stable id (also used by `/config <id>` shortcuts). */
	id: string;
	/** Label shown in the `/config` menu. */
	label: string;
	/** Category/submenu name shown in `/config` root (default: "General"). */
	group?: string;
	/** Interaction kind: "enum" (default), "model" (searchable model + thinking picker), or "action". */
	kind?: ConfigSettingKind;
	/** Allowed values for "enum" settings (may be empty for "model" or "action"). */
	values: string[];
	get: () => string;
	set: (value: string) => void | Promise<void>;
	/** Action callback when kind === "action". */
	run?: (ctx: any) => void | Promise<void>;
	/** Whether kind === "model" allows resetting to "auto". */
	allowAuto?: boolean;
	/** Whether to include in `/config export` and `/config import` (default: true for enum/model, false for action). */
	portable?: boolean;
}

export const PREFERRED_GROUP_ORDER: readonly string[] = [
	"Agents & Verification",
	"Legacy Subagent models",
	"Helper Models",
	"UI & Session",
	"Search & Web",
	"LSP",
	"Discord",
	"System & Sync",
	"General",
];

const REGISTRY_KEY = "__piConfigSettings";

type Registry = Map<string, ConfigSetting>;

function registry(): Registry {
	const g = globalThis as typeof globalThis & { [REGISTRY_KEY]?: Registry };
	if (!(g[REGISTRY_KEY] instanceof Map)) {
		g[REGISTRY_KEY] = new Map();
	}
	return g[REGISTRY_KEY]!;
}

export function getSettingKind(setting: Pick<ConfigSetting, "kind">): ConfigSettingKind {
	if (setting.kind === "model" || setting.kind === "action") return setting.kind;
	return "enum";
}

export function getSettingGroup(setting: Pick<ConfigSetting, "group">): string {
	const trimmed = setting.group?.trim();
	return trimmed ? trimmed : "General";
}

export function isSettingPortable(setting: Pick<ConfigSetting, "kind" | "portable">): boolean {
	if (getSettingKind(setting) === "action") return false;
	return setting.portable !== false;
}

/** Register (or replace) a setting. Returns an unregister function. */
export function registerConfigSetting(setting: ConfigSetting): () => void {
	const map = registry();
	map.set(setting.id, setting);
	return () => {
		const current = map.get(setting.id);
		if (current === setting) map.delete(setting.id);
	};
}

export function getConfigSetting(id: string): ConfigSetting | undefined {
	return registry().get(id);
}

/** Sorted by label for stable menus. */
export function listConfigSettings(): ConfigSetting[] {
	return [...registry().values()].sort((a, b) => a.label.localeCompare(b.label));
}

/** Distinct group names in preferred menu order, then alphabetically for custom groups. */
export function listConfigGroups(): string[] {
	const seen = new Set<string>();
	for (const setting of registry().values()) {
		seen.add(getSettingGroup(setting));
	}
	const ordered: string[] = [];
	for (const group of PREFERRED_GROUP_ORDER) {
		if (seen.delete(group)) ordered.push(group);
	}
	const rest = [...seen].sort((a, b) => a.localeCompare(b));
	return [...ordered, ...rest];
}

/** Settings in a single group, sorted by label. */
export function listConfigSettingsByGroup(group: string): ConfigSetting[] {
	return listConfigSettings().filter((s) => getSettingGroup(s) === group);
}

/**
 * Toggle/cycle a setting to the next value in order, wrapping around
 * (for two-value toggles this flips on↔off).
 */
export function cycleConfigSetting(setting: ConfigSetting): string {
	const current = setting.get();
	const idx = setting.values.indexOf(current);
	// Advance to the next value (wrapping), so multi-value settings cycle through
	// every option; unknown current values start at the first option.
	const next = setting.values.length === 0 ? current : setting.values[(idx + 1) % setting.values.length]!;
	void setting.set(next);
	return next;
}
