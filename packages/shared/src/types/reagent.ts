// ──────────────────────────────────────────────
// REagent: the roleplay-enhancing agent.
//
// The same model that writes the reply can use tools while it reasons: a
// per-chat workspace with a memory file, the transcript, lorebooks, the
// character status ledger, the web and (opt-in) a shell. Everything it writes
// into the workspace is journaled on the swipe that wrote it, so swiping,
// regenerating and deleting messages revert the workspace along with the text.
// ──────────────────────────────────────────────

export const REAGENT_TOOL_FAMILIES = [
  "files",
  "memory",
  "recall",
  "status",
  "roster",
  "notes",
  "simulation",
  "minds",
  "affect",
  "speech",
  "ambient",
  "variety",
  "ask",
  "lorebook",
  "web",
  "shell",
  "noodle",
  "chaster",
  "images",
] as const;

export type ReagentToolFamily = (typeof REAGENT_TOOL_FAMILIES)[number];

/**
 * How a shell command gets to run.
 * - allowlist: only commands matching an allow pattern (and no deny pattern) run; everything else is refused.
 * - ask: deny patterns are refused, allow patterns run, and everything else waits for the user's answer.
 * - bypass: deny patterns are refused, everything else runs.
 */
export type ReagentShellPolicy = "allowlist" | "ask" | "bypass";

export interface ReagentSettings {
  enabled: boolean;
  tools: Record<ReagentToolFamily, boolean>;
  shellPolicy: ReagentShellPolicy;
  /** Regular expressions (one per entry) matched against the whole command line. */
  shellAllow: string[];
  shellDeny: string[];
  /** Keep file reads inside the chat workspace instead of the whole machine. */
  restrictReadsToWorkspace: boolean;
  /** Extra directories the model may write to, besides its workspace. */
  writableRoots: string[];
}

export const DEFAULT_REAGENT_SETTINGS: ReagentSettings = {
  enabled: false,
  tools: {
    files: true,
    memory: true,
    recall: true,
    status: true,
    roster: true,
    notes: true,
    simulation: true,
    minds: true,
    affect: true,
    speech: true,
    ambient: true,
    variety: true,
    ask: true,
    lorebook: true,
    web: true,
    shell: false,
    noodle: false,
    chaster: false,
    images: false,
  },
  shellPolicy: "ask",
  shellAllow: [],
  shellDeny: [],
  restrictReadsToWorkspace: false,
  writableRoots: [],
};

/** How many pictures one reply may draw and send. One setting for every chat. */
export interface ReagentImageLimits {
  drafts: number;
  sent: number;
}

export const DEFAULT_REAGENT_IMAGE_LIMITS: ReagentImageLimits = { drafts: 36, sent: 24 };
export const REAGENT_IMAGE_LIMIT_MAX = 500;

/** Whole numbers from 1 to the maximum; anything else falls back to the default. */
export function normalizeReagentImageLimits(value: unknown): ReagentImageLimits {
  const raw = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const pick = (key: keyof ReagentImageLimits) => {
    const number = Math.floor(Number(raw[key]));
    return number >= 1 ? Math.min(number, REAGENT_IMAGE_LIMIT_MAX) : DEFAULT_REAGENT_IMAGE_LIMITS[key];
  };
  return { drafts: pick("drafts"), sent: pick("sent") };
}

export const REAGENT_MEMORY_FILE = "memory.md";
/** Workspace file holding the simulation ledger: the scene tick, loose threads, off-screen whereabouts and the per-person ledgers. The scene itself is the World State tracker. */
export const REAGENT_SIMULATION_FILE = "simulation.json";
/** Workspace folder holding one development dossier per character (`<slug>.md`). */
export const REAGENT_CHARACTER_NOTES_DIR = "characters";

export interface ReagentThread {
  id: string;
  what: string;
  /** When or on what condition it comes due, in the model's words. */
  when?: string;
  who?: string;
  /** What it costs if nobody acts on it. */
  stakes?: string;
  /** Scene time when it was opened, when known. */
  openedAt?: string;
}

export interface ReagentResolvedThread {
  id: string;
  what: string;
  outcome: string;
  at?: string;
}

export interface ReagentWhereabouts {
  where: string;
  doing?: string;
  /** Until when, or what ends it. */
  until?: string;
  updatedAt?: string;
}

/** The World State tracker fields set_scene writes. */
export const REAGENT_SCENE_FIELDS = ["date", "time", "location", "weather", "temperature"] as const;

