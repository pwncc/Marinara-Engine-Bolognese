// ──────────────────────────────────────────────
// Chaster: what the client sees of the saved accounts and their locks
// ──────────────────────────────────────────────

/** full: characters may act with the account. read: they may look, and change nothing. */
export type ChasterAccess = "full" | "read";

/** A saved Chaster account. The token never leaves the server. */
export interface ChasterAccountInfo {
  id: string;
  label: string;
  access: ChasterAccess;
  username: string;
  userId: string;
}

export interface ChasterLockSummary {
  id: string;
  title: string;
  /** How the account that listed it relates to the lock. */
  role: "wearer" | "keyholder";
  status: string;
  wearer: string | null;
  keyholder: string | null;
  startDate: string | null;
  /** Null when the timer is hidden from the account that listed it. */
  endDate: string | null;
  timeHiddenFromThisAccount: boolean;
  /** Whether the wearer is shown the remaining time. */
  displayRemainingTime: boolean;
  hideTimeLogs: boolean;
  frozen: boolean;
  minLimitDate: string | null;
  maxLimitDate: string | null;
  canBeUnlocked: boolean;
  reasonsPreventingUnlocking: string[];
  emergencyUnlockEnabled: boolean;
  isTestLock: boolean;
  extensions: Array<{ id: string; slug: string; name: string; mode: string }>;
}

export interface ChasterOverviewEntry {
  account: ChasterAccountInfo;
  wearing: ChasterLockSummary[];
  keeping: ChasterLockSummary[];
  error?: string;
}
