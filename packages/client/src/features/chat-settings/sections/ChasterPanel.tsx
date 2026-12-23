import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation as useUiTranslation } from "react-i18next";
import { toast } from "sonner";
import type {
  ChasterAccess,
  ChasterAccountInfo,
  ChasterLockSummary,
  ChasterOverviewEntry,
} from "@marinara-engine/shared";
import { api } from "../../../lib/api-client";

const INPUT_CLASS =
  "w-full rounded-lg border border-[var(--border)] bg-[var(--background)] px-2.5 py-2 text-xs text-[var(--foreground)] outline-none transition-colors focus:border-[var(--primary)]/50";
const BUTTON_CLASS =
  "mari-chrome-control mari-chrome-control--small inline-flex items-center gap-1.5 px-3 text-[0.6875rem]";
const CHASTER_KEY = ["chaster"] as const;

function timeLeft(lock: ChasterLockSummary) {
  if (!lock.endDate) return null;
  const minutes = Math.max(0, Math.round((Date.parse(lock.endDate) - Date.now()) / 60000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  return days > 0 ? `${days}d ${hours}h` : `${hours}h ${minutes % 60}m`;
}

/** The saved Chaster accounts, their locks, and the user's own unlock buttons. Shown when the Chaster tools are on. */
export function ChasterPanel() {
  const { t } = useUiTranslation();
  const qc = useQueryClient();
  const [label, setLabel] = useState("");
  const [token, setToken] = useState("");
  const [access, setAccess] = useState<ChasterAccess>("full");
  const overview = useQuery({
    queryKey: CHASTER_KEY,
    queryFn: () => api.get<{ accounts: ChasterOverviewEntry[] }>("/chaster"),
    refetchInterval: 60_000,
  });
  const refresh = () => qc.invalidateQueries({ queryKey: CHASTER_KEY });
  const failed = (error: unknown) => toast.error(error instanceof Error ? error.message : t("ui.chat.chaster.failed"));

  const add = useMutation({
    mutationFn: () => api.post<ChasterAccountInfo>("/chaster/accounts", { label, token, access }),
    onSuccess: (account) => {
      setLabel("");
      setToken("");
      toast.success(t("ui.chat.chaster.connected", { username: account.username }));
      void refresh();
    },
    onError: failed,
  });
  const setAccountAccess = useMutation({
    mutationFn: (input: { id: string; access: ChasterAccess }) =>
      api.patch(`/chaster/accounts/${input.id}`, { access: input.access }),
    onSuccess: refresh,
    onError: failed,
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.delete(`/chaster/accounts/${id}`),
    onSuccess: refresh,
    onError: failed,
  });
  const release = useMutation({
    mutationFn: (input: { lockId: string; accountId: string; emergency: boolean }) =>
      api.post(`/chaster/locks/${input.lockId}/release`, { accountId: input.accountId, emergency: input.emergency }),
    onSuccess: () => {
      toast.success(t("ui.chat.chaster.released"));
      void refresh();
    },
    onError: failed,
  });

  const lockRow = (entry: ChasterOverviewEntry, lock: ChasterLockSummary) => {
    const emergency = lock.role === "wearer" && !lock.canBeUnlocked;
    if (emergency && !lock.emergencyUnlockEnabled) return lockText(lock, null);
    return lockText(
      lock,
      <button
        type="button"
        className={`${BUTTON_CLASS} text-[var(--destructive)]`}
        disabled={release.isPending}
        onClick={() => {
          const question = t(emergency ? "ui.chat.chaster.confirmEmergency" : "ui.chat.chaster.confirmUnlock", {
            title: lock.title || lock.id,
          });
          if (window.confirm(question)) release.mutate({ lockId: lock.id, accountId: entry.account.id, emergency });
        }}
      >
        {t(emergency ? "ui.chat.chaster.emergencyUnlock" : "ui.chat.chaster.unlockNow")}
      </button>,
    );
  };

  const lockText = (lock: ChasterLockSummary, action: React.ReactNode) => (
    <li key={`${lock.role}-${lock.id}`} className="flex items-center justify-between gap-2 text-[0.6875rem]">
      <span className="min-w-0">
        <span className="text-[var(--foreground)]">
          {t(lock.role === "keyholder" ? "ui.chat.chaster.keeps" : "ui.chat.chaster.wears", {
            title: lock.title || lock.id,
            who: (lock.role === "keyholder" ? lock.wearer : lock.keyholder) ?? t("ui.chat.chaster.nobody"),
          })}
        </span>
        <span className="block text-[0.625rem] text-[var(--muted-foreground)]">
          {[
            timeLeft(lock) ?? t("ui.chat.chaster.timeHidden"),
            lock.frozen ? t("ui.chat.chaster.frozen") : "",
            lock.isTestLock ? t("ui.chat.chaster.testLock") : "",
          ]
            .filter(Boolean)
            .join(" · ")}
        </span>
      </span>
      {action}
    </li>
  );

  const accounts = overview.data?.accounts ?? [];
  return (
    <div className="space-y-2 rounded-lg bg-[var(--background)]/45 p-2 ring-1 ring-[var(--border)]">
      <p className="text-[0.625rem] text-[var(--muted-foreground)]">{t("ui.chat.chaster.description")}</p>
      {overview.isError && <p className="text-[0.6875rem] text-[var(--destructive)]">{t("ui.chat.chaster.failed")}</p>}
      {accounts.map((entry) => (
        <div key={entry.account.id} className="space-y-1 rounded-lg p-2 ring-1 ring-[var(--border)]">
          <div className="flex items-center justify-between gap-2">
            <span className="min-w-0 truncate text-xs text-[var(--foreground)]">
              {entry.account.label}
              <span className="text-[var(--muted-foreground)]"> · {entry.account.username}</span>
            </span>
            <span className="flex shrink-0 items-center gap-1.5">
              <select
                aria-label={t("ui.chat.chaster.access")}
                value={entry.account.access}
                onChange={(event) =>
                  setAccountAccess.mutate({ id: entry.account.id, access: event.target.value as ChasterAccess })
                }
                className={`${INPUT_CLASS} w-auto py-1`}
              >
                <option value="full">{t("ui.chat.chaster.accessFull")}</option>
                <option value="read">{t("ui.chat.chaster.accessRead")}</option>
              </select>
              <button
                type="button"
                className={BUTTON_CLASS}
                onClick={() => {
                  if (window.confirm(t("ui.chat.chaster.confirmRemove", { label: entry.account.label })))
                    remove.mutate(entry.account.id);
                }}
              >
                {t("ui.chat.chaster.remove")}
              </button>
            </span>
          </div>
          {entry.error && <p className="text-[0.6875rem] text-[var(--destructive)]">{entry.error}</p>}
          <ul className="space-y-1">
            {[...entry.keeping, ...entry.wearing].map((lock) => lockRow(entry, lock))}
            {!entry.error && entry.keeping.length + entry.wearing.length === 0 && (
              <li className="text-[0.625rem] text-[var(--muted-foreground)]">{t("ui.chat.chaster.noLocks")}</li>
            )}
          </ul>
        </div>
      ))}
      <div className="space-y-1.5">
        <span className="text-[0.625rem] text-[var(--muted-foreground)]">{t("ui.chat.chaster.addAccount")}</span>
        <input
          value={label}
          onChange={(event) => setLabel(event.target.value)}
          placeholder={t("ui.chat.chaster.labelPlaceholder")}
          className={INPUT_CLASS}
        />
        <input
          type="password"
          autoComplete="off"
          value={token}
          onChange={(event) => setToken(event.target.value)}
          placeholder={t("ui.chat.chaster.tokenPlaceholder")}
          className={INPUT_CLASS}
        />
        <div className="flex items-center gap-1.5">
          <select
            aria-label={t("ui.chat.chaster.access")}
            value={access}
            onChange={(event) => setAccess(event.target.value as ChasterAccess)}
            className={INPUT_CLASS}
          >
            <option value="full">{t("ui.chat.chaster.accessFull")}</option>
            <option value="read">{t("ui.chat.chaster.accessRead")}</option>
          </select>
          <button
            type="button"
            className={BUTTON_CLASS}
            disabled={add.isPending || token.trim().length < 10}
            onClick={() => add.mutate()}
          >
            {t("ui.chat.chaster.add")}
          </button>
        </div>
        <p className="text-[0.625rem] text-[var(--muted-foreground)]">{t("ui.chat.chaster.tokenHelp")}</p>
      </div>
    </div>
  );
}