/** One thing a person knows, was told or wrongly concluded. Nobody acts on what is not in their ledger. */
export interface ReagentBelief {
  id: string;
  fact: string;
  /** How they came to know it: saw it, was told by X, guessed. */
  source?: string;
  /** They believe it, and it is not true. */
  wrong?: boolean;
  /** They keep it from others. */
  secret?: boolean;
  at?: string;
}

/** What a person wants right now, what is in the way, and how they are going about it. */
export interface ReagentObjective {
  want: string;
  obstacle?: string;
  tactic?: string;
  /** Tactics that visibly failed, oldest first. */
  tried?: string[];
  since?: string;
}

/** How a person is playing their standing toward someone else in this exchange. */
export interface ReagentStatusRelation {
  toward: string;
  level: "high" | "low" | "equal";
  note?: string;
}

/** The result of an appraisal; intensity decays with the scene clock, the valence lingers as mood. */
export interface ReagentMood {
  emotion: string;
  /** 0-100 when set; decays by scene ticks. */
  intensity: number;
  /** -1..1 */
  valence: number;
  /** What the emotion pushes them to do. */
  tendency: string;
  cause?: string;
  /** How much of it reached the surface when it landed: drawn, never chosen. */
  shows?: ReagentShowLevel;
  /** Scene tick (set_scene calls) when set. */
  atTick: number;
  atTime?: string;
}

/** How much of a feeling reaches the surface. Most feelings of ordinary strength reach none of it. */
export const REAGENT_SHOW_LEVELS = ["nothing", "leaks", "shows", "takes over"] as const;
export type ReagentShowLevel = (typeof REAGENT_SHOW_LEVELS)[number];

/** The kinds of feeling a person has their own way of carrying. */
export const REAGENT_MANNER_KINDS = ["uneasy", "cross", "low", "glad"] as const;
export type ReagentMannerKind = (typeof REAGENT_MANNER_KINDS)[number];

/**
 * A person's own way of carrying each kind of feeling, and a habit of speech. Drawn for them the
 * first time it is needed, the way temperament is, so two people with the same feeling do not
 * behave alike; the writer or the user may correct a line.
 */
export type ReagentManner = Partial<Record<ReagentMannerKind | "talk", string>>;

/** How a person talks: a budget the writer follows, not a style to perform. */
export interface ReagentVoice {
  register?: string;
  sentences?: string;
  fillers?: string;
  avoids?: string;
  /** 0-1: share of lines that come out rough. The form of the roughness is drawn per line. */
  disfluency?: number;
  quirks?: string;
}

/** The gap between what a person means and what they say; only the said part is written. */
export interface ReagentSubtext {
  means: string;
  says: string;
  at?: string;
}

/** The simulation ledger as stored in the workspace; every field is optional on disk. */
export interface ReagentSimulationState {
  /** Counts set_scene calls: the scene clock moods decay against. */
  tick: number;
  threads: ReagentThread[];
  resolved: ReagentResolvedThread[];
  offscreen: Record<string, ReagentWhereabouts>;
  beliefs: Record<string, ReagentBelief[]>;
  objectives: Record<string, ReagentObjective>;
  status: Record<string, ReagentStatusRelation[]>;
  moods: Record<string, ReagentMood>;
  voices: Record<string, ReagentVoice>;
  subtext: Record<string, ReagentSubtext>;
  manners: Record<string, ReagentManner>;
}

