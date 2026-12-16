import type { ComponentProps } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TaskCreateDialog } from "@/components/task-create-dialog";
import { WorktreeModeProvider } from "@/runtime/worktree-mode";

// Stub heavy children so the tests focus on the title input behaviour.
vi.mock("@/components/task-prompt-composer", () => ({
	TaskPromptComposer: ({ value }: { value: string }) => (
		<textarea data-testid="prompt-composer" defaultValue={value} />
	),
}));

vi.mock("@/components/branch-select-dropdown", () => ({
	BranchSelectDropdown: () => <div data-testid="branch-select-dropdown" />,
}));

vi.mock("@/components/task-agent-model-picker", () => ({
	useTaskAgentModelPicker: () => ({
		agentOptions: [],
		clineProviderOptions: [],
		clineModelOptions: [],
		effectiveDefaultModelId: null,
		providerModels: [],
		isLoadingProviders: false,
		isLoadingModels: false,
		providerDefaultModels: {},
	}),
	TaskAgentModelPicker: () => <div data-testid="agent-model-picker" />,
}));

vi.mock("react-hotkeys-hook", () => ({
	useHotkeys: () => {},
}));

const TITLE_PLACEHOLDER = "Title (optional, defaults to first line of description)";

type DialogProps = ComponentProps<typeof TaskCreateDialog>;

function findTitleInput(): HTMLInputElement | null {
	return document.body.querySelector<HTMLInputElement>(`input[placeholder="${TITLE_PLACEHOLDER}"]`);
}

function findButtonByText(text: string): HTMLButtonElement {
	const button = Array.from(document.body.querySelectorAll("button")).find((candidate) =>
		candidate.textContent?.includes(text),
	);
	if (!button) {
		throw new Error(`Expected a button containing "${text}".`);
	}
	return button;
}

function setInputValue(input: HTMLInputElement, value: string): void {
	const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
	valueSetter?.call(input, value);
	input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("TaskCreateDialog title input", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		localStorage.clear();
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		document.body.innerHTML = "";
		localStorage.clear();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	async function renderDialog(overrides: Partial<DialogProps> = {}): Promise<void> {
		const props: DialogProps = {
			open: true,
			onOpenChange: () => {},
			title: "",
			onTitleChange: () => {},
			prompt: "Do the thing",
			onPromptChange: () => {},
			images: [],
			onImagesChange: () => {},
			onCreate: () => "task-1",
			onCreateMultiple: () => ["task-1"],
			startInPlanMode: false,
			onStartInPlanModeChange: () => {},
			autoReviewEnabled: false,
			onAutoReviewEnabledChange: () => {},
			autoReviewMode: "commit",
			onAutoReviewModeChange: () => {},
			workspaceId: "workspace-1",
			branchRef: "main",
			branchOptions: [{ value: "main", label: "main" }],
			onBranchRefChange: () => {},
			...overrides,
		};
		await act(async () => {
			root.render(
				<WorktreeModeProvider value={false}>
					<TaskCreateDialog {...props} />
				</WorktreeModeProvider>,
			);
		});
	}

	it("renders a labelled, optional title input in single mode", async () => {
		await renderDialog({ title: "Existing title" });

		const input = findTitleInput();
		expect(input).toBeInstanceOf(HTMLInputElement);
		expect(input?.value).toBe("Existing title");
		expect(input?.maxLength).toBe(80);
		const label = input?.id ? document.body.querySelector(`label[for="${input.id}"]`) : null;
		expect(label?.textContent).toBe("Title");
	});

	it("reports typed values through onTitleChange", async () => {
		const onTitleChange = vi.fn();
		await renderDialog({ onTitleChange });

		const input = findTitleInput();
		if (!input) {
			throw new Error("Expected the title input.");
		}
		await act(async () => {
			setInputValue(input, "Auth cleanup");
		});

		expect(onTitleChange).toHaveBeenCalledWith("Auth cleanup");
	});

	it("hides the title input after splitting into multiple tasks", async () => {
		await renderDialog({ prompt: "1. First task\n2. Second task" });
		expect(findTitleInput()).not.toBeNull();

		await act(async () => {
			findButtonByText("Split into 2 tasks").click();
		});

		expect(findTitleInput()).toBeNull();
	});

	it("clears the title after creating when Create more is enabled", async () => {
		const onTitleChange = vi.fn();
		await renderDialog({ title: "Keep?", onTitleChange });

		const createMoreSwitch = document.body.querySelector<HTMLButtonElement>('button[role="switch"]');
		if (!createMoreSwitch) {
			throw new Error("Expected the Create more switch.");
		}
		await act(async () => {
			createMoreSwitch.click();
		});
		await act(async () => {
			findButtonByText("Create").click();
		});

		expect(onTitleChange).toHaveBeenCalledWith("");
	});
});
