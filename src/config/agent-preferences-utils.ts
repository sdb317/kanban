// Pure helpers for the ordered agent list. Shared by the runtime and the
// web-ui (via the `@runtime-agent-preferences` alias), so keep this file free
// of Node-only imports.
import { getRuntimeLaunchSupportedAgentCatalog } from "../core/agent-catalog";
import type { RuntimeAgentId, RuntimeAgentPreference } from "../core/api-contract";

function parseAgentPreferenceEntry(entry: unknown): RuntimeAgentPreference | null {
	if (!entry || typeof entry !== "object") {
		return null;
	}
	const record = entry as Record<string, unknown>;
	// Only launch-supported agents are configurable; unknown ids are dropped.
	const catalogEntry = getRuntimeLaunchSupportedAgentCatalog().find((candidate) => candidate.id === record.id);
	if (!catalogEntry) {
		return null;
	}
	return {
		id: catalogEntry.id,
		// A missing or invalid flag keeps the agent available.
		enabled: typeof record.enabled === "boolean" ? record.enabled : true,
	};
}

function extractRawEntries(raw: unknown): unknown[] {
	if (Array.isArray(raw)) {
		return raw;
	}
	if (raw && typeof raw === "object" && Array.isArray((raw as { agents?: unknown }).agents)) {
		return (raw as { agents: unknown[] }).agents;
	}
	return [];
}

/**
 * Builds the complete ordered list of launch-supported agents.
 * - Valid entries from `raw` keep their order; duplicates and unsupported ids are dropped.
 * - Supported agents missing from `raw` are appended (enabled) in catalog order.
 * - At least one agent is always enabled (the first one, if every agent was disabled).
 */
export function normalizeAgentPreferences(raw: unknown): RuntimeAgentPreference[] {
	const seen = new Set<RuntimeAgentId>();
	const preferences: RuntimeAgentPreference[] = [];
	for (const entry of extractRawEntries(raw)) {
		const parsed = parseAgentPreferenceEntry(entry);
		if (parsed && !seen.has(parsed.id)) {
			seen.add(parsed.id);
			preferences.push(parsed);
		}
	}
	for (const catalogEntry of getRuntimeLaunchSupportedAgentCatalog()) {
		if (!seen.has(catalogEntry.id)) {
			preferences.push({ id: catalogEntry.id, enabled: true });
		}
	}
	const firstPreference = preferences[0];
	if (firstPreference && !preferences.some((preference) => preference.enabled)) {
		preferences[0] = { ...firstPreference, enabled: true };
	}
	return preferences;
}

/** Moves `agentId` to the top of the list and enables it, making it the default agent. */
export function promoteAgentToDefault(
	preferences: readonly RuntimeAgentPreference[],
	agentId: RuntimeAgentId,
): RuntimeAgentPreference[] {
	const rest = preferences.filter((preference) => preference.id !== agentId);
	return normalizeAgentPreferences([{ id: agentId, enabled: true }, ...rest]);
}

export function resolveDefaultAgentIdFromPreferences(
	preferences: readonly RuntimeAgentPreference[],
	fallback: RuntimeAgentId,
): RuntimeAgentId {
	return preferences.find((preference) => preference.enabled)?.id ?? fallback;
}

export function areAgentPreferencesEqual(
	left: readonly RuntimeAgentPreference[],
	right: readonly RuntimeAgentPreference[],
): boolean {
	return (
		left.length === right.length &&
		left.every((preference, index) => {
			const other = right[index];
			return other !== undefined && other.id === preference.id && other.enabled === preference.enabled;
		})
	);
}