export const EMPTY_REAGENT_SIMULATION: ReagentSimulationState = {
  tick: 0,
  threads: [],
  resolved: [],
  offscreen: {},
  beliefs: {},
  objectives: {},
  status: {},
  moods: {},
  voices: {},
  subtext: {},
  manners: {},
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Parse the simulation file leniently; anything malformed becomes the empty ledger. */
export function parseReagentSimulation(raw: string | null | undefined): ReagentSimulationState {
  const empty = (): ReagentSimulationState => ({
    tick: 0,
    threads: [],
    resolved: [],
    offscreen: {},
    beliefs: {},
    objectives: {},
    status: {},
    moods: {},
    voices: {},
    subtext: {},
    manners: {},
  });
  if (!raw?.trim()) return empty();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return empty();
  }
  if (!isRecord(parsed)) return empty();
  const threads = Array.isArray(parsed.threads)
    ? parsed.threads.filter(
        (entry): entry is ReagentThread =>
          isRecord(entry) && typeof entry.id === "string" && typeof entry.what === "string",
      )
    : [];
  const resolved = Array.isArray(parsed.resolved)
    ? parsed.resolved.filter(
        (entry): entry is ReagentResolvedThread =>
          isRecord(entry) && typeof entry.id === "string" && typeof entry.what === "string",
      )
    : [];
  const offscreen: Record<string, ReagentWhereabouts> = {};
  if (isRecord(parsed.offscreen)) {
    for (const [name, entry] of Object.entries(parsed.offscreen)) {
      if (isRecord(entry) && typeof entry.where === "string") offscreen[name] = entry as unknown as ReagentWhereabouts;
    }
  }
  const tick =
    typeof parsed.tick === "number" && Number.isFinite(parsed.tick) ? Math.max(0, Math.floor(parsed.tick)) : 0;
  /** A record of per-person entries, keeping the ones that pass `keep`. */
  const byPerson = <T>(value: unknown, keep: (entry: unknown) => entry is T): Record<string, T> => {
    const out: Record<string, T> = {};
    if (!isRecord(value)) return out;
    for (const [name, entry] of Object.entries(value)) if (name.trim() && keep(entry)) out[name] = entry;
    return out;
  };
  const beliefs: Record<string, ReagentBelief[]> = {};
  if (isRecord(parsed.beliefs)) {
    for (const [name, list] of Object.entries(parsed.beliefs)) {
      if (!name.trim() || !Array.isArray(list)) continue;
      const kept = list.filter(
        (entry): entry is ReagentBelief =>
          isRecord(entry) && typeof entry.id === "string" && typeof entry.fact === "string",
      );
      if (kept.length) beliefs[name] = kept;
    }
  }
  const objectives = byPerson(
    parsed.objectives,
    (entry): entry is ReagentObjective => isRecord(entry) && typeof entry.want === "string" && !!entry.want.trim(),
  );
  const status: Record<string, ReagentStatusRelation[]> = {};
  if (isRecord(parsed.status)) {
    for (const [name, list] of Object.entries(parsed.status)) {
      if (!name.trim() || !Array.isArray(list)) continue;
      const kept = list.filter(
        (entry): entry is ReagentStatusRelation =>
          isRecord(entry) &&
          typeof entry.toward === "string" &&
          (entry.level === "high" || entry.level === "low" || entry.level === "equal"),
      );
      if (kept.length) status[name] = kept;
    }
  }
  const moods = byPerson(
    parsed.moods,
    (entry): entry is ReagentMood =>
      isRecord(entry) &&
      typeof entry.emotion === "string" &&
      typeof entry.intensity === "number" &&
      typeof entry.valence === "number" &&
      typeof entry.tendency === "string" &&
      typeof entry.atTick === "number",
  );
  const voices = byPerson(parsed.voices, (entry): entry is ReagentVoice => isRecord(entry));
  const subtext = byPerson(
    parsed.subtext,
    (entry): entry is ReagentSubtext =>
      isRecord(entry) && typeof entry.means === "string" && typeof entry.says === "string",
  );
  const manners: Record<string, ReagentManner> = {};
  if (isRecord(parsed.manners)) {
    for (const [name, entry] of Object.entries(parsed.manners)) {
      if (!name.trim() || !isRecord(entry)) continue;
      const manner: ReagentManner = {};
      for (const kind of [...REAGENT_MANNER_KINDS, "talk"] as const) {
        const value = entry[kind];
        if (typeof value === "string" && value.trim()) manner[kind] = value.trim();
      }
      if (Object.keys(manner).length) manners[name] = manner;
    }
  }
  return { tick, threads, resolved, offscreen, beliefs, objectives, status, moods, voices, subtext, manners };
}

/** Half the intensity goes every two scene ticks; under 10 the feeling has settled into mood. */
export function decayedReagentMood(mood: ReagentMood, tick: number): ReagentMood {
  const elapsed = Math.max(0, tick - mood.atTick);
  const intensity = Math.round(mood.intensity * Math.pow(0.5, elapsed / 2));
  return { ...mood, intensity };
}

/** Chat metadata key holding the partial settings object. */
export const REAGENT_SETTINGS_METADATA_KEY = "reagent";
/** Chat metadata key holding the user's own workspace edits, anchored to the transcript. */
export const REAGENT_USER_EDITS_METADATA_KEY = "reagentUserFileEdits";

function readStringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

