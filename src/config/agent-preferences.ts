// Ordered, per-agent enable/disable preferences stored in a standalone file
// (`~/.kanban/agents.json`) so the agent setup can be copied between machines.
// The top-most enabled agent is the default agent for new tasks.
import { readFile } from "node:fs/promises";
import type { RuntimeAgentPreference } from "../core/api-contract";
import { lockedFileSystem } from "../fs/locked-file-system";
import { normalizeAgentPreferences } from "./agent-preferences-utils";

export {
	areAgentPreferencesEqual,
	normalizeAgentPreferences,
	promoteAgentToDefault,
	resolveDefaultAgentIdFromPreferences,
} from "./agent-preferences-utils";

export const AGENT_PREFERENCES_FILENAME = "agents.json";

interface AgentPreferencesFileShape {
	agents: RuntimeAgentPreference[];
}

/** Returns the raw parsed file contents, or `null` when the file is missing or not valid JSON. */
export async function readAgentPreferencesFile(path: string): Promise<unknown | null> {
	try {
		return JSON.parse(await readFile(path, "utf8")) as unknown;
	} catch {
		return null;
	}
}

/** Writes the normalized list. Callers are expected to hold the file lock. */
export async function writeAgentPreferencesFile(
	path: string,
	preferences: readonly RuntimeAgentPreference[],
): Promise<void> {
	const payload: AgentPreferencesFileShape = {
		agents: normalizeAgentPreferences(preferences),
	};
	await lockedFileSystem.writeJsonFileAtomic(path, payload, { lock: null });
}
