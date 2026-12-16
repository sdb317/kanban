// Persists Kanban-owned runtime preferences on disk.
// This module should store Kanban settings such as selected agents,
// shortcuts, and prompt templates, not SDK-owned Cline secrets or OAuth data.
import { readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { getRuntimeAgentCatalogEntry, isRuntimeAgentLaunchSupported } from "../core/agent-catalog";
import type { RuntimeAgentId, RuntimeAgentPreference, RuntimeProjectShortcut } from "../core/api-contract";
import { type LockRequest, lockedFileSystem } from "../fs/locked-file-system";
import { detectGitRoot } from "../state/workspace-state";
import { detectInstalledCommands } from "../terminal/agent-registry";
import {
	AGENT_PREFERENCES_FILENAME,
	areAgentPreferencesEqual,
	normalizeAgentPreferences,
	promoteAgentToDefault,
	readAgentPreferencesFile,
	resolveDefaultAgentIdFromPreferences,
	writeAgentPreferencesFile,
} from "./agent-preferences";
import { areRuntimeProjectShortcutsEqual } from "./shortcut-utils";
import {
	parseWorktreeSettingValue,
	resolveEffectiveWorktreesEnabled,
	WORKTREES_REQUIRE_GIT_MESSAGE,
} from "./worktree-setting";

interface RuntimeGlobalConfigFileShape {
	selectedAgentId?: RuntimeAgentId;
	selectedShortcutLabel?: string;
	agentAutonomousModeEnabled?: boolean;
	readyForReviewNotificationsEnabled?: boolean;
	commitPromptTemplate?: string;
	openPrPromptTemplate?: string;
	// `unknown` because the file may hold an invalid (non-boolean) value.
	worktreesEnabled?: unknown;
}

interface RuntimeProjectConfigFileShape {
	shortcuts?: RuntimeProjectShortcut[];
	// `unknown` because the file may hold an invalid (non-boolean) value.
	worktreesEnabled?: unknown;
}

export interface RuntimeConfigState {
	globalConfigPath: string;
	projectConfigPath: string | null;
	/** Standalone agents file (`~/.kanban/agents.json`). */
	agentConfigPath: string;
	/** Ordered agent list; the first enabled entry is `selectedAgentId`. */
	agentPreferences: RuntimeAgentPreference[];
	/** Default agent, derived from `agentPreferences`. */
	selectedAgentId: RuntimeAgentId;
	selectedShortcutLabel: string | null;
	agentAutonomousModeEnabled: boolean;
	readyForReviewNotificationsEnabled: boolean;
	shortcuts: RuntimeProjectShortcut[];
	commitPromptTemplate: string;
	openPrPromptTemplate: string;
	commitPromptTemplateDefault: string;
	openPrPromptTemplateDefault: string;
	globalWorktreesEnabled: boolean | null;
	projectWorktreesEnabled: boolean | null;
	worktreesEnabled: boolean;
}

export interface RuntimeConfigUpdateInput {
	/** Promotes this agent to the top of the agent list (ignored when `agentPreferences` is set). */
	selectedAgentId?: RuntimeAgentId;
	agentPreferences?: RuntimeAgentPreference[];
	selectedShortcutLabel?: string | null;
	agentAutonomousModeEnabled?: boolean;
	readyForReviewNotificationsEnabled?: boolean;
	shortcuts?: RuntimeProjectShortcut[];
	commitPromptTemplate?: string;
	openPrPromptTemplate?: string;
	// Global worktree setting.
	worktreesEnabled?: boolean;
	// Project override; `null` clears the override.
	projectWorktreesEnabled?: boolean | null;
}

const RUNTIME_HOME_DIR = ".kanban";
const CONFIG_FILENAME = "config.json";
const PROJECT_CONFIG_DIR = ".kanban";
const PROJECT_CONFIG_FILENAME = "config.json";
const DEFAULT_AGENT_ID: RuntimeAgentId = "kiro";
const AUTO_SELECT_AGENT_PRIORITY: readonly RuntimeAgentId[] = ["kiro", "claude"];
const DEFAULT_AGENT_AUTONOMOUS_MODE_ENABLED = true;
const DEFAULT_READY_FOR_REVIEW_NOTIFICATIONS_ENABLED = true;
const DEFAULT_COMMIT_PROMPT_TEMPLATE = `You are in a worktree on a detached HEAD. When you are finished with the task, commit the working changes onto {{base_ref}}.

- Do not run destructive commands: git reset --hard, git clean -fdx, git worktree remove, rm/mv on repository paths.
- Do not edit files outside git workflows unless required for conflict resolution.
- Preserve any pre-existing user uncommitted changes in the base worktree.

Steps:
1. In the current task worktree, stage and create a commit for the pending task changes.
2. Find where {{base_ref}} is checked out:
   - Run: git worktree list --porcelain
   - If branch {{base_ref}} is checked out in path P, use that P.
   - If not checked out anywhere, use current worktree as P by checking out {{base_ref}} there.
3. In P, verify current branch is {{base_ref}}.
4. If P has uncommitted changes, stash them: git -C P stash push -u -m "kanban-pre-cherry-pick"
5. Cherry-pick the task commit into P. If this fails because .git/index.lock exists, wait briefly for any active git process to finish. If the lock remains and no git process is active, treat the lock as stale, remove it, and retry.
6. If cherry-pick conflicts, resolve carefully, preserving both the intended task changes and existing user edits.
7. If step 4 created a new stash entry, restore that stash with: git -C P stash pop <stash-ref>
8. If stash pop conflicts, resolve them while preserving pre-existing user edits.
9. Report:
   - Final commit hash
   - Final commit message
   - Whether stash was used
   - Whether conflicts were resolved
   - Any remaining manual follow-up needed`;
const DEFAULT_OPEN_PR_PROMPT_TEMPLATE = `You are in a worktree on a detached HEAD. When you are finished with the task, open a pull request against {{base_ref}}.

- Do not run destructive commands: git reset --hard, git clean -fdx, git worktree remove, rm/mv on repository paths.
- Do not modify the base worktree.
- Keep all PR preparation in the current task worktree.

Steps:
1. Ensure all intended changes are committed in the current task worktree.
2. If currently on detached HEAD, create a branch at the current commit in this worktree.
3. Push the branch to origin and set upstream.
4. Create a pull request with base {{base_ref}} and head as the pushed branch (use gh CLI if available).
5. If a pull request already exists for the same head and base, return that existing PR URL instead of creating a duplicate.
6. If PR creation is blocked, explain exactly why and provide the exact commands to complete it manually.
7. Report:
   - PR title: PR URL
   - Base branch
   - Head branch
   - Any follow-up needed`;

export function pickBestInstalledAgentIdFromDetected(detectedCommands: readonly string[]): RuntimeAgentId | null {
	const detected = new Set(detectedCommands);
	for (const agentId of AUTO_SELECT_AGENT_PRIORITY) {
		const catalogEntry = getRuntimeAgentCatalogEntry(agentId);
		const binary = catalogEntry?.binary ?? agentId;
		if (detected.has(binary) || detected.has(agentId)) {
			return agentId;
		}
	}
	return null;
}

function getRuntimeHomePath(): string {
	return join(homedir(), RUNTIME_HOME_DIR);
}

function normalizeAgentId(agentId: RuntimeAgentId | string | null | undefined): RuntimeAgentId {
	if (
		(agentId === "claude" ||
			agentId === "codex" ||
			agentId === "gemini" ||
			agentId === "opencode" ||
			agentId === "droid" ||
			agentId === "kiro" ||
			agentId === "cline") &&
		isRuntimeAgentLaunchSupported(agentId)
	) {
		return agentId;
	}
	return DEFAULT_AGENT_ID;
}

function pickBestInstalledAgentId(): RuntimeAgentId | null {
	return pickBestInstalledAgentIdFromDetected(detectInstalledCommands());
}

function normalizeShortcut(shortcut: RuntimeProjectShortcut): RuntimeProjectShortcut | null {
	if (!shortcut || typeof shortcut !== "object") {
		return null;
	}

	const label = typeof shortcut.label === "string" ? shortcut.label.trim() : "";
	const command = typeof shortcut.command === "string" ? shortcut.command.trim() : "";
	const icon = typeof shortcut.icon === "string" ? shortcut.icon.trim() : "";

	if (!label || !command) {
		return null;
	}

	return {
		label,
		command,
		icon: icon || undefined,
	};
}

function normalizeShortcuts(shortcuts: RuntimeProjectShortcut[] | null | undefined): RuntimeProjectShortcut[] {
	if (!Array.isArray(shortcuts)) {
		return [];
	}
	const normalized: RuntimeProjectShortcut[] = [];
	for (const shortcut of shortcuts) {
		const parsed = normalizeShortcut(shortcut);
		if (parsed) {
			normalized.push(parsed);
		}
	}
	return normalized;
}

function normalizePromptTemplate(value: unknown, fallback: string): string {
	if (typeof value !== "string") {
		return fallback;
	}
	const normalized = value.trim();
	return normalized.length > 0 ? value : fallback;
}

function normalizeBoolean(value: unknown, fallback: boolean): boolean {
	if (typeof value === "boolean") {
		return value;
	}
	return fallback;
}

function normalizeShortcutLabel(value: unknown): string | null {
	if (typeof value !== "string") {
		return null;
	}
	const normalized = value.trim();
	return normalized.length > 0 ? normalized : null;
}

function hasOwnKey<T extends object>(value: T | null, key: keyof T): boolean {
	if (!value) {
		return false;
	}
	return Object.hasOwn(value, key);
}

export function getRuntimeGlobalConfigPath(): string {
	return join(getRuntimeHomePath(), CONFIG_FILENAME);
}

export function getRuntimeProjectConfigPath(cwd: string): string {
	return join(resolve(cwd), PROJECT_CONFIG_DIR, PROJECT_CONFIG_FILENAME);
}

export function getRuntimeAgentConfigPath(): string {
	return join(getRuntimeHomePath(), AGENT_PREFERENCES_FILENAME);
}

interface RuntimeConfigPaths {
	globalConfigPath: string;
	projectConfigPath: string | null;
	agentConfigPath: string;
}

/**
 * The agents file is authoritative once it exists. Before that, the legacy
 * `selectedAgentId` from the global config is promoted to the top so existing
 * setups keep their default agent.
 */
function resolveAgentPreferences(
	agentPreferencesRaw: unknown | null,
	legacySelectedAgentId: RuntimeAgentId | string | null | undefined,
): RuntimeAgentPreference[] {
	if (agentPreferencesRaw !== null) {
		return normalizeAgentPreferences(agentPreferencesRaw);
	}
	return promoteAgentToDefault(normalizeAgentPreferences(null), normalizeAgentId(legacySelectedAgentId));
}

function resolveNextAgentPreferences(
	current: RuntimeConfigState,
	updates: RuntimeConfigUpdateInput,
): RuntimeAgentPreference[] {
	if (updates.agentPreferences !== undefined) {
		return normalizeAgentPreferences(updates.agentPreferences);
	}
	if (updates.selectedAgentId !== undefined) {
		const requestedAgentId = normalizeAgentId(updates.selectedAgentId);
		if (requestedAgentId !== current.selectedAgentId) {
			return promoteAgentToDefault(current.agentPreferences, requestedAgentId);
		}
	}
	return current.agentPreferences;
}

/**
 * Re-reads the agents file so edits made outside Kanban (for example a file
 * copied from another machine) apply without restarting the runtime.
 */
export async function refreshRuntimeConfigAgentPreferences(current: RuntimeConfigState): Promise<RuntimeConfigState> {
	const raw = await readAgentPreferencesFile(current.agentConfigPath);
	if (raw === null) {
		return current;
	}
	const agentPreferences = normalizeAgentPreferences(raw);
	if (areAgentPreferencesEqual(agentPreferences, current.agentPreferences)) {
		return current;
	}
	return {
		...current,
		agentPreferences,
		selectedAgentId: resolveDefaultAgentIdFromPreferences(agentPreferences, DEFAULT_AGENT_ID),
	};
}

function normalizePathForComparison(path: string): string {
	const normalized = resolve(path).replaceAll("\\", "/");
	return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function resolveRuntimeConfigPaths(cwd: string | null): RuntimeConfigPaths {
	const globalConfigPath = getRuntimeGlobalConfigPath();
	const agentConfigPath = getRuntimeAgentConfigPath();
	if (cwd === null) {
		return {
			globalConfigPath,
			projectConfigPath: null,
			agentConfigPath,
		};
	}

	const normalizedCwd = normalizePathForComparison(cwd);
	const normalizedHome = normalizePathForComparison(homedir());
	if (normalizedCwd === normalizedHome) {
		return {
			globalConfigPath,
			projectConfigPath: null,
			agentConfigPath,
		};
	}

	return {
		globalConfigPath,
		projectConfigPath: getRuntimeProjectConfigPath(cwd),
		agentConfigPath,
	};
}

function getRuntimeConfigLockRequests(cwd: string | null): LockRequest[] {
	const paths = resolveRuntimeConfigPaths(cwd);
	const requests: LockRequest[] = [
		{
			path: paths.globalConfigPath,
			type: "file",
		},
		{
			path: paths.agentConfigPath,
			type: "file",
		},
	];
	if (paths.projectConfigPath) {
		requests.push({
			path: paths.projectConfigPath,
			type: "file",
		});
	}
	return requests;
}

function toRuntimeConfigState({
	globalConfigPath,
	projectConfigPath,
	agentConfigPath,
	globalConfig,
	projectConfig,
	agentPreferencesRaw,
}: RuntimeConfigFiles): RuntimeConfigState {
	const globalWorktreesEnabled = parseWorktreeSettingValue(globalConfig?.worktreesEnabled);
	const projectWorktreesEnabled = parseWorktreeSettingValue(projectConfig?.worktreesEnabled);
	const agentPreferences = resolveAgentPreferences(agentPreferencesRaw, globalConfig?.selectedAgentId);
	return {
		globalConfigPath,
		projectConfigPath,
		agentConfigPath,
		agentPreferences,
		selectedAgentId: resolveDefaultAgentIdFromPreferences(agentPreferences, DEFAULT_AGENT_ID),
		selectedShortcutLabel: normalizeShortcutLabel(globalConfig?.selectedShortcutLabel),
		agentAutonomousModeEnabled: normalizeBoolean(
			globalConfig?.agentAutonomousModeEnabled,
			DEFAULT_AGENT_AUTONOMOUS_MODE_ENABLED,
		),
		readyForReviewNotificationsEnabled: normalizeBoolean(
			globalConfig?.readyForReviewNotificationsEnabled,
			DEFAULT_READY_FOR_REVIEW_NOTIFICATIONS_ENABLED,
		),
		shortcuts: normalizeShortcuts(projectConfig?.shortcuts),
		commitPromptTemplate: normalizePromptTemplate(globalConfig?.commitPromptTemplate, DEFAULT_COMMIT_PROMPT_TEMPLATE),
		openPrPromptTemplate: normalizePromptTemplate(
			globalConfig?.openPrPromptTemplate,
			DEFAULT_OPEN_PR_PROMPT_TEMPLATE,
		),
		commitPromptTemplateDefault: DEFAULT_COMMIT_PROMPT_TEMPLATE,
		openPrPromptTemplateDefault: DEFAULT_OPEN_PR_PROMPT_TEMPLATE,
		globalWorktreesEnabled,
		projectWorktreesEnabled,
		worktreesEnabled: resolveEffectiveWorktreesEnabled({ globalWorktreesEnabled, projectWorktreesEnabled }),
	};
}

async function readRuntimeConfigFile<T>(configPath: string): Promise<T | null> {
	try {
		const raw = await readFile(configPath, "utf8");
		return JSON.parse(raw) as T;
	} catch {
		return null;
	}
}

async function writeRuntimeGlobalConfigFile(
	configPath: string,
	config: {
		selectedAgentId?: RuntimeAgentId;
		selectedShortcutLabel?: string | null;
		agentAutonomousModeEnabled?: boolean;
		readyForReviewNotificationsEnabled?: boolean;
		commitPromptTemplate?: string;
		openPrPromptTemplate?: string;
		worktreesEnabled?: boolean;
	},
): Promise<void> {
	const existing = await readRuntimeConfigFile<RuntimeGlobalConfigFileShape>(configPath);
	const selectedAgentId = config.selectedAgentId === undefined ? undefined : normalizeAgentId(config.selectedAgentId);
	const existingSelectedAgentId = hasOwnKey(existing, "selectedAgentId")
		? normalizeAgentId(existing?.selectedAgentId)
		: undefined;
	const selectedShortcutLabel =
		config.selectedShortcutLabel === undefined ? undefined : normalizeShortcutLabel(config.selectedShortcutLabel);
	const existingSelectedShortcutLabel = hasOwnKey(existing, "selectedShortcutLabel")
		? normalizeShortcutLabel(existing?.selectedShortcutLabel)
		: undefined;
	const agentAutonomousModeEnabled =
		config.agentAutonomousModeEnabled === undefined
			? DEFAULT_AGENT_AUTONOMOUS_MODE_ENABLED
			: normalizeBoolean(config.agentAutonomousModeEnabled, DEFAULT_AGENT_AUTONOMOUS_MODE_ENABLED);
	const readyForReviewNotificationsEnabled =
		config.readyForReviewNotificationsEnabled === undefined
			? DEFAULT_READY_FOR_REVIEW_NOTIFICATIONS_ENABLED
			: normalizeBoolean(config.readyForReviewNotificationsEnabled, DEFAULT_READY_FOR_REVIEW_NOTIFICATIONS_ENABLED);
	const commitPromptTemplate =
		config.commitPromptTemplate === undefined
			? DEFAULT_COMMIT_PROMPT_TEMPLATE
			: normalizePromptTemplate(config.commitPromptTemplate, DEFAULT_COMMIT_PROMPT_TEMPLATE);
	const openPrPromptTemplate =
		config.openPrPromptTemplate === undefined
			? DEFAULT_OPEN_PR_PROMPT_TEMPLATE
			: normalizePromptTemplate(config.openPrPromptTemplate, DEFAULT_OPEN_PR_PROMPT_TEMPLATE);

	const payload: RuntimeGlobalConfigFileShape = {};
	if (selectedAgentId !== undefined) {
		if (hasOwnKey(existing, "selectedAgentId") || selectedAgentId !== DEFAULT_AGENT_ID) {
			payload.selectedAgentId = selectedAgentId;
		}
	} else if (existingSelectedAgentId !== undefined) {
		payload.selectedAgentId = existingSelectedAgentId;
	}
	if (selectedShortcutLabel !== undefined) {
		if (selectedShortcutLabel) {
			payload.selectedShortcutLabel = selectedShortcutLabel;
		}
	} else if (existingSelectedShortcutLabel) {
		payload.selectedShortcutLabel = existingSelectedShortcutLabel;
	}
	if (
		hasOwnKey(existing, "agentAutonomousModeEnabled") ||
		agentAutonomousModeEnabled !== DEFAULT_AGENT_AUTONOMOUS_MODE_ENABLED
	) {
		payload.agentAutonomousModeEnabled = agentAutonomousModeEnabled;
	}
	if (
		hasOwnKey(existing, "readyForReviewNotificationsEnabled") ||
		readyForReviewNotificationsEnabled !== DEFAULT_READY_FOR_REVIEW_NOTIFICATIONS_ENABLED
	) {
		payload.readyForReviewNotificationsEnabled = readyForReviewNotificationsEnabled;
	}
	if (hasOwnKey(existing, "commitPromptTemplate") || commitPromptTemplate !== DEFAULT_COMMIT_PROMPT_TEMPLATE) {
		payload.commitPromptTemplate = commitPromptTemplate;
	}
	if (hasOwnKey(existing, "openPrPromptTemplate") || openPrPromptTemplate !== DEFAULT_OPEN_PR_PROMPT_TEMPLATE) {
		payload.openPrPromptTemplate = openPrPromptTemplate;
	}
	const hadWorktreesEnabledKey = hasOwnKey(existing, "worktreesEnabled");
	if (config.worktreesEnabled !== undefined) {
		// Omit the key when writing `false` and it was absent from the file before (Req 1.9).
		if (config.worktreesEnabled !== false || hadWorktreesEnabledKey) {
			payload.worktreesEnabled = config.worktreesEnabled;
		}
	} else if (hadWorktreesEnabledKey) {
		// No update provided: preserve any existing raw value unchanged (valid or not) (Req 1.7).
		payload.worktreesEnabled = existing?.worktreesEnabled;
	}

	await lockedFileSystem.writeJsonFileAtomic(configPath, payload, {
		lock: null,
	});
}

// Sentinel used to distinguish "no worktree value in the payload" from an
// explicit value (including a preserved `undefined`/invalid raw value).
const WORKTREES_ENABLED_ABSENT = Symbol("worktreesEnabledAbsent");

async function writeRuntimeProjectConfigFile(
	configPath: string | null,
	config: {
		shortcuts: RuntimeProjectShortcut[];
		// Override to write: `boolean` sets it, `null` clears it, `undefined`
		// leaves the stored value untouched (see `existingWorktreesEnabled`).
		worktreesEnabled?: boolean | null;
		// Raw stored value to preserve verbatim when `worktreesEnabled` is
		// `undefined` (Req 1.7: leave invalid/untouched values unchanged).
		existingWorktreesEnabled?: unknown;
	},
): Promise<void> {
	const normalizedShortcuts = normalizeShortcuts(config.shortcuts);

	// Resolve the worktree value that should appear in the written payload.
	let worktreePayloadValue: unknown = WORKTREES_ENABLED_ABSENT;
	if (config.worktreesEnabled === undefined) {
		// Untouched: preserve any existing raw value (valid or not).
		if (config.existingWorktreesEnabled !== undefined) {
			worktreePayloadValue = config.existingWorktreesEnabled;
		}
	} else if (config.worktreesEnabled !== null) {
		// Explicit boolean override.
		worktreePayloadValue = config.worktreesEnabled;
	}
	// `config.worktreesEnabled === null` clears the override: leave absent.

	const hasWorktreeValue = worktreePayloadValue !== WORKTREES_ENABLED_ABSENT;
	const hasShortcuts = normalizedShortcuts.length > 0;

	if (!configPath) {
		if (hasShortcuts) {
			throw new Error("Cannot save project shortcuts without a selected project.");
		}
		return;
	}

	// Delete the project config file only when BOTH shortcuts and the worktree
	// override are absent (preserves today's cleanup for shortcut-only projects).
	if (!hasShortcuts && !hasWorktreeValue) {
		await rm(configPath, { force: true });
		try {
			await rm(dirname(configPath));
		} catch {
			// Ignore missing or non-empty project config directories.
		}
		return;
	}

	const payload: RuntimeProjectConfigFileShape = {};
	if (hasShortcuts) {
		payload.shortcuts = normalizedShortcuts;
	}
	if (hasWorktreeValue) {
		payload.worktreesEnabled = worktreePayloadValue;
	}

	// `writeJsonFileAtomic` creates `<project>/.kanban` (the payload's
	// parent directory) recursively, so no other folders are created.
	await lockedFileSystem.writeJsonFileAtomic(configPath, payload, {
		lock: null,
	});
}

interface RuntimeConfigFiles {
	globalConfigPath: string;
	projectConfigPath: string | null;
	agentConfigPath: string;
	globalConfig: RuntimeGlobalConfigFileShape | null;
	projectConfig: RuntimeProjectConfigFileShape | null;
	agentPreferencesRaw: unknown | null;
}

async function readRuntimeConfigFiles(cwd: string | null): Promise<RuntimeConfigFiles> {
	const { globalConfigPath, projectConfigPath, agentConfigPath } = resolveRuntimeConfigPaths(cwd);
	return {
		globalConfigPath,
		projectConfigPath,
		agentConfigPath,
		globalConfig: await readRuntimeConfigFile<RuntimeGlobalConfigFileShape>(globalConfigPath),
		projectConfig: projectConfigPath
			? await readRuntimeConfigFile<RuntimeProjectConfigFileShape>(projectConfigPath)
			: null,
		agentPreferencesRaw: await readAgentPreferencesFile(agentConfigPath),
	};
}

async function loadRuntimeConfigLocked(cwd: string | null): Promise<RuntimeConfigState> {
	const configFiles = await readRuntimeConfigFiles(cwd);
	// First-run auto-selection only applies when no agent list has been configured yet.
	if (configFiles.globalConfig === null && configFiles.agentPreferencesRaw === null) {
		const autoSelectedAgentId = pickBestInstalledAgentId();
		if (autoSelectedAgentId) {
			await writeRuntimeGlobalConfigFile(configFiles.globalConfigPath, {
				selectedAgentId: autoSelectedAgentId,
			});
			configFiles.globalConfig = {
				selectedAgentId: autoSelectedAgentId,
			};
		}
	}
	return toRuntimeConfigState(configFiles);
}

function createRuntimeConfigStateFromValues(input: {
	globalConfigPath: string;
	projectConfigPath: string | null;
	agentConfigPath: string;
	agentPreferences: RuntimeAgentPreference[];
	selectedShortcutLabel: string | null;
	agentAutonomousModeEnabled: boolean;
	readyForReviewNotificationsEnabled: boolean;
	shortcuts: RuntimeProjectShortcut[];
	commitPromptTemplate: string;
	openPrPromptTemplate: string;
	globalWorktreesEnabled: boolean | null;
	projectWorktreesEnabled: boolean | null;
}): RuntimeConfigState {
	const agentPreferences = normalizeAgentPreferences(input.agentPreferences);
	return {
		globalConfigPath: input.globalConfigPath,
		projectConfigPath: input.projectConfigPath,
		agentConfigPath: input.agentConfigPath,
		agentPreferences,
		selectedAgentId: resolveDefaultAgentIdFromPreferences(agentPreferences, DEFAULT_AGENT_ID),
		selectedShortcutLabel: normalizeShortcutLabel(input.selectedShortcutLabel),
		agentAutonomousModeEnabled: normalizeBoolean(
			input.agentAutonomousModeEnabled,
			DEFAULT_AGENT_AUTONOMOUS_MODE_ENABLED,
		),
		readyForReviewNotificationsEnabled: normalizeBoolean(
			input.readyForReviewNotificationsEnabled,
			DEFAULT_READY_FOR_REVIEW_NOTIFICATIONS_ENABLED,
		),
		shortcuts: normalizeShortcuts(input.shortcuts),
		commitPromptTemplate: normalizePromptTemplate(input.commitPromptTemplate, DEFAULT_COMMIT_PROMPT_TEMPLATE),
		openPrPromptTemplate: normalizePromptTemplate(input.openPrPromptTemplate, DEFAULT_OPEN_PR_PROMPT_TEMPLATE),
		commitPromptTemplateDefault: DEFAULT_COMMIT_PROMPT_TEMPLATE,
		openPrPromptTemplateDefault: DEFAULT_OPEN_PR_PROMPT_TEMPLATE,
		globalWorktreesEnabled: input.globalWorktreesEnabled,
		projectWorktreesEnabled: input.projectWorktreesEnabled,
		worktreesEnabled: resolveEffectiveWorktreesEnabled({
			globalWorktreesEnabled: input.globalWorktreesEnabled,
			projectWorktreesEnabled: input.projectWorktreesEnabled,
		}),
	};
}

export function toGlobalRuntimeConfigState(current: RuntimeConfigState): RuntimeConfigState {
	// The global state ignores any project override: `projectWorktreesEnabled`
	// is null, so the effective value resolves from the global source only.
	return createRuntimeConfigStateFromValues({
		globalConfigPath: current.globalConfigPath,
		projectConfigPath: null,
		agentConfigPath: current.agentConfigPath,
		agentPreferences: current.agentPreferences,
		selectedShortcutLabel: current.selectedShortcutLabel,
		agentAutonomousModeEnabled: current.agentAutonomousModeEnabled,
		readyForReviewNotificationsEnabled: current.readyForReviewNotificationsEnabled,
		shortcuts: [],
		commitPromptTemplate: current.commitPromptTemplate,
		openPrPromptTemplate: current.openPrPromptTemplate,
		globalWorktreesEnabled: current.globalWorktreesEnabled,
		projectWorktreesEnabled: null,
	});
}

export async function loadRuntimeConfig(cwd: string): Promise<RuntimeConfigState> {
	const configFiles = await readRuntimeConfigFiles(cwd);
	if (configFiles.globalConfig !== null) {
		return toRuntimeConfigState(configFiles);
	}
	return await lockedFileSystem.withLocks(
		getRuntimeConfigLockRequests(cwd),
		async () => await loadRuntimeConfigLocked(cwd),
	);
}

export async function loadGlobalRuntimeConfig(): Promise<RuntimeConfigState> {
	const configFiles = await readRuntimeConfigFiles(null);
	if (configFiles.globalConfig !== null) {
		return toRuntimeConfigState(configFiles);
	}
	return await lockedFileSystem.withLocks(
		getRuntimeConfigLockRequests(null),
		async () => await loadRuntimeConfigLocked(null),
	);
}

export async function saveRuntimeConfig(
	cwd: string,
	config: {
		selectedAgentId: RuntimeAgentId;
		selectedShortcutLabel: string | null;
		agentAutonomousModeEnabled: boolean;
		readyForReviewNotificationsEnabled: boolean;
		shortcuts: RuntimeProjectShortcut[];
		commitPromptTemplate: string;
		openPrPromptTemplate: string;
	},
): Promise<RuntimeConfigState> {
	const { globalConfigPath, projectConfigPath, agentConfigPath } = resolveRuntimeConfigPaths(cwd);
	return await lockedFileSystem.withLocks(getRuntimeConfigLockRequests(cwd), async () => {
		// This full-save path does not change worktree settings: read the stored
		// values so they are preserved on write and reflected in the result.
		const existingFiles = await readRuntimeConfigFiles(cwd);
		const globalWorktreesEnabled = parseWorktreeSettingValue(existingFiles.globalConfig?.worktreesEnabled);
		const projectWorktreesEnabled = parseWorktreeSettingValue(existingFiles.projectConfig?.worktreesEnabled);
		const existingState = toRuntimeConfigState(existingFiles);
		const agentPreferences =
			existingState.selectedAgentId === normalizeAgentId(config.selectedAgentId)
				? existingState.agentPreferences
				: promoteAgentToDefault(existingState.agentPreferences, normalizeAgentId(config.selectedAgentId));
		if (!areAgentPreferencesEqual(agentPreferences, existingState.agentPreferences)) {
			await writeAgentPreferencesFile(agentConfigPath, agentPreferences);
		}
		await writeRuntimeGlobalConfigFile(globalConfigPath, {
			selectedShortcutLabel: config.selectedShortcutLabel,
			agentAutonomousModeEnabled: config.agentAutonomousModeEnabled,
			readyForReviewNotificationsEnabled: config.readyForReviewNotificationsEnabled,
			commitPromptTemplate: config.commitPromptTemplate,
			openPrPromptTemplate: config.openPrPromptTemplate,
		});
		await writeRuntimeProjectConfigFile(projectConfigPath, {
			shortcuts: config.shortcuts,
			existingWorktreesEnabled: existingFiles.projectConfig?.worktreesEnabled,
		});
		return createRuntimeConfigStateFromValues({
			globalConfigPath,
			projectConfigPath,
			agentConfigPath,
			agentPreferences,
			selectedShortcutLabel: config.selectedShortcutLabel,
			agentAutonomousModeEnabled: config.agentAutonomousModeEnabled,
			readyForReviewNotificationsEnabled: config.readyForReviewNotificationsEnabled,
			shortcuts: config.shortcuts,
			commitPromptTemplate: config.commitPromptTemplate,
			openPrPromptTemplate: config.openPrPromptTemplate,
			globalWorktreesEnabled,
			projectWorktreesEnabled,
		});
	});
}

export async function updateRuntimeConfig(cwd: string, updates: RuntimeConfigUpdateInput): Promise<RuntimeConfigState> {
	const { globalConfigPath, projectConfigPath, agentConfigPath } = resolveRuntimeConfigPaths(cwd);
	// Reject a project override update when there is no project config path
	// (e.g. project path == home dir). Done before acquiring locks / writing.
	if (projectConfigPath === null && updates.projectWorktreesEnabled !== undefined) {
		throw new Error("Cannot save a project worktree override without a selected project.");
	}
	return await lockedFileSystem.withLocks(getRuntimeConfigLockRequests(cwd), async () => {
		// Keeps the missing-global auto-select side effect from the original flow.
		const current = await loadRuntimeConfigLocked(cwd);
		// Re-read the raw project value so invalid/untouched values are preserved.
		const existingProjectConfig = projectConfigPath
			? await readRuntimeConfigFile<RuntimeProjectConfigFileShape>(projectConfigPath)
			: null;
		if (projectConfigPath === null && normalizeShortcuts(updates.shortcuts).length > 0) {
			throw new Error("Cannot save project shortcuts without a selected project.");
		}

		// Layer the incoming worktree updates over the current stored sources.
		const nextGlobalWorktreesEnabled =
			updates.worktreesEnabled === undefined ? current.globalWorktreesEnabled : updates.worktreesEnabled;
		const nextProjectWorktreesEnabled =
			updates.projectWorktreesEnabled === undefined
				? current.projectWorktreesEnabled
				: updates.projectWorktreesEnabled;
		const nextEffectiveWorktreesEnabled = resolveEffectiveWorktreesEnabled({
			globalWorktreesEnabled: nextGlobalWorktreesEnabled,
			projectWorktreesEnabled: nextProjectWorktreesEnabled,
		});

		// Reject enabling worktrees for a non-git project (Req 2.7). Only guard
		// when the effective value would actually become `true`.
		if (nextEffectiveWorktreesEnabled && detectGitRoot(resolve(cwd)) === null) {
			throw new Error(WORKTREES_REQUIRE_GIT_MESSAGE);
		}

		const nextConfig = {
			agentPreferences: resolveNextAgentPreferences(current, updates),
			selectedShortcutLabel:
				updates.selectedShortcutLabel === undefined ? current.selectedShortcutLabel : updates.selectedShortcutLabel,
			agentAutonomousModeEnabled: updates.agentAutonomousModeEnabled ?? current.agentAutonomousModeEnabled,
			readyForReviewNotificationsEnabled:
				updates.readyForReviewNotificationsEnabled ?? current.readyForReviewNotificationsEnabled,
			shortcuts: projectConfigPath ? (updates.shortcuts ?? current.shortcuts) : current.shortcuts,
			commitPromptTemplate: updates.commitPromptTemplate ?? current.commitPromptTemplate,
			openPrPromptTemplate: updates.openPrPromptTemplate ?? current.openPrPromptTemplate,
		};
		const agentPreferencesChanged = !areAgentPreferencesEqual(nextConfig.agentPreferences, current.agentPreferences);

		const hasChanges =
			agentPreferencesChanged ||
			nextConfig.selectedShortcutLabel !== current.selectedShortcutLabel ||
			nextConfig.agentAutonomousModeEnabled !== current.agentAutonomousModeEnabled ||
			nextConfig.readyForReviewNotificationsEnabled !== current.readyForReviewNotificationsEnabled ||
			nextConfig.commitPromptTemplate !== current.commitPromptTemplate ||
			nextConfig.openPrPromptTemplate !== current.openPrPromptTemplate ||
			nextGlobalWorktreesEnabled !== current.globalWorktreesEnabled ||
			nextProjectWorktreesEnabled !== current.projectWorktreesEnabled ||
			!areRuntimeProjectShortcutsEqual(nextConfig.shortcuts, current.shortcuts);

		if (!hasChanges) {
			return current;
		}

		if (agentPreferencesChanged) {
			await writeAgentPreferencesFile(agentConfigPath, nextConfig.agentPreferences);
		}
		await writeRuntimeGlobalConfigFile(globalConfigPath, {
			selectedShortcutLabel: nextConfig.selectedShortcutLabel,
			agentAutonomousModeEnabled: nextConfig.agentAutonomousModeEnabled,
			readyForReviewNotificationsEnabled: nextConfig.readyForReviewNotificationsEnabled,
			commitPromptTemplate: nextConfig.commitPromptTemplate,
			openPrPromptTemplate: nextConfig.openPrPromptTemplate,
			worktreesEnabled: updates.worktreesEnabled,
		});
		await writeRuntimeProjectConfigFile(projectConfigPath, {
			shortcuts: nextConfig.shortcuts,
			worktreesEnabled: updates.projectWorktreesEnabled,
			existingWorktreesEnabled: existingProjectConfig?.worktreesEnabled,
		});
		return createRuntimeConfigStateFromValues({
			globalConfigPath,
			projectConfigPath,
			agentConfigPath,
			agentPreferences: nextConfig.agentPreferences,
			selectedShortcutLabel: nextConfig.selectedShortcutLabel,
			agentAutonomousModeEnabled: nextConfig.agentAutonomousModeEnabled,
			readyForReviewNotificationsEnabled: nextConfig.readyForReviewNotificationsEnabled,
			shortcuts: nextConfig.shortcuts,
			commitPromptTemplate: nextConfig.commitPromptTemplate,
			openPrPromptTemplate: nextConfig.openPrPromptTemplate,
			globalWorktreesEnabled: nextGlobalWorktreesEnabled,
			projectWorktreesEnabled: nextProjectWorktreesEnabled,
		});
	});
}

export async function updateGlobalRuntimeConfig(
	current: RuntimeConfigState,
	updates: RuntimeConfigUpdateInput,
): Promise<RuntimeConfigState> {
	const globalConfigPath = getRuntimeGlobalConfigPath();
	const agentConfigPath = getRuntimeAgentConfigPath();
	return await lockedFileSystem.withLocks(
		[
			{
				path: globalConfigPath,
				type: "file",
			},
			{
				path: agentConfigPath,
				type: "file",
			},
		],
		async () => {
			// Global updates accept the global worktree setting only, never a
			// project override.
			const nextGlobalWorktreesEnabled =
				updates.worktreesEnabled === undefined ? current.globalWorktreesEnabled : updates.worktreesEnabled;
			const nextConfig = {
				agentPreferences: resolveNextAgentPreferences(current, updates),
				selectedShortcutLabel:
					updates.selectedShortcutLabel === undefined
						? current.selectedShortcutLabel
						: updates.selectedShortcutLabel,
				agentAutonomousModeEnabled: updates.agentAutonomousModeEnabled ?? current.agentAutonomousModeEnabled,
				readyForReviewNotificationsEnabled:
					updates.readyForReviewNotificationsEnabled ?? current.readyForReviewNotificationsEnabled,
				shortcuts: current.shortcuts,
				commitPromptTemplate: updates.commitPromptTemplate ?? current.commitPromptTemplate,
				openPrPromptTemplate: updates.openPrPromptTemplate ?? current.openPrPromptTemplate,
			};

			const agentPreferencesChanged = !areAgentPreferencesEqual(
				nextConfig.agentPreferences,
				current.agentPreferences,
			);
			const hasChanges =
				agentPreferencesChanged ||
				nextConfig.selectedShortcutLabel !== current.selectedShortcutLabel ||
				nextConfig.agentAutonomousModeEnabled !== current.agentAutonomousModeEnabled ||
				nextConfig.readyForReviewNotificationsEnabled !== current.readyForReviewNotificationsEnabled ||
				nextConfig.commitPromptTemplate !== current.commitPromptTemplate ||
				nextConfig.openPrPromptTemplate !== current.openPrPromptTemplate ||
				nextGlobalWorktreesEnabled !== current.globalWorktreesEnabled;

			if (!hasChanges) {
				return current;
			}

			if (agentPreferencesChanged) {
				await writeAgentPreferencesFile(agentConfigPath, nextConfig.agentPreferences);
			}
			await writeRuntimeGlobalConfigFile(globalConfigPath, {
				selectedShortcutLabel: nextConfig.selectedShortcutLabel,
				agentAutonomousModeEnabled: nextConfig.agentAutonomousModeEnabled,
				readyForReviewNotificationsEnabled: nextConfig.readyForReviewNotificationsEnabled,
				commitPromptTemplate: nextConfig.commitPromptTemplate,
				openPrPromptTemplate: nextConfig.openPrPromptTemplate,
				worktreesEnabled: updates.worktreesEnabled,
			});

			return createRuntimeConfigStateFromValues({
				globalConfigPath,
				projectConfigPath: current.projectConfigPath,
				agentConfigPath,
				agentPreferences: nextConfig.agentPreferences,
				selectedShortcutLabel: nextConfig.selectedShortcutLabel,
				agentAutonomousModeEnabled: nextConfig.agentAutonomousModeEnabled,
				readyForReviewNotificationsEnabled: nextConfig.readyForReviewNotificationsEnabled,
				shortcuts: nextConfig.shortcuts,
				commitPromptTemplate: nextConfig.commitPromptTemplate,
				openPrPromptTemplate: nextConfig.openPrPromptTemplate,
				globalWorktreesEnabled: nextGlobalWorktreesEnabled,
				projectWorktreesEnabled: current.projectWorktreesEnabled,
			});
		},
	);
}
