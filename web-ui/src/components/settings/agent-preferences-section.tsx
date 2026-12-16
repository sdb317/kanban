// Ordered agent list for the settings dialog: each agent has a drag handle to
// change its position and a switch to enable/disable it. The top-most enabled
// agent is the default for new tasks. Draft state is owned by the dialog.
import { DragDropContext, Draggable, Droppable, type DropResult } from "@hello-pangea/dnd";
import * as RadixSwitch from "@radix-ui/react-switch";
import { getRuntimeAgentCatalogEntry } from "@runtime-agent-catalog";
import { GripVertical } from "lucide-react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import type { RuntimeAgentId } from "@/runtime/types";

export interface AgentPreferenceRowModel {
	id: RuntimeAgentId;
	label: string;
	command: string;
	/** `null` while install detection is still pending. */
	installed: boolean | null;
	enabled: boolean;
}

const AGENT_PREFERENCES_DROPPABLE_ID = "settings-agent-preferences";

function AgentStatusBadges({
	agent,
	isDefault,
}: {
	agent: AgentPreferenceRowModel;
	isDefault: boolean;
}): React.ReactElement {
	const isNativeCline = agent.id === "cline";
	return (
		<>
			{isDefault ? (
				<span className="inline-flex items-center rounded px-1.5 py-0.5 text-xs font-medium bg-accent/15 text-accent">
					Default
				</span>
			) : null}
			{!isNativeCline && agent.installed === true ? (
				<span className="inline-flex items-center rounded px-1.5 py-0.5 text-xs font-medium bg-status-green/10 text-status-green">
					Installed
				</span>
			) : !isNativeCline && agent.installed === null ? (
				<span className="inline-flex items-center rounded px-1.5 py-0.5 text-xs font-medium bg-surface-3 text-text-secondary">
					Checking...
				</span>
			) : null}
		</>
	);
}

function AgentInstallAction({ agent }: { agent: AgentPreferenceRowModel }): React.ReactElement | null {
	if (agent.id === "cline" || agent.installed !== false) {
		return null;
	}
	const installUrl = getRuntimeAgentCatalogEntry(agent.id)?.installUrl;
	if (!installUrl) {
		return (
			<Button size="sm" disabled>
				Install
			</Button>
		);
	}
	return (
		<a
			href={installUrl}
			target="_blank"
			rel="noreferrer"
			className="inline-flex items-center justify-center rounded-md font-medium duration-150 cursor-default select-none h-7 px-2 text-xs bg-surface-2 border border-border text-text-primary hover:bg-surface-3 hover:border-border-bright"
		>
			Install
		</a>
	);
}

export function AgentPreferencesSection({
	agents,
	defaultAgentId,
	onReorder,
	onEnabledChange,
	disabled = false,
}: {
	/** Agents in their configured order. */
	agents: AgentPreferenceRowModel[];
	defaultAgentId: RuntimeAgentId | null;
	onReorder: (fromIndex: number, toIndex: number) => void;
	onEnabledChange: (agentId: RuntimeAgentId, enabled: boolean) => void;
	disabled?: boolean;
}): React.ReactElement {
	const enabledCount = agents.filter((agent) => agent.enabled).length;

	const handleDragEnd = (result: DropResult) => {
		const destination = result.destination;
		if (!destination || destination.index === result.source.index) {
			return;
		}
		onReorder(result.source.index, destination.index);
	};

	return (
		<DragDropContext onDragEnd={handleDragEnd}>
			<Droppable droppableId={AGENT_PREFERENCES_DROPPABLE_ID}>
				{(droppableProvided) => (
					<ul
						ref={droppableProvided.innerRef}
						{...droppableProvided.droppableProps}
						aria-label="Agents"
						className="list-none m-0 p-0"
					>
						{agents.map((agent, index) => {
							// Never allow disabling the last enabled agent: one must remain as the default.
							const isLastEnabled = agent.enabled && enabledCount === 1;
							const switchId = `settings-agent-enabled-${agent.id}`;
							return (
								<Draggable key={agent.id} draggableId={agent.id} index={index} isDragDisabled={disabled}>
									{(draggableProvided, snapshot) => {
										const row = (
											<li
												ref={draggableProvided.innerRef}
												{...draggableProvided.draggableProps}
												style={draggableProvided.draggableProps.style}
												className={cn(
													"flex items-center justify-between gap-3 py-1.5 rounded-md",
													snapshot.isDragging && "bg-surface-2 border border-border-bright shadow-lg px-2",
												)}
											>
												<div className="flex items-start gap-2 min-w-0">
													<span
														{...draggableProvided.dragHandleProps}
														role="button"
														aria-label={`Reorder ${agent.label}`}
														className={cn(
															"mt-0.5 shrink-0 rounded-sm text-text-tertiary focus-visible:outline focus-visible:outline-2 focus-visible:outline-border-focus",
															disabled
																? "cursor-default opacity-40"
																: "cursor-grab hover:text-text-secondary",
														)}
													>
														<GripVertical size={16} />
													</span>
													<div className="min-w-0">
														<div className="flex items-center gap-2">
															<label
																htmlFor={switchId}
																className={cn(
																	"text-[13px]",
																	agent.enabled ? "text-text-primary" : "text-text-tertiary",
																)}
															>
																{agent.label}
															</label>
															<AgentStatusBadges agent={agent} isDefault={agent.id === defaultAgentId} />
														</div>
														{agent.command ? (
															<p className="text-text-secondary font-mono text-xs mt-0.5 m-0">
																{agent.command}
															</p>
														) : null}
													</div>
												</div>
												<div className="flex items-center gap-2 shrink-0">
													<AgentInstallAction agent={agent} />
													<RadixSwitch.Root
														id={switchId}
														checked={agent.enabled}
														disabled={disabled || isLastEnabled}
														title={isLastEnabled ? "At least one agent must stay enabled" : undefined}
														onCheckedChange={(checked) => onEnabledChange(agent.id, checked)}
														className="relative h-5 w-9 rounded-full bg-surface-4 data-[state=checked]:bg-accent cursor-pointer disabled:cursor-default disabled:opacity-40"
													>
														<RadixSwitch.Thumb className="block h-4 w-4 rounded-full bg-white shadow-sm transition-transform translate-x-0.5 data-[state=checked]:translate-x-[18px]" />
													</RadixSwitch.Root>
												</div>
											</li>
										);
										// The dialog is CSS-transformed, which offsets fixed-position drag
										// previews; render the dragged row in a body portal instead.
										if (snapshot.isDragging && typeof document !== "undefined") {
											return createPortal(row, document.body);
										}
										return row;
									}}
								</Draggable>
							);
						})}
						{droppableProvided.placeholder}
					</ul>
				)}
			</Droppable>
		</DragDropContext>
	);
}