/** The chat's REagent settings with every missing field filled from the defaults. */
export function readReagentSettings(chatMetadata: Record<string, unknown> | null | undefined): ReagentSettings {
  const raw = chatMetadata?.[REAGENT_SETTINGS_METADATA_KEY];
  const stored = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const storedTools =
    stored.tools && typeof stored.tools === "object" && !Array.isArray(stored.tools)
      ? (stored.tools as Record<string, unknown>)
      : {};
  const tools = { ...DEFAULT_REAGENT_SETTINGS.tools };
  for (const family of REAGENT_TOOL_FAMILIES) {
    if (typeof storedTools[family] === "boolean") tools[family] = storedTools[family] as boolean;
  }
  const shellPolicy = stored.shellPolicy;
  return {
    enabled: stored.enabled === true,
    tools,
    shellPolicy:
      shellPolicy === "allowlist" || shellPolicy === "ask" || shellPolicy === "bypass"
        ? shellPolicy
        : DEFAULT_REAGENT_SETTINGS.shellPolicy,
    shellAllow: readStringList(stored.shellAllow),
    shellDeny: readStringList(stored.shellDeny),
    restrictReadsToWorkspace: stored.restrictReadsToWorkspace === true,
    writableRoots: readStringList(stored.writableRoots),
  };
}

/** One tool call the model made while writing a reply, kept on that swipe for the trace button. */
export interface ReagentActivityEntry {
  id: string;
  tool: string;
  args: Record<string, unknown>;
  /** What the model was shown, trimmed for storage. */
  result: string;
  ok: boolean;
  durationMs: number;
  /** Files the model was shown as real inputs (images, videos) through this call. */
  media?: Array<{ kind: "image" | "video"; name: string }>;
  /** A shell command waited for the user; what they answered. */
  approval?: "approved" | "denied" | "timeout";
}

/**
 * Workspace files as this swipe left them: path → full content, or null when the
 * swipe deleted the file. Paths are workspace-relative with forward slashes.
 */
export type ReagentFileVersions = Record<string, string | null>;

/** A workspace edit made by the user, applied in transcript order after the message it is anchored to. */
export interface ReagentUserFileEdit {
  path: string;
  content: string | null;
  /** Null anchors the edit before the first message. A missing message applies the edit at the end. */
  afterMessageId: string | null;
  /**
   * Set when the anchor reply itself wrote this file: the edit then belongs to that swipe of the
   * reply and is left out while another swipe is shown, the same way the swipe's own writes are.
   */
  afterSwipeIndex?: number;
  /** A file a scene started with, copied from its conversation. Kept so the scene's end can tell what it changed. */
  seed?: boolean;
  at: string;
}

export function readReagentUserFileEdits(
  chatMetadata: Record<string, unknown> | null | undefined,
): ReagentUserFileEdit[] {
  const raw = chatMetadata?.[REAGENT_USER_EDITS_METADATA_KEY];
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (entry): entry is ReagentUserFileEdit =>
      !!entry &&
      typeof entry === "object" &&
      typeof (entry as ReagentUserFileEdit).path === "string" &&
      ((entry as ReagentUserFileEdit).content === null || typeof (entry as ReagentUserFileEdit).content === "string"),
  );
}

/** A question the model asks the user while it reasons, as sent to the client. */
export interface ReagentQuestionRequest {
  id: string;
  chatId: string;
  question: string;
  /** Offered answers; the user may always write their own. */
  options: string[];
  /** The message or intent the question is about, when the model quoted it. */
  context?: string;
}

/** An asked question kept in the chat's history, with the answer given. */
export interface ReagentQuestionRecord {
  id: string;
  question: string;
  options: string[];
  /** Null when the user skipped it or nobody answered in time. */
  answer: string | null;
  at: string;
}

export const REAGENT_QUESTIONS_METADATA_KEY = "reagentQuestions";
/** How many answered questions a chat keeps. */
export const REAGENT_QUESTION_HISTORY = 10;

export function readReagentQuestions(
  chatMetadata: Record<string, unknown> | null | undefined,
): ReagentQuestionRecord[] {
  const raw = chatMetadata?.[REAGENT_QUESTIONS_METADATA_KEY];
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (entry): entry is ReagentQuestionRecord =>
      isRecord(entry) &&
      typeof entry.id === "string" &&
      typeof entry.question === "string" &&
      (entry.answer === null || typeof entry.answer === "string"),
  );
}

/** A shell command waiting for the user's answer, as sent to the client. */
export interface ReagentApprovalRequest {
  id: string;
  chatId: string;
  command: string;
  cwd: string;
  /** Why the model says it wants to run it, when it said. */
  reason?: string;
}
