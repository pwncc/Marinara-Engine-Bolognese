import { useEffect, useState } from "react";
import { FlaskConical, FolderOpen, MessageCircleQuestion, NotebookPen, Users } from "lucide-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation as useUiTranslation } from "react-i18next";
import { toast } from "sonner";
import {
  DEFAULT_REAGENT_IMAGE_LIMITS,
  REAGENT_IMAGE_LIMIT_MAX,
  REAGENT_MEMORY_FILE,
  REAGENT_SIMULATION_FILE,
  normalizeReagentImageLimits,
  supportsNativeToolCalls,
  type ReagentImageLimits,
  type ReagentQuestionRecord,
  type ReagentSettings,
  type ReagentShellPolicy,
  type ReagentToolFamily,
} from "@marinara-engine/shared";
import { SettingsSwitch } from "../../../components/panels/settings/SettingControls";
import { Modal } from "../../../components/ui/Modal";
import { api } from "../../../lib/api-client";
import { useReagentWorkspace, useUpdateReagentFile } from "../../../hooks/use-reagent";
import { ChatSettingsSection } from "../ChatSettingsSection";
import { ChasterPanel } from "./ChasterPanel";

const FAMILIES: Array<{ id: ReagentToolFamily; labelKey: string; descriptionKey: string }> = [
  { id: "files", labelKey: "ui.chat.reagent.family.files", descriptionKey: "ui.chat.reagent.family.filesDescription" },
  {
    id: "memory",
    labelKey: "ui.chat.reagent.family.memory",
    descriptionKey: "ui.chat.reagent.family.memoryDescription",
  },
  {
    id: "recall",
    labelKey: "ui.chat.reagent.family.recall",
    descriptionKey: "ui.chat.reagent.family.recallDescription",
  },
  {
    id: "status",
    labelKey: "ui.chat.reagent.family.status",
    descriptionKey: "ui.chat.reagent.family.statusDescription",
  },
  {
    id: "roster",
    labelKey: "ui.chat.reagent.family.roster",
    descriptionKey: "ui.chat.reagent.family.rosterDescription",
  },
  {
    id: "notes",
    labelKey: "ui.chat.reagent.family.notes",
    descriptionKey: "ui.chat.reagent.family.notesDescription",
  },
  {
    id: "simulation",
    labelKey: "ui.chat.reagent.family.simulation",
    descriptionKey: "ui.chat.reagent.family.simulationDescription",
  },
  { id: "minds", labelKey: "ui.chat.reagent.family.minds", descriptionKey: "ui.chat.reagent.family.mindsDescription" },
  {
    id: "affect",
    labelKey: "ui.chat.reagent.family.affect",
    descriptionKey: "ui.chat.reagent.family.affectDescription",
  },
  {
    id: "speech",
    labelKey: "ui.chat.reagent.family.speech",
    descriptionKey: "ui.chat.reagent.family.speechDescription",
  },
  {
    id: "ambient",
    labelKey: "ui.chat.reagent.family.ambient",
    descriptionKey: "ui.chat.reagent.family.ambientDescription",
  },
  {
    id: "variety",
    labelKey: "ui.chat.reagent.family.variety",
    descriptionKey: "ui.chat.reagent.family.varietyDescription",
  },
  { id: "ask", labelKey: "ui.chat.reagent.family.ask", descriptionKey: "ui.chat.reagent.family.askDescription" },
  {
    id: "lorebook",
    labelKey: "ui.chat.reagent.family.lorebook",
    descriptionKey: "ui.chat.reagent.family.lorebookDescription",
  },
  {
    id: "noodle",
    labelKey: "ui.chat.reagent.family.noodle",
    descriptionKey: "ui.chat.reagent.family.noodleDescription",
  },
  {
    id: "chaster",
    labelKey: "ui.chat.reagent.family.chaster",
    descriptionKey: "ui.chat.reagent.family.chasterDescription",
  },
  { id: "web", labelKey: "ui.chat.reagent.family.web", descriptionKey: "ui.chat.reagent.family.webDescription" },
  {
    id: "images",
    labelKey: "ui.chat.reagent.family.images",
    descriptionKey: "ui.chat.reagent.family.imagesDescription",
  },
  { id: "shell", labelKey: "ui.chat.reagent.family.shell", descriptionKey: "ui.chat.reagent.family.shellDescription" },
];

const SHELL_POLICIES: ReagentShellPolicy[] = ["allowlist", "ask", "bypass"];

const INPUT_CLASS =
  "w-full rounded-lg border border-[var(--border)] bg-[var(--background)] px-2.5 py-2 text-xs text-[var(--foreground)] outline-none transition-colors focus:border-[var(--primary)]/50";
