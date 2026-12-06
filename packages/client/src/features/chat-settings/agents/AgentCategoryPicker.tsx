// The agent library by category: each category's active agents with their per-chat settings, then the ones to add.
// Conversation uses it to offer the trackers, which run there too in this fork.
// ponytail: a copy of the category block inside RoleplayAgentsSection, which upstream's regressions pin in that file
// by reading its source. Merge the two if upstream moves that block out.
import { useTranslation as useUiTranslation } from "react-i18next";
import type { Chat } from "@marinara-engine/shared";
import { Activity, Feather, Plus, Puzzle, Sparkles, Trash2 } from "lucide-react";
import { AgentCategorySection } from "../../../components/chat/AgentSettingsControls";
import type { AgentSettingsRenderers } from "./agent-settings-renderers";
import { getAgentSettingsMenuId, type ChatAgents, type UseChatAgentsOptions } from "./use-chat-agents";

interface AgentCategoryPickerProps extends Pick<UseChatAgentsOptions, "activeAgentIds" | "availableAgents"> {
  agents: ChatAgents;
  renderers: AgentSettingsRenderers;
  chat: Chat;
  categories: ReadonlyArray<"writer" | "tracker" | "misc">;
}

export function AgentCategoryPicker({
  agents,
  renderers,
  chat,
  activeAgentIds,
  availableAgents,
  categories,
}: AgentCategoryPickerProps) {
  const { t: localizeUi } = useUiTranslation();
  const {
    agentLoadCost,
    chatSettingsPackageByAgentId,
    getRoleplayAgentSettingsOrder,
    openAgentAddModal,
    pendingAgentMenuTargetId,
    standaloneRoleplayAgentIds,
    toggleAgent,
    worldMapsSettingsDescription,
  } = agents;
  const { renderAgentPromptTemplateSelect, renderAgentLorebookAttachment, renderDownloadedAgentChatSettings } =
    renderers;
  return (
    <>
      {(
        [
          {
            key: "writer",
            label: "Writer Agents",
            icon: <Feather size="0.75rem" />,
            description:
              "Improve prose quality, maintain continuity, and shape the narrative direction of your roleplay.",
          },
          {
            key: "tracker",
            label: "Tracker Agents",
            icon: <Activity size="0.75rem" />,
            description:
              "Automatically track world state, character stats, quests, expressions, and other data that changes over time.",
          },
          {
            key: "misc",
            label: "Misc Agents",
            icon: <Puzzle size="0.75rem" />,
            description:
              "Specialized utilities — image generation, combat systems, music, summaries, and other extras.",
          },
        ] as const
      )
        .filter((cat) => categories.includes(cat.key))
        .map((cat) => {
          const catAgents = availableAgents.filter((a) => a.category === cat.key);
          const activeInCat = catAgents
            .filter((agent) => activeAgentIds.includes(agent.id) && !standaloneRoleplayAgentIds.has(agent.id))
            .sort((a, b) => getRoleplayAgentSettingsOrder(a.id) - getRoleplayAgentSettingsOrder(b.id));
          const inactiveInCat = catAgents.filter((a) => !activeAgentIds.includes(a.id));
          if (catAgents.length === 0) return null;
          return (
            <AgentCategorySection
              key={cat.key}
              label={cat.label}
              icon={cat.icon}
              description={cat.description}
              count={activeInCat.length}
              openRequest={catAgents.some(
                (agent) =>
                  !standaloneRoleplayAgentIds.has(agent.id) &&
                  getAgentSettingsMenuId(chat.id, agent.id) === pendingAgentMenuTargetId,
              )}
            >
              {/* Active agents in this category */}
              {activeInCat.length > 0 && (
                <div className="flex flex-col gap-1 mb-1.5">
                  {activeInCat.map((agent) => {
                    const tokenEst = agentLoadCost.tokensByType.get(agent.id);
                    const hasSettingsTarget = chatSettingsPackageByAgentId.has(agent.id);
                    return (
                      <div
                        key={agent.id}
                        id={hasSettingsTarget ? getAgentSettingsMenuId(chat.id, agent.id) : undefined}
                        tabIndex={hasSettingsTarget ? -1 : undefined}
                        data-chat-agent-entry={agent.id}
                        // The lorebook switch sits under the description with the prompt select's gap.
                        className="scroll-mt-3 rounded-lg bg-[var(--primary)]/10 px-3 py-2 ring-1 ring-[var(--primary)]/30 focus:outline-none focus:ring-1 focus:ring-[var(--primary)]/60 [&>[data-agent-lorebook-attachment]]:mt-2 [&>[data-agent-lorebook-package-update]]:mt-2"
                      >
                        <div className="flex items-start gap-2.5">
                          <Sparkles size="0.875rem" className="mt-0.5 shrink-0 text-[var(--primary)]" />
                          <div className="min-w-0 flex-1">
                            <div className="flex min-w-0 items-center gap-1.5">
                              <span className="block min-w-0 truncate text-xs">{agent.name}</span>
                              {tokenEst != null ? (
                                <span
                                  className="shrink-0 tabular-nums text-[0.625rem] text-[var(--muted-foreground)]"
                                  title={localizeUi(
                                    "ui.chat.chatsettingsdrawer.value1TokensOfAgentInstructionsEstimated",
                                    { value1: tokenEst.toLocaleString() },
                                  )}
                                >
                                  ~{tokenEst.toLocaleString()}
                                </span>
                              ) : null}
                            </div>
                            <span className="mt-0.5 block text-[0.625rem] leading-tight text-[var(--muted-foreground)] line-clamp-2">
                              {agent.id === "hierarchical-maps" ? worldMapsSettingsDescription : agent.description}
                            </span>
                          </div>
                          <button
                            onClick={() => {
                              void toggleAgent(agent.id);
                            }}
                            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--muted-foreground)] transition-colors hover:bg-[var(--destructive)]/15 hover:text-[var(--destructive)]"
                            title={localizeUi("ui.chat.chatsettingsdrawer.removeFromChat")}
                          >
                            <Trash2 size="0.6875rem" />
                          </button>
                        </div>
                        {cat.key === "tracker" && renderAgentPromptTemplateSelect(agent.id)}
                        {renderAgentLorebookAttachment(agent.id)}
                        {renderDownloadedAgentChatSettings(agent)}
                      </div>
                    );
                  })}
                </div>
              )}
              {/* Available agents to add */}
              {inactiveInCat.length > 0 ? (
                <div className="flex flex-col gap-1">
                  {inactiveInCat.map((agent) => (
                    <button
                      key={agent.id}
                      onClick={() => openAgentAddModal(agent)}
                      className="flex items-center gap-2.5 rounded-lg px-3 py-2 text-left transition-all hover:bg-[var(--accent)] bg-[var(--secondary)]"
                    >
                      <Plus size="0.75rem" className="shrink-0 text-[var(--muted-foreground)]" />
                      <div className="flex-1 min-w-0">
                        <span className="block truncate text-xs">{agent.name}</span>
                        <span className="mt-0.5 block text-[0.625rem] leading-tight text-[var(--muted-foreground)] line-clamp-2">
                          {agent.description}
                        </span>
                      </div>
                    </button>
                  ))}
                </div>
              ) : (
                <p className="text-[0.625rem] text-[var(--muted-foreground)] px-1">
                  {localizeUi("ui.chat.chatsettingsdrawer.allAgentsInThisCategoryAreActive")}
                </p>
              )}
            </AgentCategorySection>
          );
        })}
    </>
  );
}
