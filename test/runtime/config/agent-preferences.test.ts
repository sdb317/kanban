import { describe, expect, it } from "vitest";

import {
	areAgentPreferencesEqual,
	normalizeAgentPreferences,
	promoteAgentToDefault,
	resolveDefaultAgentIdFromPreferences,
} from "../../../src/config/agent-preferences-utils";

// Launch-supported agents beyond the core three, appended alphabetically.
const ADDITIONAL_AGENTS = [
	{ id: "codex", enabled: true },
	{ id: "droid", enabled: true },
	{ id: "gemini", enabled: true },
	{ id: "opencode", enabled: true },
];

describe("agent-preferences", () => {
	it("defaults to every launch-supported agent enabled in launch-support order", () => {
		expect(normalizeAgentPreferences(null)).toEqual([
			{ id: "kiro", enabled: true },
			{ id: "claude", enabled: true },
			{ id: "cline", enabled: true },
			...ADDITIONAL_AGENTS,
		]);
	});

	it("keeps file order, drops unknown/duplicate ids and appends missing agents", () => {
		expect(
			normalizeAgentPreferences({
				agents: [
					{ id: "cline", enabled: false },
					{ id: "gemini", enabled: false },
					{ id: "not-an-agent", enabled: true },
					{ id: "cline", enabled: true },
					{ id: "claude" },
					"garbage",
				],
			}),
		).toEqual([
			{ id: "cline", enabled: false },
			{ id: "gemini", enabled: false },
			{ id: "claude", enabled: true },
			{ id: "kiro", enabled: true },
			{ id: "codex", enabled: true },
			{ id: "droid", enabled: true },
			{ id: "opencode", enabled: true },
		]);
	});

	it("re-enables the first agent when every agent is disabled", () => {
		const allDisabled = normalizeAgentPreferences(null).map((preference) => ({ ...preference, enabled: false }));
		const preferences = normalizeAgentPreferences([{ id: "claude", enabled: false }, ...allDisabled]);
		expect(preferences[0]).toEqual({ id: "claude", enabled: true });
		expect(preferences.filter((preference) => preference.enabled)).toHaveLength(1);
		expect(resolveDefaultAgentIdFromPreferences(preferences, "kiro")).toBe("claude");
	});

	it("resolves the default to the top-most enabled agent", () => {
		const preferences = normalizeAgentPreferences([
			{ id: "kiro", enabled: false },
			{ id: "cline", enabled: true },
		]);
		expect(resolveDefaultAgentIdFromPreferences(preferences, "kiro")).toBe("cline");
	});

	it("promotes an agent to the top and enables it", () => {
		const promoted = promoteAgentToDefault(
			[
				{ id: "kiro", enabled: true },
				{ id: "claude", enabled: true },
				{ id: "cline", enabled: false },
			],
			"cline",
		);
		expect(promoted).toEqual([
			{ id: "cline", enabled: true },
			{ id: "kiro", enabled: true },
			{ id: "claude", enabled: true },
			...ADDITIONAL_AGENTS,
		]);
	});

	it("compares order and enabled state", () => {
		const base = normalizeAgentPreferences(null);
		expect(areAgentPreferencesEqual(base, normalizeAgentPreferences(null))).toBe(true);
		expect(areAgentPreferencesEqual(base, promoteAgentToDefault(base, "claude"))).toBe(false);
	});
});