const TEXTAREA_CLASS =
  "min-h-[4rem] w-full resize-y rounded-lg border border-[var(--border)] bg-[var(--secondary)] p-2.5 font-mono text-[0.6875rem] text-[var(--foreground)] outline-none transition-colors focus:border-[var(--primary)]/50 placeholder:text-[var(--muted-foreground)]/40";
const BUTTON_CLASS =
  "mari-chrome-control mari-chrome-control--small inline-flex items-center gap-1.5 px-3 text-[0.6875rem]";

interface ReagentSectionProps {
  chatId: string;
  settings: ReagentSettings;
  /** Questions the character asked in this chat, with the answers. */
  questions?: ReagentQuestionRecord[];
  provider?: string;
  onChange: (next: ReagentSettings) => void;
}

function linesToList(value: string) {
  return value
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

/** How many pictures one reply may draw and send. Saved on the server for every chat. */
function ImageLimitsPanel() {
  const { t } = useUiTranslation();
  const qc = useQueryClient();
  const key = ["reagent", "image-limits"] as const;
  const limits = useQuery({ queryKey: key, queryFn: () => api.get<ReagentImageLimits>("/reagent/image-limits") });
  const save = useMutation({
    mutationFn: (next: ReagentImageLimits) => api.put<ReagentImageLimits>("/reagent/image-limits", next),
    onSuccess: (saved) => qc.setQueryData(key, saved),
    onError: (error) => toast.error(error instanceof Error ? error.message : String(error)),
  });
  const current = limits.data ?? DEFAULT_REAGENT_IMAGE_LIMITS;
  const field = (name: keyof ReagentImageLimits, labelKey: string) => (
    <label className="block flex-1 space-y-1">
      <span className="text-[0.625rem] text-[var(--muted-foreground)]">{t(labelKey)}</span>
      <input
        key={`${name}-${current[name]}`}
        type="number"
        inputMode="numeric"
        min={1}
        max={REAGENT_IMAGE_LIMIT_MAX}
        defaultValue={current[name]}
        disabled={!limits.data}
        onBlur={(event) => {
          const next = normalizeReagentImageLimits({ ...current, [name]: event.target.value });
          if (next[name] !== current[name]) save.mutate(next);
          else event.target.value = String(current[name]);
        }}
        className={INPUT_CLASS}
      />
    </label>
  );
  return (
    <div className="space-y-1.5 rounded-lg bg-[var(--background)]/45 p-2 ring-1 ring-[var(--border)]">
      <div className="flex gap-2">
        {field("sent", "ui.chat.reagent.imageLimits.sent")}
        {field("drafts", "ui.chat.reagent.imageLimits.drafts")}
      </div>
      <p className="text-[0.625rem] text-[var(--muted-foreground)]">{t("ui.chat.reagent.imageLimits.hint")}</p>
    </div>
  );
}

export function ReagentSection({ chatId, settings, questions, provider, onChange }: ReagentSectionProps) {
  const { t: localizeUi } = useUiTranslation();
  const [editing, setEditing] = useState<EditableFile | null>(null);
  const [allowDraft, setAllowDraft] = useState(settings.shellAllow.join("\n"));
  const [denyDraft, setDenyDraft] = useState(settings.shellDeny.join("\n"));
  const [rootsDraft, setRootsDraft] = useState(settings.writableRoots.join("\n"));
  const workspace = useReagentWorkspace(chatId, settings.enabled);
  const nativeTools = provider ? supportsNativeToolCalls(provider) : true;

  // The settings object is rebuilt on every drawer render, so the drafts follow the saved text and
  // not the array: a re-render while typing must not put the saved value back.
  const savedAllow = settings.shellAllow.join("\n");
  const savedDeny = settings.shellDeny.join("\n");
  const savedRoots = settings.writableRoots.join("\n");
  useEffect(() => setAllowDraft(savedAllow), [savedAllow]);
  useEffect(() => setDenyDraft(savedDeny), [savedDeny]);
  useEffect(() => setRootsDraft(savedRoots), [savedRoots]);
  // A file opened before it has been read would be saved over with an empty or older copy.
  const filesReady = workspace.isSuccess && !workspace.isFetching;

  const patch = (next: Partial<ReagentSettings>) => onChange({ ...settings, ...next });
  const setFamily = (family: ReagentToolFamily, enabled: boolean) =>
    patch({ tools: { ...settings.tools, [family]: enabled } });

  return (
    <ChatSettingsSection
      id="reagent"
      label={localizeUi("ui.chat.reagent.title")}
      icon={<FlaskConical size="0.875rem" />}
      help={localizeUi("ui.chat.reagent.help")}
    >
      <div className="space-y-3">
        <SettingsSwitch
          label={localizeUi("ui.chat.reagent.enable")}
          description={localizeUi("ui.chat.reagent.enableDescription")}
          checked={settings.enabled}
          onChange={(enabled) => patch({ enabled })}
        />
        {settings.enabled && !nativeTools && (
          <p className="text-[0.6875rem] text-[var(--destructive)]">{localizeUi("ui.chat.reagent.noNativeTools")}</p>
        )}
        {settings.enabled && (
          <>
            <div className="space-y-2 rounded-lg bg-[var(--background)]/45 p-2 ring-1 ring-[var(--border)]">
              {FAMILIES.map((family) => (
                <SettingsSwitch
                  key={family.id}
                  label={localizeUi(family.labelKey)}
                  description={localizeUi(family.descriptionKey)}
                  checked={settings.tools[family.id]}
                  onChange={(enabled) => setFamily(family.id, enabled)}
                />
              ))}
            </div>

            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className={BUTTON_CLASS}
                  disabled={!filesReady}
                  onClick={() =>
                    setEditing({
                      path: REAGENT_MEMORY_FILE,
                      title: REAGENT_MEMORY_FILE,
                      hint: localizeUi("ui.chat.reagent.memoryHint"),
                      initial: workspace.data?.memory ?? "",
                      deletable: false,
                    })
                  }
                >
                  <NotebookPen size="0.75rem" />
                  {localizeUi("ui.chat.reagent.editMemory")}
                </button>
                <button
                  type="button"
                  className={BUTTON_CLASS}
                  disabled={!filesReady}
                  onClick={() =>
                    setEditing({
                      path: REAGENT_SIMULATION_FILE,
                      title: REAGENT_SIMULATION_FILE,
                      hint: localizeUi("ui.chat.reagent.simulationHint"),
                      initial: workspace.data?.simulation ?? "",
                      deletable: true,
                    })
                  }
                >
                  <NotebookPen size="0.75rem" />
                  {localizeUi("ui.chat.reagent.editSimulation")}
                </button>
                {workspace.data?.workspaceDir && (
                  <span
                    className="inline-flex min-w-0 items-center gap-1 truncate text-[0.625rem] text-[var(--muted-foreground)]"
                    title={workspace.data.workspaceDir}
                  >
                    <FolderOpen size="0.7rem" className="shrink-0" />
                    <span className="truncate">{workspace.data.workspaceDir}</span>
                  </span>
                )}
              </div>
              {settings.tools.notes && (
                <div className="space-y-1">
                  <span className="inline-flex items-center gap-1 text-[0.625rem] text-[var(--muted-foreground)]">
                    <Users size="0.7rem" />
                    {localizeUi("ui.chat.reagent.dossiers")}
                  </span>
                  {workspace.data?.dossiers.length ? (
                    <div className="flex flex-wrap gap-1.5">
                      {workspace.data.dossiers.map((dossier) => (
                        <button
                          key={dossier.path}
                          type="button"
                          className={BUTTON_CLASS}
                          title={dossier.path}
                          disabled={!filesReady}
                          onClick={() =>
                            setEditing({
                              path: dossier.path,
                              title: dossier.name,
                              hint: localizeUi("ui.chat.reagent.dossierHint"),
                              initial: dossier.content,
                              deletable: true,
                            })
                          }
                        >
                          {dossier.name}
                        </button>
                      ))}
                    </div>
                  ) : (
                    <p className="text-[0.625rem] text-[var(--muted-foreground)]">
                      {localizeUi("ui.chat.reagent.dossiersNone")}
                    </p>
                  )}
                </div>
              )}
              {settings.tools.ask && !!questions?.length && (
                <div className="space-y-1">
                  <span className="inline-flex items-center gap-1 text-[0.625rem] text-[var(--muted-foreground)]">
                    <MessageCircleQuestion size="0.7rem" />
                    {localizeUi("ui.chat.reagent.questionsAsked")}
                  </span>
                  <ul className="space-y-1 rounded-lg bg-[var(--background)]/45 p-2 ring-1 ring-[var(--border)]">
                    {questions.slice(-10).map((entry) => (
                      <li key={entry.id} className="text-[0.6875rem]">
                        <span className="text-[var(--muted-foreground)]">{entry.question}</span>
                        <br />
                        <span className="text-[var(--foreground)]">
                          {entry.answer ?? localizeUi("ui.chat.reagent.questionNoAnswer")}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              <SettingsSwitch
                label={localizeUi("ui.chat.reagent.restrictReads")}
                description={localizeUi("ui.chat.reagent.restrictReadsDescription")}
                checked={settings.restrictReadsToWorkspace}
                onChange={(restrictReadsToWorkspace) => patch({ restrictReadsToWorkspace })}
              />
              <label className="block space-y-1">
                <span className="text-[0.625rem] text-[var(--muted-foreground)]">
                  {localizeUi("ui.chat.reagent.writableRoots")}
                </span>
                <textarea
                  value={rootsDraft}
                  onChange={(event) => setRootsDraft(event.target.value)}
                  onBlur={() => patch({ writableRoots: linesToList(rootsDraft) })}
                  placeholder={localizeUi("ui.chat.reagent.writableRootsPlaceholder")}
                  className={TEXTAREA_CLASS}
                />
              </label>
            </div>

            {settings.tools.chaster && <ChasterPanel />}
            {settings.tools.images && <ImageLimitsPanel />}

            {settings.tools.shell && (
              <div className="space-y-1.5 rounded-lg bg-[var(--background)]/45 p-2 ring-1 ring-[var(--border)]">
                <label className="block space-y-1">
                  <span className="text-[0.625rem] text-[var(--muted-foreground)]">
                    {localizeUi("ui.chat.reagent.shellPolicy")}
                  </span>
                  <select
                    value={settings.shellPolicy}
                    onChange={(event) => patch({ shellPolicy: event.target.value as ReagentShellPolicy })}
                    className={INPUT_CLASS}
                  >
                    {SHELL_POLICIES.map((policy) => (
                      <option key={policy} value={policy}>
                        {localizeUi(`ui.chat.reagent.shellPolicy.${policy}`)}
                      </option>
                    ))}
                  </select>
                </label>
                <p className="text-[0.625rem] text-[var(--muted-foreground)]">
                  {localizeUi("ui.chat.reagent.shellPolicyDescription")}
                </p>
                <label className="block space-y-1">
                  <span className="text-[0.625rem] text-[var(--muted-foreground)]">
                    {localizeUi("ui.chat.reagent.shellAllow")}
                  </span>
                  <textarea
                    value={allowDraft}
                    onChange={(event) => setAllowDraft(event.target.value)}
                    onBlur={() => patch({ shellAllow: linesToList(allowDraft) })}
                    placeholder={localizeUi("ui.chatSettings.reagentsection.gitStatusBLsB")}
                    className={TEXTAREA_CLASS}
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-[0.625rem] text-[var(--muted-foreground)]">
                    {localizeUi("ui.chat.reagent.shellDeny")}
                  </span>
                  <textarea
                    value={denyDraft}
                    onChange={(event) => setDenyDraft(event.target.value)}
                    onBlur={() => patch({ shellDeny: linesToList(denyDraft) })}
                    placeholder={localizeUi("ui.chatSettings.reagentsection.brmSRfBFormatS")}
                    className={TEXTAREA_CLASS}
                  />
                </label>
              </div>
            )}
          </>
        )}
      </div>
      {editing && <ReagentFileModal chatId={chatId} file={editing} onClose={() => setEditing(null)} />}
    </ChatSettingsSection>
  );
}

interface EditableFile {
  path: string;
  title: string;
  hint: string;
  initial: string;
  deletable: boolean;
}

function ReagentFileModal({ chatId, file, onClose }: { chatId: string; file: EditableFile; onClose: () => void }) {
  const { t: localizeUi } = useUiTranslation();
  const [draft, setDraft] = useState(file.initial);
  const update = useUpdateReagentFile(chatId);
  useEffect(() => setDraft(file.initial), [file.initial]);
  const save = (content: string | null) =>
    update.mutate(
      { path: file.path, content },
      {
        onSuccess: () => {
          toast.success(
            localizeUi(content === null ? "ui.chat.reagent.fileDeleted" : "ui.chat.reagent.fileSaved", {
              file: file.path,
            }),
          );
          onClose();
        },
        onError: (error) =>
          toast.error(
            error instanceof Error ? error.message : localizeUi("ui.chat.reagent.fileSaveFailed", { file: file.path }),
          ),
      },
    );

  return (
    <Modal open onClose={onClose} title={file.title} width="max-w-2xl" chatFloatingPanel>
      <div className="space-y-2">
        <p className="text-[0.6875rem] text-[var(--muted-foreground)]">{file.hint}</p>
        <textarea
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          className={`${TEXTAREA_CLASS} min-h-[16rem]`}
          spellCheck={false}
        />
        <div className="flex justify-end gap-2">
          {file.deletable && (
            <button
              type="button"
              className={`${BUTTON_CLASS} mr-auto text-[var(--destructive)]`}
              disabled={update.isPending}
              onClick={() => save(null)}
            >
              {localizeUi("ui.chat.reagent.delete")}
            </button>
          )}
          <button type="button" className={BUTTON_CLASS} onClick={onClose}>
            {localizeUi("ui.chat.reagent.cancel")}
          </button>
          <button
            type="button"
            className={BUTTON_CLASS}
            disabled={update.isPending || draft === file.initial}
            onClick={() => save(draft)}
          >
            {update.isPending ? localizeUi("ui.chat.reagent.saving") : localizeUi("ui.chat.reagent.save")}
          </button>
        </div>
      </div>
    </Modal>
  );
}
