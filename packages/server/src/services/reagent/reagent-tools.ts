// ──────────────────────────────────────────────
// REagent tools: what the writer can do while it reasons.
//
// Definitions are plain function-calling schemas; execution runs here rather
// than in the generic tool executor because these calls need the chat's
// workspace, the transcript, the status ledger and the SSE stream.
// ──────────────────────────────────────────────

import { randomInt } from "node:crypto";
import { readFile, stat, writeFile, mkdir, rm } from "node:fs/promises";
import { dirname, basename, join, resolve } from "node:path";
import {
  REAGENT_CHARACTER_NOTES_DIR,
  REAGENT_MANNER_KINDS,
  REAGENT_MEMORY_FILE,
  REAGENT_QUESTION_HISTORY,
  REAGENT_QUESTIONS_METADATA_KEY,
  REAGENT_SCENE_FIELDS,
  REAGENT_SIMULATION_FILE,
  CHARACTER_STATUS_BAR_SPECS,
  DEFAULT_STATUS_LIMBS,
  buildPresentCharacterUpdate,
  decayedReagentMood,
  isOverusedName,
  noodlePollInputSchema,
  parseReagentSimulation,
  readReagentQuestions,
  type PresentCharacter,
  type PresentCharacterUpdate,
  type LLMToolCall,
  type LLMToolDefinition,
  type ReagentActivityEntry,
  type ReagentBelief,
  type ReagentManner,
  type ReagentMannerKind,
  type ReagentMood,
  type ReagentQuestionRecord,
  type ReagentSettings,
  type ReagentSimulationState,
  type ReagentToolFamily,
  type ReagentVoice,
} from "@marinara-engine/shared";
import type { DB } from "../../db/connection.js";
import { logger } from "../../lib/logger.js";
import { newId } from "../../utils/id-generator.js";
import { createChatsStorage } from "../storage/chats.storage.js";
import { createLorebooksStorage } from "../storage/lorebooks.storage.js";
import { optimizeNoodleVisionImage } from "../noodle/noodle-vision.js";
import type { LorebookSearchFn, ToolExecutionResult } from "../tools/tool-executor.js";
import { createApproval, createQuestion } from "./reagent-approvals.js";
import {
  REAGENT_NOODLE_LIMITS,
  createReagentNoodleReader,
  noodleAccountOf,
  noodleLimitOf,
  type ReagentNoodleAction,
  type ReagentNoodleLimit,
} from "./reagent-noodle.js";
import { CHASTER_PROMPT_LINE, CHASTER_TOOLS, type ReagentChasterTools } from "./reagent-chaster.js";
import { judgeCommand, runShellCommand } from "./reagent-shell.js";
import { reagentFetchUrl, reagentWebSearch } from "./reagent-web.js";
import {
  SHOW_LEVEL_NOTES,
  drawConsidered,
  drawFriction,
  drawManner,
  drawReplySlant,
  drawRoughness,
  drawShowLevel,
  findWornPatterns,
  sameInKind,
  type ConsideredOption,
  type Roll,
} from "./reagent-variety.js";
import {
  REAGENT_MAX_IMAGE_BYTES,
  REAGENT_MAX_TEXT_FILE_BYTES,
  REAGENT_MAX_VIDEO_BYTES,
  classifyFileKind,
  listDirectory,
  looksBinary,
  resolveReagentPath,
  videoMimeType,
} from "./reagent-workspace.js";

export interface ReagentMedia {
  kind: "image" | "video";
  name: string;
  dataUrl: string;
  mimeType: string;
}

export interface ReagentToolOutcome {
  result: ToolExecutionResult;
  media: ReagentMedia[];
  approval?: ReagentActivityEntry["approval"];
}

export interface ReagentCharacter {
  id: string;
  name: string;
}

/** The World State tracker's scene fields as the reply starts. */
export interface ReagentScene {
  date: string | null;
  time: string | null;
  location: string | null;
  weather: string | null;
  temperature: string | null;
  recentEvents: string[];
}

/** Scene fields the writer changed; `recentEvents` is the complete new list when present. */
export type ReagentScenePatch = Partial<Omit<ReagentScene, "recentEvents">> & { recentEvents?: string[] };

/** The image tools as the executor calls them; built per reply by `createReagentImageTools`. */
export type ReagentImageTools = Record<
  "guide" | "generate" | "view" | "list" | "send",
  (args: Record<string, unknown>) => Promise<{ text: string; media?: ReagentMedia[] }>
>;

export interface ReagentExecutorDeps {
  db: DB;
  chatId: string;
  chatName: string;
  settings: ReagentSettings;
  workspaceDir: string;
  characters: ReagentCharacter[];
  /** Tracker rows as the reply starts: cards and NPCs alike. */
  trackerCharacters: PresentCharacter[];
  scene: ReagentScene;
  /** The character speaking this turn, when exactly one is. */
  callingCharacterId: string | null;
  /** A regenerate replaces this message: it and everything after it are not part of the past. */
  beforeMessageId?: string | null;
  searchLorebook?: LorebookSearchFn;
  signal?: AbortSignal;
  sendEvent?: (payload: Record<string, unknown>) => void;
  onStatusPatch: (update: PresentCharacterUpdate) => void;
  /** A tracker row (by characterId or name) the writer says left the scene. */
  onRosterRemove: (reference: string) => void;
  /** Present when the images family is on and the chat can draw. */
  images?: ReagentImageTools;
  /** Present when the chaster family is on. */
  chaster?: ReagentChasterTools;
  /** A Noodle post, reply or like a character made; the route puts it on Noodle when the reply is saved. */
  onNoodleAction?: (action: ReagentNoodleAction) => void;
  /** set_scene fields, applied to the World State tracker once the reply is saved. */
  onScenePatch: (patch: ReagentScenePatch) => void;
  onFileVersion: (workspaceRelativePath: string, content: string | null) => void;
}

const MAX_RECENT_EVENTS = 12;
const MAX_RESOLVED_THREADS = 10;

const RESULT_TEXT_LIMIT = 12_000;
const MESSAGE_SNIPPET = 220;
const MESSAGE_READ_LIMIT = 4_000;

function clip(text: string, limit = RESULT_TEXT_LIMIT) {
  return text.length > limit ? `${text.slice(0, limit)}\n…[truncated ${text.length - limit} characters]` : text;
}

function str(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function num(value: unknown, fallback: number) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

// ── Definitions ──

const def = (name: string, description: string, properties: Record<string, unknown>, required: string[] = []) =>
  ({
    type: "function" as const,
    function: { name, description, parameters: { type: "object", properties, required } },
  }) satisfies LLMToolDefinition;

const FILE_TOOLS: LLMToolDefinition[] = [
  def(
    "read_file",
    "Read a file. Text files come back as text; images and videos are shown to you as real inputs so you can look at them. Relative paths are inside your workspace; absolute paths read anywhere you are allowed to.",
    {
      path: { type: "string", description: "File path, relative to the workspace or absolute." },
      offset: { type: "integer", description: "Text files: first line to return (1-based)." },
      limit: { type: "integer", description: "Text files: how many lines to return." },
    },
    ["path"],
  ),
  def("list_dir", "List a directory. Defaults to the workspace root.", {
    path: { type: "string", description: "Directory path, relative to the workspace or absolute." },
  }),
  def(
    "write_file",
    "Create or overwrite a text file in your workspace (or an allowed folder). Writes inside the workspace are tied to this reply: swiping or regenerating it reverts them.",
    {
      path: { type: "string", description: "File path, relative to the workspace." },
      content: { type: "string", description: "The complete new file content." },
    },
    ["path", "content"],
  ),
  def(
    "edit_file",
    "Replace one exact text passage in a text file. The old text must appear exactly once unless replace_all is true.",
    {
      path: { type: "string" },
      old_text: { type: "string", description: "Exact text to find." },
      new_text: { type: "string", description: "Replacement text." },
      replace_all: { type: "boolean" },
    },
    ["path", "old_text", "new_text"],
  ),
  def("delete_file", "Delete a file in your workspace.", { path: { type: "string" } }, ["path"]),
];

const MEMORY_TOOLS: LLMToolDefinition[] = [
  def(
    "update_memory",
    `Update ${REAGENT_MEMORY_FILE}, the notes you are shown at the start of every reply. Use it for things worth remembering across the whole chat: facts about the people here, promises, running threads, your own plans. Keep it tidy and short; rewrite rather than pile up.`,
    {
      mode: { type: "string", enum: ["replace", "append"], description: "Replace the whole file or append a section." },
      content: { type: "string" },
    },
    ["mode", "content"],
  ),
];

const RECALL_TOOLS: LLMToolDefinition[] = [
  def(
    "search_messages",
    "Search this chat's full history for messages matching words or a phrase, newest first. Use it to check what was actually said instead of guessing.",
    {
      query: { type: "string", description: "Words or a phrase to look for." },
      limit: { type: "integer", description: "Maximum matches (default 10, max 30)." },
      speaker: { type: "string", description: "Only messages by this speaker name, or 'user'." },
    },
    ["query"],
  ),
  def("read_messages", "Read messages in full by id (from search_messages) or by position in the transcript.", {
    ids: { type: "array", items: { type: "string" } },
    from_index: { type: "integer", description: "1-based position of the first message to read." },
    to_index: { type: "integer", description: "1-based position of the last message to read (max 20 at once)." },
  }),
];

const STATUS_BAR_GUIDE = CHARACTER_STATUS_BAR_SPECS.map(
  (spec) => `${spec.name}: ${spec.description} ${spec.dynamics}`,
).join("\n");

const STATUS_TOOLS: LLMToolDefinition[] = [
  def(
    "set_character_status",
    `Update a character's body/mood ledger directly. Only include fields that changed. Bars are 0-100 and every character has these standard meters (keep the names, add others only when the story needs them):\n${STATUS_BAR_GUIDE}\nLimb keys: ${DEFAULT_STATUS_LIMBS.join(", ")} (sensation, position, what it holds; empty means nothing notable).`,
    {
      character: { type: "string", description: "Character name. Optional when you are the only character speaking." },
      emotion: { type: "string" },
      emotion_cause: { type: "string", description: "One short clause explaining the emotion." },
      temperature: { type: "string" },
      notes: { type: "string", description: "Bodily notes: shaking, tipsy, tired…" },
      bars: { type: "object", additionalProperties: { type: "number" }, description: 'e.g. {"hunger": 70}' },
      limbs: { type: "object", additionalProperties: { type: "string" }, description: "Per body part state." },
      extras: { type: "object", additionalProperties: { type: "string" } },
      appearance: { type: "string", description: "Short physical description, when it changed." },
      outfit: { type: "string", description: "What they are wearing now." },
      thoughts: { type: "string", description: "What they are privately thinking right now." },
      emoji: { type: "string" },
    },
  ),
];

const ROSTER_TOOLS: LLMToolDefinition[] = [
  def(
    "list_characters",
    "List everyone the tracker knows: the chat's character cards and every tracked person (NPCs included) with their current state. Use it before adding someone, to get exact names, and to see who is around.",
    {},
  ),
  def(
    "add_character",
    "Add a person to the tracker: an NPC, a passer-by who matters, anyone not already listed. They get the standard meters, a card in the tracker and a temperament of their own, drawn for them and returned to you: write them from it, not from the kind of person the scene seems to call for. Someone you are inventing gets a name from the place and time they live in. Use set_character_status for later changes.",
    {
      name: { type: "string" },
      emoji: { type: "string", description: "One emoji that fits them." },
      appearance: { type: "string", description: "Short physical description." },
      outfit: { type: "string" },
      mood: { type: "string" },
      emotion_cause: { type: "string" },
      thoughts: { type: "string" },
      notes: { type: "string", description: "Bodily notes." },
      extras: {
        type: "object",
        additionalProperties: { type: "string" },
        description: "Role, relation, anything else.",
      },
    },
    ["name"],
  ),
  def(
    "remove_character",
    "Remove a person from the tracker because they left the scene or stopped mattering. Their dossier stays.",
    { character: { type: "string" } },
    ["character"],
  ),
];

const NOTES_TOOLS: LLMToolDefinition[] = [
  def(
    "note_character",
    `Record how a person is changing: a shift in how they see someone, a new habit, a goal, a secret learned, a wound, a promise, a lesson. One dated line goes into their dossier in ${REAGENT_CHARACTER_NOTES_DIR}/. Works for anyone, tracked or not. Read the dossier before writing someone who has one.`,
    {
      character: { type: "string" },
      kind: {
        type: "string",
        enum: ["development", "relationship", "goal", "secret", "habit", "history", "change"],
      },
      entry: { type: "string", description: "One or two sentences, concrete." },
    },
    ["character", "entry"],
  ),
  def("read_character_notes", "Read a person's dossier, or list all dossiers when no character is given.", {
    character: { type: "string" },
  }),
];

const SIMULATION_TOOLS: LLMToolDefinition[] = [
  def(
    "set_scene",
    "Move the scene in the World State tracker: date, time, location, weather, felt temperature. Call it whenever time passes or the scene moves, even by minutes. `event` adds one line to the recent-events list. The user sees and can edit these fields; a locked field keeps the user's value.",
    {
      date: { type: "string" },
      time: { type: "string" },
      location: { type: "string" },
      weather: { type: "string" },
      temperature: { type: "string" },
      event: { type: "string", description: "One concrete thing that just happened, worth remembering." },
    },
  ),
  def(
    "resolve_chance",
    "Let chance decide whether something uncertain works out, instead of deciding it yourself. Give your honest odds of success (0-100) for the attempt as the world would see it; play the result straight. Use it for attempts, luck, timing, whether someone is home, whether the bus is late.",
    {
      action: { type: "string", description: "What is being attempted or what might happen." },
      odds: { type: "integer", description: "Chance of success, 0-100." },
    },
    ["action", "odds"],
  ),
  def(
    "pick_random",
    "Pick one option at random when several things could plausibly happen and none should be chosen for drama.",
    { options: { type: "array", items: { type: "string" }, description: "Two or more options." } },
    ["options"],
  ),
  def(
    "add_thread",
    "Open a loose thread: something that will come due later whether or not anyone is paying attention (a shift that ends, a bill, a promise, an unanswered message, someone on their way). Open threads are shown to you every reply until resolved.",
    {
      what: { type: "string" },
      when: { type: "string", description: "When or on what condition it comes due." },
      who: { type: "string", description: "Who it belongs to." },
      stakes: { type: "string", description: "What happens if it is ignored." },
    },
    ["what"],
  ),
  def(
    "resolve_thread",
    "Close a loose thread once it came due, with what actually happened. Resolve it even when the outcome is mundane or someone dropped the ball.",
    { id: { type: "string" }, outcome: { type: "string" } },
    ["id", "outcome"],
  ),
  def(
    "set_whereabouts",
    "Record where someone who is not in the scene is and what they are doing, so people keep living off-screen and can turn up, call, or be busy. Set clear to true when they are back in the scene or no longer worth tracking.",
    {
      character: { type: "string" },
      where: { type: "string" },
      doing: { type: "string" },
      until: { type: "string", description: "Until when, or what ends it." },
      clear: { type: "boolean" },
    },
    ["character"],
  ),
];

const LOREBOOK_TOOLS: LLMToolDefinition[] = [
  def(
    "lookup_lorebook",
    "Search the lorebooks active in this chat for entries about a topic.",
    { query: { type: "string" } },
    ["query"],
  ),
  def(
    "write_lorebook_entry",
    "Create or update an entry in this chat's own lorebook so a fact is injected whenever its keywords come up later.",
    {
      name: { type: "string", description: "Entry title; an existing entry with this name is updated." },
      content: { type: "string" },
      keys: { type: "array", items: { type: "string" }, description: "Trigger keywords." },
      mode: { type: "string", enum: ["replace", "append"] },
    },
    ["name", "content", "keys"],
  ),
];

const WEB_TOOLS: LLMToolDefinition[] = [
  def(
    "web_search",
    "Search the web. `web` finds pages; `images` finds pictures; `danbooru` and `e621` find posts by the site's own tags and return each post's tags (the vocabulary tag-trained image models know); `danbooru_tags` and `e621_tags` look a tag up and say how many posts carry it. Picture results come with one numbered sheet of thumbnails you can see.",
    {
      query: { type: "string", description: "Words to search for; for danbooru and e621, tags joined by spaces." },
      kind: { type: "string", enum: ["web", "images", "danbooru", "e621", "danbooru_tags", "e621_tags"] },
      limit: { type: "integer" },
      safe: {
        type: "string",
        enum: ["off", "moderate", "strict"],
        description: "web and images only. Default moderate.",
      },
    },
    ["query"],
  ),
  def(
    "fetch_url",
    "Open a web address. A page comes back as text with its links and pictures kept as [label](address) and ![alt](address), so you can follow them; pages that need a real browser are opened in one. A picture's address saves the picture into the workspace (web/) and shows it to you; that path then works as a reference or source for the image tools.",
    {
      url: { type: "string" },
      max_chars: { type: "integer", description: "Default 12000." },
      offset: { type: "integer", description: "Continue a long page from this character." },
      screenshot: { type: "boolean", description: "Also look at the page as a browser shows it." },
      browser: { type: "boolean", description: "Open it in the browser even if a plain request would answer." },
    },
    ["url"],
  ),
];

const SHELL_TOOLS: LLMToolDefinition[] = [
  def(
    "run_command",
    "Run a shell command on this machine and get its output. The working directory defaults to your workspace. Depending on the chat's policy the command may wait for the user's approval or be refused.",
    {
      command: { type: "string" },
      cwd: { type: "string", description: "Working directory, relative to the workspace or absolute." },
      reason: { type: "string", description: "One line on why, shown to the user when approval is needed." },
    },
    ["command"],
  ),
];

const MINDS_TOOLS: LLMToolDefinition[] = [
  def(
    "learn",
    "Record one thing a person now knows, was told, or has concluded. Nobody reacts to anything that is not in their ledger, so record what each person actually witnessed or heard, and mark guesses that happen to be false with wrong=true.",
    {
      character: { type: "string" },
      fact: { type: "string" },
      source: { type: "string", description: "saw it / told by X / overheard / guessed." },
      secret: { type: "boolean", description: "They keep it from others." },
      wrong: { type: "boolean", description: "They believe it and it is not true." },
    },
    ["character", "fact"],
  ),
  def(
    "knows",
    "What a person knows about something: their ledger first, then the chat itself, since everything they were present for they know. Check before letting someone react to, mention or act on a fact. Without `about`, their whole ledger.",
    { character: { type: "string" }, about: { type: "string", description: "Words to look for." } },
    ["character"],
  ),
  def(
    "forget",
    "Remove a ledger entry by id (they never knew it, or you recorded it wrongly).",
    {
      character: { type: "string" },
      id: { type: "string" },
    },
    ["character", "id"],
  ),
  def(
    "set_objective",
    "Set what a person wants right now, what is in the way, and the tactic they are using. Replaces their current objective outright; a want can change any time. Every line a person speaks is a tactic in pursuit of a want.",
    {
      character: { type: "string" },
      want: { type: "string" },
      obstacle: { type: "string" },
      tactic: { type: "string", description: "How they are going about it right now." },
    },
    ["character", "want"],
  ),
  def(
    "tactic_result",
    "The current tactic visibly worked or failed. A failed tactic is dropped (kept in `tried`); give the next one or leave the person without a plan for a while. A tactic runs until this says it ended.",
    {
      character: { type: "string" },
      result: { type: "string", enum: ["worked", "failed"] },
      next_tactic: { type: "string" },
    },
    ["character", "result"],
  ),
  def(
    "drop_objective",
    "The person no longer wants this (got it, gave up, or something bigger came up).",
    {
      character: { type: "string" },
      why: { type: "string" },
    },
    ["character"],
  ),
  def(
    "set_status",
    "How a person is playing their standing toward someone in this exchange: high (takes space, holds eye contact, interrupts, decides), low (yields, apologises, fills silence, asks), or equal. Status shifts line by line and is not the same as rank.",
    {
      character: { type: "string" },
      toward: { type: "string", description: "The other person." },
      level: { type: "string", enum: ["high", "low", "equal"] },
      note: { type: "string", description: "What it looks like right now." },
    },
    ["character", "toward", "level"],
  ),
];

/** What an event touches in a person. The same good turn is gratitude, warmth or pride depending on this. */
export const APPRAISAL_STAKES = ["goal", "bond", "standing", "safety", "taste", "play"] as const;
export type AppraisalStake = (typeof APPRAISAL_STAKES)[number];

const AFFECT_TOOLS: LLMToolDefinition[] = [
  def(
    "appraise",
    "Let an event decide a person's emotion instead of choosing one. Give what the event touches in them, how it bears on that, who caused it and whether on purpose, whether they saw it coming and how much they can do about it; the tool returns the emotion, its strength, how much of it reaches the surface this time (drawn; often none) and this person's own way of carrying it, and sets their mood. The emotion then fades with the scene clock. Answer each field for this event as it is; the same answers every time give the same emotion every time.",
    {
      character: { type: "string" },
      event: { type: "string", description: "What just happened, concretely." },
      about: {
        type: "string",
        enum: [...APPRAISAL_STAKES],
        description:
          "What it touches in them. goal: something they are trying to get done or have happen. bond: how close they are to the person involved. standing: how they are seen, by others or by themselves. safety: body, home, money, someone they protect. taste: something they simply like or dislike. play: a joke, a game, teasing.",
      },
      impact: {
        type: "integer",
        description: "-5 (ruins it for them) to 5 (gives them what they want there). 0 = beside the point.",
      },
      agency: { type: "string", enum: ["self", "other", "nobody"], description: "Who brought it about." },
      meant: {
        type: "boolean",
        description:
          "Whoever brought it about did it on purpose, for or against this person. False for something that merely happened near them or landed on them.",
      },
      expected: { type: "boolean", description: "They saw it coming." },
      control: { type: "integer", description: "0-100: how much they can still do about it." },
      prospect: { type: "boolean", description: "True when it has not happened yet and only might." },
    },
    ["character", "event", "about", "impact", "agency"],
  ),
  def("mood_check", "A person's current emotion as it has faded by now, or everyone's when no character is given.", {
    character: { type: "string" },
  }),
  def(
    "set_manner",
    "Correct a person's own way of carrying a kind of feeling. Each person's ways were drawn for them the first time they were needed; change a line only where their card, their dossier or the user plainly says they are otherwise. Describe behaviour, never a line of speech. Without any field, returns their ways as they stand.",
    {
      character: { type: "string" },
      uneasy: { type: "string", description: "How they carry shame, fear, worry, embarrassment." },
      cross: { type: "string", description: "How they carry anger, annoyance, resentment." },
      low: { type: "string", description: "How they carry sadness, hurt, disappointment." },
      glad: { type: "string", description: "How they carry affection, joy, relief, pride." },
      talk: { type: "string", description: "A habit of speech that is theirs." },
    },
    ["character"],
  ),
];

const SPEECH_TOOLS: LLMToolDefinition[] = [
  def(
    "set_voice",
    "Record how a person talks, as a budget you follow: register, sentence length, what they never say out loud, how often a line comes out rough. Only include fields that changed.",
    {
      character: { type: "string" },
      register: { type: "string", description: "e.g. flat, clipped, formal, warm, sarcastic." },
      sentences: { type: "string", description: "Their length and build." },
      fillers: {
        type: "string",
        description:
          "Stock words that are theirs and nobody else's in this chat, if they have any. Leave it out rather than reach for the common ones.",
      },
      avoids: { type: "string", description: "What they will not say out loud." },
      disfluency: {
        type: "number",
        description: "0-1: share of lines that come out rough. turn_shape draws the form each time; it is never dots.",
      },
      quirks: { type: "string" },
    },
    ["character"],
  ),
  def(
    "turn_shape",
    "Before a line, draw the shape of this person's next turn: answer, minimal, counter-question, deflect, silence, backchannel, interrupt, change subject, or pursue their tactic. Weighted by their mood, their status toward the listener and whether they have a plan. When their voice has a share of rough lines, it also draws whether this one is rough and in what form. Take the shape as drawn; people often do not answer.",
    { character: { type: "string" }, addressing: { type: "string", description: "Who they are talking to." } },
    ["character"],
  ),
  def(
    "mean_vs_say",
    "Record the gap between what a person means and what they will say. Only the said part goes into the reply; the meaning stays in the ledger and in how they say it.",
    { character: { type: "string" }, means: { type: "string" }, says: { type: "string" } },
    ["character", "means", "says"],
  ),
];

const VARIETY_TOOLS: LLMToolDefinition[] = [
  def(
    "consider",
    "State what could come next as a spread, instead of walking to the likeliest thing. Give four to six continuations of this moment that differ in kind (another intention, another subject, another outcome, another sort of person), each with your honest probability. Wording is not a difference. Include what they would do on an off day, what they would do if the thing on their mind were something other than this conversation, and at least one you rate unlikely and still true to them; leave out whatever contradicts what is established. One is drawn, with the unlikely ones given a fair chance, and that is what happens: write from it without steering back to your favourite.",
    {
      moment: { type: "string", description: "What is being decided: who it is and the point they are at." },
      options: {
        type: "array",
        description: "Four to six continuations, different in kind.",
        items: {
          type: "object",
          properties: {
            what: {
              type: "string",
              description: "What happens, in a clause. An action or a turn, never a finished line.",
            },
            probability: { type: "number", description: "Your estimate, 0-1." },
          },
          required: ["what", "probability"],
        },
      },
    },
    ["moment", "options"],
  ),
];

const AMBIENT_TOOLS: LLMToolDefinition[] = [
  def(
    "scene_pressure",
    "Draw whether anything happens in the next stretch at all. Most of the time nothing does and the answer is maintenance (a habit, a chore, a wait). Sometimes a small friction, rarely an interruption from a thread coming due, someone off-screen, or the weather. Take the draw as it falls.",
    {},
  ),
];

const ASK_TOOLS: LLMToolDefinition[] = [
  def(
    "ask_user",
    "Ask the user a question and wait for the answer before going on: what they meant, which reading of an earlier message is right, what they intend. Offer options when there are natural ones; they can always write their own. Ask while reasoning, as many times as needed, never inside the reply. The answer comes back as the result.",
    {
      question: { type: "string" },
      options: { type: "array", items: { type: "string" }, description: "Two to six short answers to pick from." },
      context: { type: "string", description: "The message or detail the question is about, quoted briefly." },
    },
    ["question"],
  ),
];

const NOODLE_WHO = {
  character: {
    type: "string",
    description: "Which of this chat's characters acts. Optional when only one is speaking.",
  },
};
const NOODLE_POST_ID = { type: "string", description: "Post id from noodle_feed or noodle_profile." };

const NOODLE_TOOLS: LLMToolDefinition[] = [
  def(
    "noodle_feed",
    "Read the newest posts on Noodle, the social network the characters and the user share: who posted what, when, and how it is going (likes, replies, polls). Use it to see what the people in this chat would have seen on their own feed. Only reads.",
    {
      limit: { type: "integer", description: "How many posts (default 12, max 30)." },
      author: { type: "string", description: "Only posts by this display name or @handle." },
    },
  ),
  def(
    "read_noodle_post",
    "Read one Noodle post in full with every reply under it (reply ids included, to answer a particular comment) and, for a poll, its options.",
    { post: NOODLE_POST_ID },
    ["post"],
  ),
  def(
    "noodle_profile",
    "Look at someone's Noodle profile: bio, location, who they follow, who follows them and their latest posts. Without `who`, the acting character's own.",
    { ...NOODLE_WHO, who: { type: "string", description: "Display name or @handle of anyone on Noodle." } },
  ),
  def(
    "noodle_notifications",
    "What has happened around a character on Noodle lately: replies, likes, reposts, votes and mentions of their posts and comments, newest first. What they would see when they open the app.",
    NOODLE_WHO,
  ),
  def(
    "noodle_post",
    `Post on Noodle as one of this chat's characters, in their own voice, once they would actually do it: short and ordinary, the way people post, not a statement about the scene. May carry a picture, a poll, or quote another post. It goes out when this reply is saved. The character must have a Noodle account (the user invites them there). At most ${REAGENT_NOODLE_LIMITS.post} per reply. Never post as the user.`,
    {
      ...NOODLE_WHO,
      content: { type: "string", description: "The post text; @handle mentions work." },
      image: {
        type: "string",
        description:
          "A picture to attach: the path of a draft from generate_image or any image in your workspace. Noodle takes pictures only, no video.",
      },
      poll: {
        type: "object",
        description: "A poll under the post: a question and two to four different options.",
        properties: {
          question: { type: "string" },
          options: { type: "array", items: { type: "string" }, description: "Two to four options." },
        },
        required: ["question", "options"],
      },
      quote: { ...NOODLE_POST_ID, description: "Post id to quote." },
    },
    ["content"],
  ),
  def(
    "noodle_reply",
    `Comment on a Noodle post as one of this chat's characters, or answer one of its comments. May carry a picture. Goes out when this reply is saved. At most ${REAGENT_NOODLE_LIMITS.reply} per reply; most replies have none.`,
    {
      ...NOODLE_WHO,
      post: NOODLE_POST_ID,
      content: { type: "string" },
      reply_to: { type: "string", description: "Comment id to answer." },
      image: { type: "string", description: "Path of a picture in your workspace to attach." },
    },
    ["post", "content"],
  ),
  def(
    "noodle_like",
    `Like a Noodle post as one of this chat's characters. At most ${REAGENT_NOODLE_LIMITS.like} per reply.`,
    { ...NOODLE_WHO, post: NOODLE_POST_ID },
    ["post"],
  ),
  def(
    "noodle_repost",
    `Repost someone's Noodle post onto the character's own timeline. At most ${REAGENT_NOODLE_LIMITS.repost} per reply.`,
    { ...NOODLE_WHO, post: NOODLE_POST_ID },
    ["post"],
  ),
  def(
    "noodle_vote",
    `Vote in a poll on a Noodle post as one of this chat's characters; one vote per poll. At most ${REAGENT_NOODLE_LIMITS.vote} per reply.`,
    {
      ...NOODLE_WHO,
      post: NOODLE_POST_ID,
      option: { type: "string", description: "The option's number or its text, as read_noodle_post shows it." },
    },
    ["post", "option"],
  ),
  def(
    "noodle_follow",
    `Follow someone on Noodle, or stop following them, as one of this chat's characters. Anyone can be followed, the user included. At most ${REAGENT_NOODLE_LIMITS.follow} per reply.`,
    {
      ...NOODLE_WHO,
      who: { type: "string", description: "Display name or @handle." },
      follow: { type: "boolean", description: "False to unfollow. Default true." },
    },
    ["who"],
  ),
  def(
    "noodle_edit",
    "Edit the character's own post or comment on Noodle. Give a post id, or a comment id (with its post id). Not undone by regenerating the reply.",
    {
      ...NOODLE_WHO,
      post: NOODLE_POST_ID,
      comment: { type: "string", description: "Comment id, to edit a comment instead of the post." },
      content: { type: "string", description: "The new text." },
    },
    ["content"],
  ),
  def(
    "noodle_delete",
    "Delete the character's own post or comment on Noodle, or take back a like or repost they gave. Not undone by regenerating the reply.",
    {
      ...NOODLE_WHO,
      post: NOODLE_POST_ID,
      comment: { type: "string", description: "Comment id, to delete a comment instead of a post." },
      undo: {
        type: "string",
        enum: ["like", "repost"],
        description: "Take back their like or repost of `post` instead of deleting anything.",
      },
    },
  ),
  def(
    "noodle_set_profile",
    "Change the character's own Noodle bio or location, as they would in their profile settings. Not undone by regenerating the reply.",
    { ...NOODLE_WHO, bio: { type: "string", description: "Up to 500 characters." }, location: { type: "string" } },
  ),
];

const IMAGE_SOURCE_HELP =
  "`avatar:<name>` (a character's or tracked person's picture), `persona` (the user's), `gallery:<id>` (a picture in this chat), or the path of a draft or any image in the workspace";

const IMAGES_TOOLS: LLMToolDefinition[] = [
  def(
    "image_guide",
    "How to draw with the connected image model: which connections exist, the prompt vocabulary the model wants (Danbooru tags, e621 tags or plain prose), emphasis syntax, per-person prompts, reference pictures, sizes and sampler settings. Read it once before the first picture; `topic` returns one section.",
    {
      connection: { type: "string", description: "Image connection name; default is the chat's own." },
      topic: { type: "string", enum: ["overview", "prompt", "characters", "references", "settings"] },
    },
  ),
  def(
    "generate_image",
    "Draw a draft picture. Only you see it: it comes back attached so you can look at it, redraw until it matches the scene, and send_image the one that does. Write the prompt in the vocabulary image_guide gives for the connection.",
    {
      prompt: {
        type: "string",
        description:
          "The whole picture as the moment has it: who, pose and action, framing and angle, place, light. With `characters`: count, place, light, framing, style. Your own tags only; presets are added for you.",
      },
      negative_prompt: { type: "string", description: "What this picture must not have, on top of the preset." },
      quality_tags: {
        type: "boolean",
        description: "NovelAI: append the model's quality-tag preset to the prompt (default true).",
      },
      negative_preset: {
        type: "string",
        enum: ["heavy", "light", "human", "furry", "none"],
        description:
          "NovelAI: the Undesired Content preset placed before your negative prompt (default heavy; human for people, furry with fur dataset).",
      },
      connection: { type: "string", description: "Image connection name; default is the chat's own." },
      aspect: { type: "string", enum: ["portrait", "landscape", "square"] },
      width: { type: "integer" },
      height: { type: "integer" },
      characters: {
        type: "array",
        description: "One entry per person in the picture, each with their own prompt.",
        items: {
          type: "object",
          properties: {
            name: { type: "string" },
            prompt: { type: "string", description: "This person only: looks, clothes, expression, pose, action." },
            negative_prompt: { type: "string" },
            position: { type: "string", description: "Grid cell A1-E5 (A-E left to right, 1-5 top to bottom)." },
          },
          required: ["prompt"],
        },
      },
      references: {
        type: "array",
        description:
          "Pictures to take a person's design or an art style from, for a completely new picture. Not image-to-image: nothing of the reference's composition or pose is kept; those come from the prompt.",
        items: {
          type: "object",
          properties: {
            source: { type: "string", description: IMAGE_SOURCE_HELP },
            kind: {
              type: "string",
              enum: ["character", "style", "character&style", "outfit"],
              description:
                "`outfit` takes only the clothes and puts them on whoever the prompt describes (NovelAI V5).",
            },
            same_outfit: {
              type: "boolean",
              description:
                "NovelAI V5, character kinds: true keeps the clothes the reference wears, false lets the prompt dress them.",
            },
            strength: {
              type: "number",
              description:
                "How much of the design or style carries over (not how much of the picture is kept): 0-1, up to 5 on NovelAI V5.",
            },
            fidelity: { type: "number", description: "0-1, how literally small details are held." },
          },
          required: ["source"],
        },
      },
      base_image: {
        type: "object",
        description:
          "Image-to-image: draw over this exact picture, such as a draft that is nearly right. Not for carrying a person into a new scene; that is `references`.",
        properties: {
          source: { type: "string", description: IMAGE_SOURCE_HELP },
          strength: { type: "number", description: "0-1, how far it may move away from the original." },
          noise: { type: "number", description: "0-1, extra detail (NovelAI)." },
        },
        required: ["source"],
      },
      seed: { type: "integer", description: "Reuse a draft's seed to repair a detail of the same picture." },
      steps: { type: "integer" },
      guidance: { type: "number", description: "Prompt guidance / CFG scale." },
      guidance_rescale: { type: "number" },
      sampler: { type: "string" },
      scheduler: { type: "string", description: "Noise schedule." },
    },
    ["prompt"],
  ),
  def(
    "view_image",
    "Look at a picture before drawing from it: a character's avatar, the user's persona picture, a gallery picture or an image file. It is attached to this turn as an input.",
    { source: { type: "string", description: IMAGE_SOURCE_HELP } },
    ["source"],
  ),
  def(
    "list_images",
    "List the pictures you can use: your drafts with their prompts and seeds, this chat's gallery, and whose avatars exist.",
    {},
  ),
  def(
    "send_image",
    "Attach a picture to this reply: a draft, or any image file. Nothing you draw or make reaches the user without it.",
    {
      image: {
        type: "string",
        description:
          "The draft path generate_image returned, or the path of any image file: one in your workspace, such as a page you put together, or an absolute path.",
      },
    },
    ["image"],
  ),
];

const FAMILY_TOOLS: Record<ReagentToolFamily, LLMToolDefinition[]> = {
  files: FILE_TOOLS,
  memory: MEMORY_TOOLS,
  recall: RECALL_TOOLS,
  status: STATUS_TOOLS,
  roster: ROSTER_TOOLS,
  notes: NOTES_TOOLS,
  simulation: SIMULATION_TOOLS,
  minds: MINDS_TOOLS,
  affect: AFFECT_TOOLS,
  speech: SPEECH_TOOLS,
  ambient: AMBIENT_TOOLS,
  variety: VARIETY_TOOLS,
  ask: ASK_TOOLS,
  lorebook: LOREBOOK_TOOLS,
  web: WEB_TOOLS,
  shell: SHELL_TOOLS,
  noodle: NOODLE_TOOLS,
  chaster: CHASTER_TOOLS,
  images: IMAGES_TOOLS,
};

export function reagentToolDefinitions(settings: ReagentSettings): LLMToolDefinition[] {
  if (!settings.enabled) return [];
  const defs: LLMToolDefinition[] = [];
  for (const [family, tools] of Object.entries(FAMILY_TOOLS) as Array<[ReagentToolFamily, LLMToolDefinition[]]>) {
    if (settings.tools[family]) defs.push(...tools);
  }
  return defs;
}

export function isReagentToolName(name: string) {
  return Object.values(FAMILY_TOOLS).some((tools) => tools.some((tool) => tool.function.name === name));
}

// ── Appraisal ──

export interface AppraisalInput {
  impact: number;
  agency: "self" | "other" | "nobody";
  expected: boolean;
  control: number;
  /** A call that names none is about a goal. */
  about?: AppraisalStake;
  /** Whoever caused it did it on purpose, for or against this person. */
  meant?: boolean;
  /** It has not happened yet and only might. */
  prospect?: boolean;
}

/** How a feeling bends the shape of a person's next line (drawTurnShape). */
type TurnPull = "hot" | "guarded" | "low" | "warm" | "curious";

const PULL_MANNER: Partial<Record<TurnPull, ReagentMannerKind>> = {
  hot: "cross",
  guarded: "uneasy",
  low: "low",
  warm: "glad",
};

/**
 * Every emotion the rules return: what it pushes a person to do when they have no way of their own
 * yet, its pull on their next line, and which of their own ways carries it when the pull does not say.
 */
const EMOTIONS: Record<string, { tendency: string; pull?: TurnPull; manner?: ReagentMannerKind }> = {
  anger: { tendency: "confront, or withhold and go cold", pull: "hot" },
  annoyance: { tendency: "sigh, get short, let it show", pull: "hot" },
  frustration: { tendency: "push harder, snap at the nearest person", pull: "hot" },
  resentment: { tendency: "comply on the surface, keep score", manner: "cross" },
  disgust: { tendency: "recoil, cut it short, keep a distance", manner: "cross" },
  guilt: { tendency: "repair, over-explain, offer things", manner: "uneasy" },
  shame: { tendency: "hide, deflect, get small", pull: "guarded" },
  humiliation: { tendency: "burn, leave, replay it later", pull: "guarded" },
  embarrassment: { tendency: "laugh it off, change the subject, avoid their eyes", pull: "guarded" },
  bashfulness: { tendency: "go red, wave it off, come back to it later", pull: "guarded" },
  fear: { tendency: "avoid, freeze, check the exits", pull: "guarded" },
  worry: { tendency: "hover, ask twice, prepare for the worst", pull: "guarded" },
  dread: { tendency: "stall, put it off, go still", pull: "guarded" },
  sadness: { tendency: "withdraw, go quiet, do less", pull: "low" },
  hurt: { tendency: "pull back, go quiet, watch whether they notice", pull: "low" },
  longing: { tendency: "drift toward them, reread, look at the door", pull: "low" },
  regret: { tendency: "replay it, wish it undone, go quiet", pull: "low" },
  disappointment: { tendency: "deflate, ask for less, say it is fine", pull: "low" },
  resignation: { tendency: "go through the motions", pull: "low" },
  boredom: { tendency: "drift, fidget, look for something else" },
  gratitude: { tendency: "soften, move closer, owe something", pull: "warm" },
  affection: { tendency: "move closer, linger, find small reasons to stay", pull: "warm" },
  warmth: { tendency: "ease, tease gently, stay a little longer", pull: "warm" },
  joy: { tendency: "brighten, talk faster, want to share it", pull: "warm" },
  delight: { tendency: "light up, reach for more of it", pull: "warm" },
  amusement: { tendency: "grin, tease, keep the joke going", pull: "warm" },
  satisfaction: { tendency: "ease off, savour it, look to the next thing", pull: "warm" },
  relief: { tendency: "loosen, laugh too easily, let things slide", pull: "warm" },
  contentment: { tendency: "settle in, stop checking the time", pull: "warm" },
  eagerness: { tendency: "hurry, prepare, get ahead of it", pull: "warm" },
  hope: { tendency: "lean in, plan aloud, look for signs", pull: "warm" },
  pride: { tendency: "take up room, say more than needed", manner: "glad" },
  surprise: { tendency: "stall, ask again, re-read the room", pull: "curious" },
  interest: { tendency: "approach, ask, watch", pull: "curious" },
  indifference: { tendency: "carry on with what they were doing" },
};

type AppraisalFacts = {
  about: AppraisalStake;
  agency: AppraisalInput["agency"];
  /** Someone else did it on purpose. */
  meant: boolean;
  unexpected: boolean;
  /** They can still do something about it. */
  able: boolean;
  /** 1-5 */
  size: number;
};

function welcomeEmotion({ about, agency, meant, unexpected, size }: AppraisalFacts): string {
  switch (about) {
    case "bond":
      if (size <= 2) return "warmth";
      return unexpected && size >= 4 ? "joy" : "affection";
    case "standing":
      return meant && unexpected ? "bashfulness" : "pride";
    case "safety":
      return meant ? "gratitude" : "relief";
    case "taste":
      if (!unexpected) return "contentment";
      return size <= 2 ? "interest" : "delight";
    case "play":
      return "amusement";
    default:
      // Gratitude is for what someone did for them on purpose, not for everything that goes well near another person.
      if (meant) return "gratitude";
      if (agency === "self") return size >= 4 ? "pride" : "satisfaction";
      if (unexpected) return "joy";
      return agency === "nobody" ? "contentment" : "satisfaction";
  }
}

function unwelcomeEmotion({ about, agency, meant, unexpected, able, size }: AppraisalFacts): string {
  switch (about) {
    case "bond":
      if (agency === "self") return able ? "guilt" : "regret";
      if (agency === "other") return meant && able ? "anger" : "hurt";
      return unexpected ? "sadness" : "longing";
    case "standing":
      if (meant) return able ? "anger" : "humiliation";
      return size <= 2 || agency === "other" ? "embarrassment" : "shame";
    case "safety":
      if (meant && able) return "anger";
      if (agency === "self" && able) return "frustration";
      return able ? "worry" : "fear";
    case "taste":
      if (size >= 3) return "disgust";
      return unexpected ? "annoyance" : "boredom";
    case "play":
      if (agency === "self") return "embarrassment";
      if (agency === "nobody") return "boredom";
      return meant && size >= 3 ? "hurt" : "annoyance";
    default:
      if (agency === "self") return able ? "frustration" : "regret";
      if (agency === "other") {
        if (meant) return able ? "anger" : "resentment";
        return able ? "annoyance" : "disappointment";
      }
      if (able) return "frustration";
      if (size >= 4) return "sadness";
      return unexpected ? "disappointment" : "resignation";
  }
}

/**
 * OCC-style rules: what the event touches, how it bears on it, who caused it and whether they meant to,
 * expectedness and coping decide the emotion, not the plot.
 */
export function appraiseEvent(input: AppraisalInput): {
  emotion: string;
  intensity: number;
  valence: number;
  tendency: string;
} {
  const impact = Math.max(-5, Math.min(5, Math.round(input.impact)));
  const control = Math.max(0, Math.min(100, Math.round(input.control)));
  const unexpected = !input.expected;
  const facts: AppraisalFacts = {
    about: input.about ?? "goal",
    agency: input.agency,
    meant: input.agency === "other" && input.meant === true,
    unexpected,
    able: control >= 50,
    size: Math.abs(impact),
  };
  let emotion: string;
  if (impact === 0) emotion = unexpected ? "surprise" : "indifference";
  else if (input.prospect) {
    if (impact > 0) emotion = facts.able ? "eagerness" : "hope";
    else emotion = facts.able ? "worry" : facts.about === "safety" ? "fear" : "dread";
  } else emotion = impact > 0 ? welcomeEmotion(facts) : unwelcomeEmotion(facts);
  const { tendency } = EMOTIONS[emotion]!;
  if (emotion === "indifference") return { emotion, intensity: 0, valence: 0, tendency };
  const base = impact === 0 ? 25 : Math.abs(impact) * 18;
  const intensity = Math.min(100, Math.round(base * (unexpected ? 1.25 : 1)));
  const valence = impact === 0 ? 0 : Math.max(-1, Math.min(1, impact / 5));
  return { emotion, intensity, valence, tendency };
}

/** Which of a person's own ways carries this emotion; none for the ones that are only attention. */
export function mannerKindFor(emotion: string): ReagentMannerKind | undefined {
  const entry = EMOTIONS[emotion];
  return entry?.manner ?? (entry?.pull ? PULL_MANNER[entry.pull] : undefined);
}

/** The words a mood shows as while it has not yet settled: fresh, fading, and a trace. */
function liveMoodWords(emotion: string): string[] {
  return [emotion, `${emotion}, fading`, `trace of ${emotion}`];
}

function moodWord(mood: ReagentMood): string {
  if (mood.intensity >= 60) return mood.emotion;
  if (mood.intensity >= 25) return `${mood.emotion}, fading`;
  if (mood.intensity >= 10) return `trace of ${mood.emotion}`;
  return mood.valence < -0.2 ? "flat, sour undertone" : mood.valence > 0.2 ? "settled, warm undertone" : "settled";
}

const TURN_SHAPES = [
  "answer",
  "minimal answer",
  "counter-question",
  "deflect",
  "silence",
  "backchannel",
  "interrupt",
  "change subject",
  "pursue tactic",
] as const;

/** Weighted draw of a turn's shape from mood, status toward the listener and whether there is a plan. */
export function drawTurnShape(
  input: { mood?: ReagentMood | null; status?: "high" | "low" | "equal" | null; hasTactic: boolean },
  roll: (max: number) => number,
): (typeof TURN_SHAPES)[number] {
  const w: Record<(typeof TURN_SHAPES)[number], number> = {
    answer: 28,
    "minimal answer": 18,
    "counter-question": 12,
    deflect: 8,
    silence: 7,
    backchannel: 7,
    interrupt: 4,
    "change subject": 4,
    "pursue tactic": input.hasTactic ? 22 : 0,
  };
  const pull = input.mood && input.mood.intensity >= 25 ? EMOTIONS[input.mood.emotion]?.pull : undefined;
  if (pull === "hot") ((w.interrupt += 10), (w.deflect += 4), (w.answer -= 8));
  if (pull === "guarded") ((w["minimal answer"] += 10), (w.silence += 8), (w.answer -= 8));
  if (pull === "low") ((w.silence += 8), (w["minimal answer"] += 6), (w.answer -= 6));
  if (pull === "warm") ((w.answer += 6), (w.backchannel += 4));
  if (pull === "curious") w["counter-question"] += 10;
  if (input.status === "low")
    ((w.backchannel += 6), (w["minimal answer"] += 6), (w.interrupt = Math.max(0, w.interrupt - 3)));
  if (input.status === "high") ((w.interrupt += 6), (w.deflect += 4), (w["change subject"] += 4), (w.backchannel -= 4));
  const entries = TURN_SHAPES.map((shape) => [shape, Math.max(0, w[shape])] as const);
  const total = entries.reduce((sum, [, weight]) => sum + weight, 0);
  let pick = roll(Math.max(1, total));
  for (const [shape, weight] of entries) {
    if (pick < weight) return shape;
    pick -= weight;
  }
  return "answer";
}

const TURN_SHAPE_NOTES: Record<(typeof TURN_SHAPES)[number], string> = {
  answer: "They answer what was asked, in their own words and length.",
  "minimal answer": "A word or two, or a nod. Nothing more unless pressed.",
  "counter-question": "They answer with a question of their own.",
  deflect: "They respond to something else in what was said, or to the room.",
  silence: "They do not answer. Something physical instead, or nothing.",
  backchannel: "An acknowledgement only, in whatever form is theirs. The floor stays with the other person.",
  interrupt: "They start before the other person finishes.",
  "change subject": "They move to what they wanted to talk about.",
  "pursue tactic": "This line is their current tactic in action, whatever was asked.",
};

/** What of a live feeling is on the surface: the drawn level, and the person's own way when it shows. */
function moodSurface(mood: ReagentMood): string {
  if (mood.shows === "nothing") return "kept in, nothing of it shows";
  if (mood.shows === "leaks") return "kept in but for one small leak";
  if (mood.shows === "takes over") return `has taken over; their way: ${mood.tendency}`;
  if (mood.shows === "shows") return `shows; their way: ${mood.tendency}`;
  return `pulls to ${mood.tendency}`;
}

function voiceSummary(voice: ReagentVoice): string {
  const parts = [
    voice.register,
    voice.sentences,
    voice.fillers ? `fillers: ${voice.fillers}` : "",
    voice.avoids ? `never says: ${voice.avoids}` : "",
    typeof voice.disfluency === "number"
      ? `${Math.round(voice.disfluency * 100)}% of lines come out rough (turn_shape draws how)`
      : "",
    voice.quirks,
  ].filter((part): part is string => !!part && part.trim().length > 0);
  return parts.join(", ");
}

/** The status bars as pressures on behaviour, never as numbers to state. */
function barPressures(row: PresentCharacter): string[] {
  const out: string[] = [];
  for (const stat of row.stats ?? []) {
    const name = stat.name.toLowerCase();
    const value = stat.value;
    if (name === "hunger" && value >= 65)
      out.push(value >= 85 ? "starving, cannot think past food" : "hungry, short with people");
    else if (name === "energy" && value <= 35)
      out.push(value <= 15 ? "running on empty, slow and blunt" : "tired, cutting corners");
    else if (name === "stress" && value >= 60)
      out.push(value >= 80 ? "wound tight, snaps or shuts down" : "on edge, little patience");
    else if (name === "happiness" && value <= 30) out.push("low, finds little funny");
    else if (name === "happiness" && value >= 80) out.push("buoyant, generous with time");
    else if (name === "horny" && value >= 65) out.push("wants closeness, reads things into touches");
    else if (name === "arousal" && value >= 60) out.push("body ahead of the conversation");
    else if (!["hunger", "energy", "stress", "happiness", "horny", "arousal"].includes(name)) {
      if (value >= 75) out.push(`high ${stat.name}`);
      else if (value <= 25) out.push(`low ${stat.name}`);
    }
  }
  return out;
}

const findKey = (record: Record<string, unknown>, name: string) =>
  Object.keys(record).find((key) => key.trim().toLowerCase() === name.trim().toLowerCase());

/** One line per person: everything that presses on their next line, and nothing phrased as a line. */
export function buildPeoplePressures(input: {
  settings: ReagentSettings;
  simulation: ReagentSimulationState;
  trackerCharacters: PresentCharacter[];
}): string[] {
  const sim = input.simulation;
  const names = new Set<string>(input.trackerCharacters.map((row) => row.name));
  for (const record of [sim.objectives, sim.moods, sim.status, sim.voices, sim.beliefs] as Record<string, unknown>[]) {
    for (const name of Object.keys(record))
      if (!findKey(Object.fromEntries([...names].map((n) => [n, 1])), name)) names.add(name);
  }
  const lines: string[] = [];
  for (const name of names) {
    const row = input.trackerCharacters.find((entry) => entry.name.trim().toLowerCase() === name.trim().toLowerCase());
    const parts: string[] = [];
    const objectiveKey = input.settings.tools.minds ? findKey(sim.objectives, name) : undefined;
    if (objectiveKey) {
      const objective = sim.objectives[objectiveKey]!;
      parts.push(
        `wants ${objective.want}${objective.obstacle ? ` (in the way: ${objective.obstacle})` : ""}${
          objective.tactic ? `; tactic: ${objective.tactic}` : "; no tactic right now"
        }${objective.tried?.length ? `; failed: ${objective.tried.slice(-2).join(", ")}` : ""}`,
      );
    }
    const statusKey = input.settings.tools.minds ? findKey(sim.status, name) : undefined;
    if (statusKey) {
      parts.push(
        sim.status[statusKey]!.map(
          (entry) => `plays ${entry.level} to ${entry.toward}${entry.note ? ` (${entry.note})` : ""}`,
        ).join(", "),
      );
    }
    const moodKey = input.settings.tools.affect ? findKey(sim.moods, name) : undefined;
    if (moodKey) {
      const mood = decayedReagentMood(sim.moods[moodKey]!, sim.tick);
      parts.push(
        `${moodWord(mood)}${mood.intensity >= 25 && mood.cause ? ` (over: ${mood.cause})` : ""}${mood.intensity >= 25 ? `; ${moodSurface(mood)}` : ""}`,
      );
    } else if (row?.mood) parts.push(row.mood);
    if (row) {
      const pressures = barPressures(row);
      if (pressures.length) parts.push(pressures.join(", "));
      const limbs = Object.entries(row.limbs ?? {}).filter(([, value]) => value.trim());
      if (limbs.length) parts.push(limbs.map(([limb, value]) => `${limb}: ${value}`).join(", "));
    }
    const voiceKey = input.settings.tools.speech ? findKey(sim.voices, name) : undefined;
    if (voiceKey) {
      const summary = voiceSummary(sim.voices[voiceKey]!);
      if (summary) parts.push(`voice: ${summary}`);
    }
    const mannerKey = input.settings.tools.speech ? findKey(sim.manners, name) : undefined;
    if (mannerKey && sim.manners[mannerKey]!.talk) parts.push(`talks: ${sim.manners[mannerKey]!.talk}`);
    const subtextKey = input.settings.tools.speech ? findKey(sim.subtext, name) : undefined;
    if (subtextKey)
      parts.push(`last meant "${sim.subtext[subtextKey]!.means}" but said "${sim.subtext[subtextKey]!.says}"`);
    const beliefKey = input.settings.tools.minds ? findKey(sim.beliefs, name) : undefined;
    if (beliefKey) {
      const list = sim.beliefs[beliefKey]!;
      const secrets = list.filter((entry) => entry.secret).length;
      const wrong = list.filter((entry) => entry.wrong).length;
      parts.push(
        `knows ${list.length} thing${list.length === 1 ? "" : "s"}${secrets ? `, ${secrets} secret` : ""}${wrong ? `, ${wrong} wrong` : ""}`,
      );
    }
    if (parts.length) lines.push(`- ${name}: ${parts.join(" · ")}`);
  }
  return lines;
}

// ── Prompt block ──

export function buildReagentPromptBlock(input: {
  settings: ReagentSettings;
  workspaceDir: string;
  memory: string;
  toolNames: string[];
  simulation?: ReagentSimulationState;
  /** Dossier file names under the notes folder. */
  characterNotes?: string[];
  trackerCharacters?: PresentCharacter[];
  /** The World State tracker's scene as the reply starts. */
  scene?: ReagentScene;
  /** Questions already asked in this chat, newest last. */
  questions?: ReagentQuestionRecord[];
  /** The writer's own latest replies as the model will see them, oldest first. */
  recentReplies?: string[];
  /** A regenerate: the versions of this reply that already exist, oldest first. */
  earlierVersions?: string[];
  /** The connected Chaster accounts and their locks right now, as prompt lines. */
  chasterNow?: string | null;
  /** Who answers in this reply. With `roll`, each gets a slant drawn for the reply. */
  speakers?: string[];
  roll?: Roll;
}): string {
  const lines: string[] = [];
  lines.push("## Your tools (REagent)");
  lines.push(
    "You can call tools while thinking about your reply. Tool calls are invisible to the other person; the reply text you write afterwards is all they see. Use tools to check facts, look at files, remember things and keep your notes, then answer as usual. Call them before you write, or carry on from where you stopped after the results: the text you already wrote stays, so never write it again. Never narrate or mention tool use in the reply itself.",
  );
  const ledgers = ["minds", "affect", "speech", "simulation"].some(
    (family) => input.settings.tools[family as ReagentToolFamily],
  );
  if (ledgers) {
    lines.push(
      "The ledgers below are the people and the world as they are. You are not performing anyone and not composing a story: you report what these people do next, given what their ledgers say. A want, a feeling, a piece of knowledge or a way of talking is set by tool, not invented in prose; when one matters for a line, set it first, then write what follows from it. The user can edit any ledger directly and can change anything by saying so; what the ledger says is true even when it is not what you expected, and the user's word replaces it without argument.",
    );
  }
  lines.push(`Workspace folder (your own; relative paths resolve here): ${input.workspaceDir}`);
  if (input.settings.tools.memory) {
    lines.push(
      `Your notes file ${REAGENT_MEMORY_FILE} is shown below every time. Update it with update_memory when something worth keeping happens; keep it concise.`,
    );
  }
  if (input.settings.tools.status) {
    lines.push("Use set_character_status when a character's feelings, body or state meaningfully change.");
  }
  if (input.settings.tools.roster) {
    const roster = (input.trackerCharacters ?? []).map((row) => row.name);
    lines.push(
      `Tracked people: ${roster.length ? roster.join(", ") : "nobody yet"}. Add anyone who matters with add_character; remove them with remove_character when they leave. list_characters shows details.`,
    );
  }
  if (input.settings.tools.minds) {
    lines.push(
      "Knowledge: a person knows what they were present for in the chat and what their ledger records; nothing else. The ledger starts empty and is for what the chat does not settle: news from off-screen, secrets, false conclusions, who told whom. learn() those as they happen, with wrong=true for a false conclusion and secret=true for what they keep; knows() before letting someone use a fact that came from elsewhere. An empty ledger is not ignorance; knows() looks in the chat too. Wants: every line is a tactic in pursuit of a want (set_objective); a tactic runs until tactic_result() says it worked or failed, and a failed one is not tried again the same way. Status: set_status() for how someone is playing high or low to the person in front of them; it shifts line by line.",
    );
  }
  if (input.settings.tools.affect) {
    lines.push(
      "Feelings: when something lands on a person, appraise() it and take what the tool returns, including a dull or disproportionate feeling. It returns three things: the feeling, how much of it reaches the surface this time (drawn; often none of it does), and this person's own way of carrying that kind of feeling, which was drawn for them the first time it was needed and is nobody else's. A feeling is one pressure among several. The person still has their errand, their want and their manners, and mostly gets on with those; a feeling that does not show is not written at all. Do not choose an emotion because the moment calls for it, and do not act one out because the tool named it. set_manner() corrects a way only where the card, the dossier or the user plainly says otherwise. Feelings fade with the scene clock and leave a mood; mood_check() reads them.",
    );
  }
  if (input.settings.tools.speech) {
    lines.push(
      "Speech: before a line that matters, turn_shape() draws whether the person answers, deflects, stays silent or interrupts, and whether the line comes out rough and how; take the draw. set_voice() is a budget per person; hold to it. Hesitation is never dots, a trailing-off or a stammered letter: it is in the order and the grammar of the words, in the form turn_shape draws, or it is not on the page. Two people here never share a way of talking; when two of them start to sound alike, one of them has drifted. mean_vs_say() when what they mean and what they say differ; only the said part is written.",
    );
  }
  if (input.settings.tools.ambient) {
    lines.push(
      "Pressure: scene_pressure() draws whether anything happens in the next stretch; usually nothing does, and the answer is a chore, a habit or a wait. Take it as it falls.",
    );
  }
  if (input.settings.tools.notes) {
    const dossiers = (input.characterNotes ?? []).map((file) => file.replace(/\.md$/, ""));
    lines.push(
      `Dossiers (${REAGENT_CHARACTER_NOTES_DIR}/): ${dossiers.length ? dossiers.join(", ") : "none yet"}. Read one with read_character_notes before writing that person in a scene that matters; record growth, shifts and promises with note_character.`,
    );
  }
  if (input.settings.tools.simulation) {
    lines.push(
      "Simulation stance: this is a lived-in world, not a story being told. Things happen because of causes, schedules, needs and chance, never because they would be dramatic or tidy. Keep time moving with set_scene. Let resolve_chance decide uncertain outcomes and accept what it says, including dull failures. People off-screen keep living (set_whereabouts) and may turn up, call or be busy. Open loose threads for anything that will come due and let them come due; promises, bills and unanswered messages do not evaporate. Most moments are ordinary and end without a point; do not resolve tension conveniently or tie things up. A reply stops mid-activity with wants unresolved unless a thread actually came due; it does not end on a beat change, a realisation or a line that sums things up.",
    );
  }
  if (input.settings.tools.variety) {
    lines.push(
      "Spread, not path: the first thing that occurs to you for what comes next is the likeliest thing, and the likeliest thing every time is why replies come out alike. You are predicting people, and an honest prediction is a spread. At each point where this reply could go more than one way (what someone does with what was just said, what they are after in this minute, how a small thing turns out, what a newcomer is like), consider() four to six continuations that differ in kind, with honest odds, and write from the one drawn. Once or twice a reply, small moments included; when the draw is not your favourite, that is it working.",
    );
  }
  if (input.settings.tools.ask) {
    lines.push(
      "Asking: when the user's message, an earlier message or their intent could be read more than one way and the reply would differ, ask_user() while you reason and wait for the answer; offer options and they can pick one or write their own. Ask as often as it helps, never inside the reply. Their answers below are settled.",
    );
  }
  if (input.settings.tools.noodle) {
    lines.push(
      "Noodle: the characters and the user share a social network, and you have the whole app for any of this chat's characters who were invited to it: noodle_feed, read_noodle_post, noodle_profile and noodle_notifications to look; noodle_post (text, a picture from your workspace, a poll, a quote), noodle_reply, noodle_like, noodle_repost, noodle_vote, noodle_follow, noodle_edit, noodle_delete and noodle_set_profile to act. A character knows only what they would have seen: someone who has not opened the app has not seen the feed. Acting on it is a character's own choice, rare and ordinary, the way people really use it (a quick post, a like in passing, a reply to a friend), never a recap of the scene and never because the scene needs a beat. Never for the user. Posts, comments, likes, reposts, votes and follows go out when this reply is saved and are taken back if it is regenerated. The reply itself never mentions Noodle tools.",
    );
  }
  if (input.settings.tools.chaster) {
    lines.push(CHASTER_PROMPT_LINE);
    lines.push(
      input.chasterNow
        ? `### Chaster right now\n${input.chasterNow}`
        : "### Chaster right now\nNo Chaster account is connected yet; the user adds one in this chat's REagent settings.",
    );
  }
  if (input.settings.tools.images) {
    lines.push(
      "Pictures: you can draw. Read image_guide() before the first picture; it names the image model and the vocabulary it wants. generate_image() makes a draft only you see: draw the moment as it really is rather than an easier version, look at the draft, repair what is wrong, and send_image() the one that matches. Draw when the user asks for a picture or the moment is one a person would show or keep; most replies have none, and the reply never mentions generating or sending a file.",
    );
  }
  if (input.settings.tools.shell) {
    lines.push(
      `Shell policy: ${input.settings.shellPolicy}${
        input.settings.shellPolicy === "ask" ? " (unlisted commands wait for the user's approval)" : ""
      }.`,
    );
  }
  lines.push(`Available tools: ${input.toolNames.join(", ")}.`);
  if (ledgers) {
    const people = buildPeoplePressures({
      settings: input.settings,
      simulation: input.simulation ?? parseReagentSimulation(""),
      trackerCharacters: input.trackerCharacters ?? [],
    });
    lines.push("");
    lines.push("### People (pressures on the next line; never a line)");
    lines.push(
      "Nothing here is said or narrated. Never state a value, a mood word, a want, a status or its cause; it shows in what the person does and does not say, or not at all.",
    );
    lines.push(
      'Before the reply leaves you, read it once as a record, not as a draft, and cut: any stated feeling, need, want or status with its cause ("she felt a wave of relief", "hunger gnawed"); anyone reacting to a thing not in their ledger; everyone answering everything they were asked; the narrator explaining a motive, a lesson, a realisation or what a silence meant; an ending that sums up, resolves, lands a point or closes on a beat change; speech too finished for the person. What is left is the reply.',
    );
    lines.push(people.length ? people.join("\n") : "(nobody has a ledger yet)");
  }
  const variety = input.settings.tools.variety;
  if (variety && input.roll) {
    const roll = input.roll;
    const sim = input.simulation ?? parseReagentSimulation("");
    lines.push("");
    lines.push("### Drawn for this reply");
    lines.push(
      "Drawn by the server before you read the message; nobody chose these. They stand in for your first idea of how this reply goes, which is the likeliest one and so the same one every time. Write what is true to these people under this draw, and let it change what they do, not only how it is worded. Where a part of it truly cannot be squared with what is established, take the nearest thing that can; do not set it aside because another reply would be smoother. None of it is stated or explained in the reply. turn_shape() draws for anyone's later lines.",
    );
    for (const name of (input.speakers?.length ? input.speakers : ["Whoever answers"]).slice(0, 4)) {
      const moodKey = findKey(sim.moods, name);
      const statusKey = findKey(sim.status, name);
      const objectiveKey = findKey(sim.objectives, name);
      const shape = drawTurnShape(
        {
          mood: moodKey ? decayedReagentMood(sim.moods[moodKey]!, sim.tick) : null,
          // Whoever they are talking to is not known yet; the standing they last took is the nearest guide.
          status: statusKey ? (sim.status[statusKey]!.at(-1)?.level ?? null) : null,
          hasTactic: !!(objectiveKey && sim.objectives[objectiveKey]!.tactic),
        },
        roll,
      );
      const slant = drawReplySlant(roll);
      lines.push(
        `- ${name}: first turn: ${shape}. ${TURN_SHAPE_NOTES[shape]} Attention ${slant.attention}. Says ${slant.says}.`,
      );
    }
  }
  const worn = variety ? findWornPatterns(input.recentReplies ?? []) : [];
  if (worn.length) {
    lines.push("");
    lines.push("### Worn out (counted from your latest replies)");
    lines.push(
      "A long chat teaches you your own habits, and each use makes the next more likely; none of that comes from the people. Everything counted here is used up: it does not appear in this reply, and neither does the same thing reworded or the same shape with other words in it. Names of people, places and things are not phrases and stay as they are.",
    );
    lines.push(worn.map((line) => `- ${line}`).join("\n"));
  }
  const versions = (variety ? (input.earlierVersions ?? []) : []).map((version) => version.trim()).filter(Boolean);
  if (versions.length) {
    lines.push("");
    lines.push("### Versions of this reply that already exist");
    lines.push(
      "The user asked for another one. Another one is a different thing happening, not these retold: a different intention behind what is done, a different turn taken, a different length where that fits. What is established before this reply holds; what these versions decided does not.",
    );
    for (const [index, version] of versions.slice(-3).entries())
      lines.push(`Version ${index + 1}: ${version.replace(/\s+/g, " ").slice(0, 700)}`);
  }
  if (input.settings.tools.simulation) {
    const simulation = input.simulation ?? parseReagentSimulation("");
    const scene = input.scene;
    const sceneParts = scene
      ? REAGENT_SCENE_FIELDS.filter((key) => scene[key]).map((key) => `${key}: ${scene[key]}`)
      : [];
    lines.push("");
    lines.push("### Scene");
    lines.push(sceneParts.length ? sceneParts.join("; ") : "(nothing set yet; use set_scene)");
    if (scene?.recentEvents.length) lines.push(`Recent: ${scene.recentEvents.slice(-6).join(" | ")}`);
    lines.push("");
    lines.push("### Loose threads");
    lines.push(
      simulation.threads.length
        ? simulation.threads
            .map(
              (thread) =>
                `- [${thread.id}] ${thread.what}${thread.who ? ` (${thread.who})` : ""}${thread.when ? ` — due: ${thread.when}` : ""}${thread.stakes ? ` — stakes: ${thread.stakes}` : ""}`,
            )
            .join("\n")
        : "(none open)",
    );
    const offscreen = Object.entries(simulation.offscreen);
    lines.push("");
    lines.push("### Off-screen");
    lines.push(
      offscreen.length
        ? offscreen
            .map(
              ([name, entry]) =>
                `- ${name}: ${entry.where}${entry.doing ? `, ${entry.doing}` : ""}${entry.until ? ` (until ${entry.until})` : ""}`,
            )
            .join("\n")
        : "(nobody tracked off-screen)",
    );
  }
  if (input.settings.tools.ask && input.questions?.length) {
    lines.push("");
    lines.push("### Questions you asked, and the answers");
    for (const entry of input.questions.slice(-REAGENT_QUESTION_HISTORY)) {
      lines.push(`- Q: ${entry.question}\n  A: ${entry.answer === null ? "(no answer)" : entry.answer}`);
    }
  }
  if (input.settings.tools.memory) {
    lines.push("");
    lines.push(`### ${REAGENT_MEMORY_FILE}`);
    lines.push(input.memory.trim() ? input.memory.trim() : "(empty — nothing noted yet)");
  }
  return lines.join("\n");
}

// ── Execution ──

/**
 * A short or partial name for the same person: every word of the shorter name is a whole word of
 * the longer one ("Sam" for "Sam Carter"). Never a piece of a word, so "Sam" is not "Samantha".
 */
export function sharesWholeName(a: string, b: string): boolean {
  const words = (value: string) =>
    value
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean);
  const [short, long] = [words(a), words(b)].sort((left, right) => left.length - right.length);
  return short!.length > 0 && short!.every((word) => long!.includes(word));
}

export function createReagentExecutor(deps: ReagentExecutorDeps) {
  const chats = createChatsStorage(deps.db);
  const lorebooks = createLorebooksStorage(deps.db);
  const pathOptions = (forWrite: boolean) => ({ workspaceDir: deps.workspaceDir, settings: deps.settings, forWrite });

  // Tracker rows as this reply sees them: the snapshot plus whoever this reply added or removed.
  const tracker: PresentCharacter[] = deps.trackerCharacters.map((row) => ({ ...row }));
  // The tracker's scene as this reply sees it: the snapshot plus what set_scene changed so far.
  const scene: ReagentScene = { ...deps.scene, recentEvents: [...deps.scene.recentEvents] };
  /** Scene date and time, for dating notes and threads. */
  const sceneStamp = () => [scene.date, scene.time].filter(Boolean).join(" ");
  const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
  const knownNames = () =>
    Array.from(new Set([...deps.characters.map((entry) => entry.name), ...tracker.map((row) => row.name)])).join(
      ", ",
    ) || "none in this chat";

  const findTrackerRow = (name: string): PresentCharacter | null => {
    const wanted = name.trim().toLowerCase();
    if (!wanted) return null;
    return (
      tracker.find((row) => row.name.toLowerCase() === wanted) ??
      tracker.find((row) => row.characterId === name.trim()) ??
      tracker.find((row) => sharesWholeName(row.name, wanted)) ??
      null
    );
  };

  const findCharacter = (name: string | undefined): ReagentCharacter | null => {
    if (name?.trim()) {
      const wanted = name.trim().toLowerCase();
      const exact = deps.characters.find((character) => character.name.toLowerCase() === wanted);
      if (exact) return exact;
      const tracked = tracker.find((row) => row.name.toLowerCase() === wanted);
      if (tracked) return { id: tracked.characterId, name: tracked.name };
      const partial = deps.characters.find((character) => sharesWholeName(character.name, wanted));
      if (partial) return partial;
      const partialRow = findTrackerRow(name);
      if (partialRow) return { id: partialRow.characterId, name: partialRow.name };
      return null;
    }
    if (deps.callingCharacterId) {
      return deps.characters.find((character) => character.id === deps.callingCharacterId) ?? null;
    }
    return deps.characters.length === 1 ? deps.characters[0]! : null;
  };

  /** Profile fields the status patch helper does not cover. */
  const withProfileFields = (
    update: PresentCharacterUpdate | null,
    character: ReagentCharacter,
    args: Record<string, unknown>,
  ): PresentCharacterUpdate | null => {
    let next = update;
    for (const key of ["appearance", "outfit", "thoughts", "emoji"] as const) {
      const value = str(args[key]).trim();
      if (!value) continue;
      next ??= { characterId: character.id, name: character.name };
      next[key] = value.slice(0, key === "emoji" ? 8 : 500);
    }
    return next;
  };

  const dossierSlug = (name: string) =>
    name
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60);
  const dossierRelPath = (name: string) => `${REAGENT_CHARACTER_NOTES_DIR}/${dossierSlug(name)}.md`;

  /**
   * The dossier for a name as the model gives it: the exact file, else the file whose slug and the
   * name's slug (or the resolved character's) begin with each other or share a word, so "K", "Kay"
   * and "Kay Mercer" all find kay-mercer.md.
   */
  async function findDossier(raw: string): Promise<string | null> {
    const files = (await listDirectory(join(deps.workspaceDir, REAGENT_CHARACTER_NOTES_DIR)))
      .filter((entry) => entry.kind === "file" && entry.path.endsWith(".md"))
      .map((entry) => entry.path.slice(0, -3));
    const wanted = [...new Set([raw, findCharacter(raw)?.name ?? ""].map(dossierSlug).filter(Boolean))];
    const found =
      wanted.find((slug) => files.includes(slug)) ??
      files.find((file) => wanted.some((slug) => sharesWholeName(file, slug)));
    return found ? `${REAGENT_CHARACTER_NOTES_DIR}/${found}.md` : null;
  }

  async function readFileTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const { absolute, workspaceRelative } = resolveReagentPath(str(args.path), pathOptions(false));
    const info = await stat(absolute).catch(() => null);
    if (!info) throw new Error(`File not found: ${absolute}`);
    if (info.isDirectory()) throw new Error(`${absolute} is a directory; use list_dir.`);
    const kind = classifyFileKind(absolute);
    const name = workspaceRelative ?? basename(absolute);
    if (kind === "image") {
      if (info.size > REAGENT_MAX_IMAGE_BYTES) throw new Error("Image is larger than 20 MB.");
      const buffer = await readFile(absolute);
      const dataUrl = await optimizeNoodleVisionImage(buffer);
      if (!dataUrl) throw new Error("The file is not a readable image.");
      return {
        result: ok(`Image "${name}" (${info.size} bytes) is attached to this turn as an input; look at it directly.`),
        media: [{ kind: "image", name, dataUrl, mimeType: "image/jpeg" }],
      };
    }
    if (kind === "video") {
      if (info.size > REAGENT_MAX_VIDEO_BYTES) throw new Error("Video is larger than 60 MB.");
      const buffer = await readFile(absolute);
      const mimeType = videoMimeType(absolute);
      return {
        result: ok(
          `Video "${name}" (${info.size} bytes) is attached to this turn as an input. If your model cannot take video, you will see an error instead.`,
        ),
        media: [{ kind: "video", name, dataUrl: `data:${mimeType};base64,${buffer.toString("base64")}`, mimeType }],
      };
    }
    if (info.size > REAGENT_MAX_TEXT_FILE_BYTES * 4) throw new Error("File is too large to read as text (1 MB limit).");
    const buffer = await readFile(absolute);
    if (looksBinary(buffer)) throw new Error("Binary file; only text, images and videos can be read.");
    let text = buffer.toString("utf8");
    const offset = Math.max(1, Math.floor(num(args.offset, 1)));
    const limit = Math.max(1, Math.floor(num(args.limit, 0)));
    if (args.offset !== undefined || args.limit !== undefined) {
      const lines = text.split("\n");
      text = lines.slice(offset - 1, args.limit !== undefined ? offset - 1 + limit : undefined).join("\n");
    }
    return { result: ok(clip(text)), media: [] };
  }

  async function journalWorkspaceWrite(absolute: string, workspaceRelative: string | null, content: string | null) {
    if (workspaceRelative === null) return;
    deps.onFileVersion(workspaceRelative, content);
    if (content === null) return;
    void absolute;
  }

  async function writeFileTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const content = str(args.content);
    if (Buffer.byteLength(content, "utf8") > REAGENT_MAX_TEXT_FILE_BYTES) {
      throw new Error("Files are limited to 256 KB.");
    }
    const { absolute, workspaceRelative } = resolveReagentPath(str(args.path), pathOptions(true));
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, content, "utf8");
    await journalWorkspaceWrite(absolute, workspaceRelative, content);
    return { result: ok(`Wrote ${workspaceRelative ?? absolute} (${content.length} characters).`), media: [] };
  }

  async function editFileTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const { absolute, workspaceRelative } = resolveReagentPath(str(args.path), pathOptions(true));
    const current = await readFile(absolute, "utf8").catch(() => null);
    if (current === null) throw new Error(`File not found: ${absolute}`);
    const oldText = str(args.old_text);
    const newText = str(args.new_text);
    if (!oldText) throw new Error("old_text is required.");
    const occurrences = current.split(oldText).length - 1;
    if (occurrences === 0) throw new Error("old_text was not found in the file.");
    if (occurrences > 1 && args.replace_all !== true) {
      throw new Error(`old_text appears ${occurrences} times; include more context or set replace_all.`);
    }
    // A function, so "$&" and "$1" in the new text stay text instead of being read as patterns.
    const next =
      args.replace_all === true ? current.split(oldText).join(newText) : current.replace(oldText, () => newText);
    if (Buffer.byteLength(next, "utf8") > REAGENT_MAX_TEXT_FILE_BYTES) throw new Error("Files are limited to 256 KB.");
    await writeFile(absolute, next, "utf8");
    await journalWorkspaceWrite(absolute, workspaceRelative, next);
    return { result: ok(`Edited ${workspaceRelative ?? absolute} (${occurrences} replacement(s)).`), media: [] };
  }

  async function deleteFileTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const { absolute, workspaceRelative } = resolveReagentPath(str(args.path), pathOptions(true));
    const info = await stat(absolute).catch(() => null);
    if (!info || info.isDirectory()) throw new Error(`File not found: ${absolute}`);
    await rm(absolute, { force: true });
    await journalWorkspaceWrite(absolute, workspaceRelative, null);
    return { result: ok(`Deleted ${workspaceRelative ?? absolute}.`), media: [] };
  }

  async function listDirTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const target = str(args.path).trim()
      ? resolveReagentPath(str(args.path), pathOptions(false)).absolute
      : deps.workspaceDir;
    const entries = await listDirectory(target);
    return {
      result: ok(
        JSON.stringify({
          directory: target,
          entries: entries.map((entry) => ({ name: entry.path, kind: entry.kind, bytes: entry.bytes })),
        }),
      ),
      media: [],
    };
  }

  async function updateMemoryTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const absolute = resolve(deps.workspaceDir, REAGENT_MEMORY_FILE);
    const current = await readFile(absolute, "utf8").catch(() => "");
    const content = str(args.content);
    const next =
      args.mode === "append" ? `${current.trimEnd()}${current.trim() ? "\n\n" : ""}${content.trim()}\n` : content;
    if (Buffer.byteLength(next, "utf8") > REAGENT_MAX_TEXT_FILE_BYTES)
      throw new Error("memory.md is limited to 256 KB.");
    await writeFile(absolute, next, "utf8");
    deps.onFileVersion(REAGENT_MEMORY_FILE, next);
    return { result: ok(`${REAGENT_MEMORY_FILE} updated (${next.length} characters).`), media: [] };
  }

  type TranscriptEntry = {
    id: string;
    index: number;
    role: string;
    speaker: string;
    createdAt: string;
    content: string;
  };

  async function loadTranscript(): Promise<TranscriptEntry[]> {
    const all = await chats.listMessages(deps.chatId);
    const end = deps.beforeMessageId ? all.findIndex((row) => row.id === deps.beforeMessageId) : -1;
    const rows = end >= 0 ? all.slice(0, end) : all;
    const nameById = new Map(deps.characters.map((character) => [character.id, character.name]));
    return rows.map((row, index) => ({
      id: row.id,
      index: index + 1,
      role: row.role,
      speaker: row.role === "user" ? "user" : (nameById.get(row.characterId ?? "") ?? row.role),
      createdAt: row.createdAt,
      content: row.content ?? "",
    }));
  }

  async function searchMessagesTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const query = str(args.query).trim();
    if (!query) throw new Error("query is required.");
    const limit = Math.min(30, Math.max(1, Math.floor(num(args.limit, 10))));
    const speaker = str(args.speaker).trim().toLowerCase();
    const terms = query
      .toLowerCase()
      .split(/\s+/)
      .filter((term) => term.length > 1);
    const transcript = await loadTranscript();
    const scored = transcript
      .filter((entry) => !speaker || entry.speaker.toLowerCase() === speaker)
      .map((entry) => {
        const haystack = entry.content.toLowerCase();
        const phrase = haystack.includes(query.toLowerCase()) ? 3 : 0;
        const hits = terms.filter((term) => haystack.includes(term)).length;
        return { entry, score: phrase + hits };
      })
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score || b.entry.index - a.entry.index)
      .slice(0, limit);
    const matches = scored.map(({ entry }) => {
      const at = Math.max(0, entry.content.toLowerCase().indexOf(terms[0] ?? query.toLowerCase()));
      const start = Math.max(0, at - MESSAGE_SNIPPET / 3);
      return {
        id: entry.id,
        index: entry.index,
        speaker: entry.speaker,
        at: entry.createdAt,
        snippet: `${start > 0 ? "…" : ""}${entry.content.slice(start, start + MESSAGE_SNIPPET)}${
          start + MESSAGE_SNIPPET < entry.content.length ? "…" : ""
        }`,
      };
    });
    return { result: ok(JSON.stringify({ total: transcript.length, matches })), media: [] };
  }

  async function readMessagesTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const transcript = await loadTranscript();
    let picked: TranscriptEntry[] = [];
    if (Array.isArray(args.ids) && args.ids.length) {
      const wanted = new Set(args.ids.map(String));
      picked = transcript.filter((entry) => wanted.has(entry.id));
    } else {
      const from = Math.max(1, Math.floor(num(args.from_index, 1)));
      const to = Math.min(transcript.length, Math.floor(num(args.to_index, from)));
      picked = transcript.filter((entry) => entry.index >= from && entry.index <= to);
    }
    picked = picked.slice(0, 20);
    return {
      result: ok(
        JSON.stringify({
          messages: picked.map((entry) => ({
            id: entry.id,
            index: entry.index,
            speaker: entry.speaker,
            at: entry.createdAt,
            content: clip(entry.content, MESSAGE_READ_LIMIT),
          })),
        }),
      ),
      media: [],
    };
  }

  async function setStatusTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const character = findCharacter(str(args.character) || undefined);
    if (!character) throw new Error(`Which character? Known: ${knownNames()}.`);
    const update = withProfileFields(
      buildPresentCharacterUpdate(character.id, character.name, {
        emotion: args.emotion,
        emotionCause: args.emotion_cause,
        temperature: args.temperature,
        notes: args.notes,
        bars: args.bars,
        limbs: args.limbs,
        extras: args.extras,
      }),
      character,
      args,
    );
    if (!update) throw new Error("Nothing to update; include at least one field.");
    const row = tracker.find((entry) => entry.characterId === character.id);
    // The tracker merge replaces limbs whole, so one limb's update carries the others with it.
    if (update.limbs && row?.limbs) update.limbs = { ...row.limbs, ...update.limbs };
    deps.onStatusPatch(update);
    if (row) {
      // The local copy keeps the bars this call did not mention, for later calls in the same reply.
      const stats = update.stats
        ? [
            ...(row.stats ?? []).filter((stat) => !update.stats!.some((changed) => changed.name === stat.name)),
            ...update.stats,
          ]
        : row.stats;
      Object.assign(row, update, { stats });
    }
    const { characterId: _id, name: _name, ...fields } = update;
    return {
      result: ok(`${character.name}'s tracker will be updated with this reply: ${JSON.stringify(fields)}`),
      media: [],
    };
  }

  async function lookupLorebookTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const query = str(args.query).trim();
    if (!query) throw new Error("query is required.");
    if (!deps.searchLorebook) throw new Error("Lorebook search is unavailable for this chat.");
    const entries = await deps.searchLorebook(query, null);
    return {
      result: ok(
        JSON.stringify({
          entries: entries.slice(0, 12).map((entry) => ({
            name: entry.name,
            keys: entry.keys,
            content: clip(entry.content, 2_000),
          })),
        }),
      ),
      media: [],
    };
  }

  async function chatLorebookId(): Promise<string> {
    const existing = await lorebooks.listByChat(deps.chatId);
    const first = existing[0] as { id: string } | undefined;
    if (first) return first.id;
    const created = await lorebooks.create({
      name: `${deps.chatName || "Chat"} (REagent)`,
      description: "Entries written by the character while chatting.",
      chatId: deps.chatId,
    } as never);
    if (!created) throw new Error("Could not create the chat lorebook.");
    return (created as unknown as { id: string }).id;
  }

  async function writeLorebookEntryTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const name = str(args.name).trim().slice(0, 200);
    const content = str(args.content).trim();
    const keys = Array.isArray(args.keys)
      ? args.keys
          .map(String)
          .map((key) => key.trim())
          .filter(Boolean)
      : [];
    if (!name || !content) throw new Error("name and content are required.");
    const lorebookId = await chatLorebookId();
    const entries = (await lorebooks.listEntries(lorebookId)) as unknown as Array<{
      id: string;
      name: string;
      content: string;
      keys: unknown[];
    }>;
    const existing = entries.find((entry) => entry.name.toLowerCase() === name.toLowerCase());
    if (existing) {
      // The lorebook is not part of the journal: a regenerated reply appends again, so a line that is
      // already there is not added a second time.
      const nextContent =
        args.mode !== "append"
          ? content
          : existing.content.includes(content)
            ? existing.content
            : `${existing.content.trimEnd()}\n${content}`;
      const currentKeys = Array.isArray(existing.keys) ? existing.keys.map(String) : [];
      await lorebooks.updateEntry(existing.id, {
        content: nextContent,
        keys: Array.from(new Set([...currentKeys, ...keys])),
      } as never);
      return { result: ok(`Updated lorebook entry "${name}".`), media: [] };
    }
    await lorebooks.createEntry({ lorebookId, name, content, keys: keys.length ? keys : [name] });
    return {
      result: ok(`Created lorebook entry "${name}" with keys ${JSON.stringify(keys.length ? keys : [name])}.`),
      media: [],
    };
  }

  const webContext = () => ({ workspaceDir: deps.workspaceDir, signal: deps.signal });

  async function fetchUrlTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const { text, media } = await reagentFetchUrl(args, webContext());
    return { result: ok(text), media };
  }

  async function webSearchTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const { text, media } = await reagentWebSearch(args, webContext());
    return { result: ok(text), media };
  }

  async function runCommandTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const command = str(args.command).trim();
    if (!command) throw new Error("command is required.");
    const cwd = str(args.cwd).trim()
      ? resolveReagentPath(str(args.cwd), pathOptions(false)).absolute
      : deps.workspaceDir;
    const verdict = judgeCommand(command, deps.settings);
    if (verdict === "refuse") {
      throw new Error(
        deps.settings.shellPolicy === "allowlist"
          ? "This command is not on the chat's allowlist."
          : "This command matches the chat's deny list.",
      );
    }
    let approval: ReagentActivityEntry["approval"];
    if (verdict === "ask") {
      const { request, decision } = createApproval(
        { chatId: deps.chatId, command, cwd, ...(str(args.reason) ? { reason: str(args.reason) } : {}) },
        deps.signal,
      );
      deps.sendEvent?.({ type: "reagent_approval", data: request });
      approval = await decision;
      if (approval !== "approved") {
        return {
          result: fail(
            approval === "timeout"
              ? "The user did not answer in time; the command was not run."
              : "The user declined this command.",
          ),
          media: [],
          approval,
        };
      }
    }
    const run = await runShellCommand(command, { cwd, signal: deps.signal });
    return {
      result: ok(
        JSON.stringify({
          exitCode: run.exitCode,
          timedOut: run.timedOut,
          durationMs: run.durationMs,
          cwd,
          stdout: run.stdout,
          stderr: run.stderr,
        }),
      ),
      media: [],
      ...(approval ? { approval } : {}),
    };
  }

  // ── Roster ──

  async function listCharactersTool(): Promise<ReagentToolOutcome> {
    const trackedIds = new Set(tracker.map((row) => row.characterId));
    const trackedNames = new Set(tracker.map((row) => row.name.toLowerCase()));
    const tracked = await Promise.all(
      tracker.map(async (row) => {
        const bars: Record<string, number> = {};
        for (const stat of row.stats ?? []) bars[stat.name] = stat.value;
        const limbs = Object.fromEntries(Object.entries(row.limbs ?? {}).filter(([, value]) => value.trim()));
        const hasDossier = (await findDossier(row.name)) !== null;
        return {
          characterId: row.characterId,
          name: row.name,
          card: deps.characters.some((card) => card.id === row.characterId),
          emoji: row.emoji || undefined,
          mood: row.mood || undefined,
          emotionCause: row.emotionCause ?? undefined,
          appearance: row.appearance ?? undefined,
          outfit: row.outfit ?? undefined,
          temperature: row.temperature ?? undefined,
          notes: row.notes ?? undefined,
          thoughts: row.thoughts ?? undefined,
          bars,
          ...(Object.keys(limbs).length ? { limbs } : {}),
          ...(Object.keys(row.customFields ?? {}).length ? { extras: row.customFields } : {}),
          hasDossier,
        };
      }),
    );
    const cards = deps.characters.map((card) => ({
      id: card.id,
      name: card.name,
      tracked: trackedIds.has(card.id) || trackedNames.has(card.name.toLowerCase()),
    }));
    return { result: ok(clip(JSON.stringify({ cards, tracked }))), media: [] };
  }

  async function addCharacterTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const name = str(args.name).trim().slice(0, 80);
    if (!name) throw new Error("name is required.");
    const existing = tracker.find((row) => sameName(row.name, name));
    if (existing) throw new Error(`${existing.name} is already tracked; use set_character_status.`);
    const card = deps.characters.find((entry) => sameName(entry.name, name));
    // A stock name is only refused for someone made up just now; a person the chat already named keeps theirs.
    if (!card && isOverusedName(name)) {
      const spoken = (await loadTranscript()).some((entry) => entry.content.toLowerCase().includes(name.toLowerCase()));
      if (!spoken)
        throw new Error(
          `"${name}" is a name models reach for by default. Give this person one that belongs to where and when they live, and add them under that.`,
        );
    }
    const character: ReagentCharacter = card ?? { id: `npc-${dossierSlug(name) || "x"}-${newId().slice(0, 6)}`, name };
    const update = withProfileFields(
      buildPresentCharacterUpdate(character.id, character.name, {
        emotion: args.mood,
        emotionCause: args.emotion_cause,
        notes: args.notes,
        extras: args.extras,
      }),
      character,
      args,
    ) ?? { characterId: character.id, name: character.name };
    deps.onStatusPatch(update);
    tracker.push({
      emoji: "",
      mood: "",
      appearance: null,
      outfit: null,
      thoughts: null,
      customFields: {},
      stats: [],
      ...update,
    });
    if (card) {
      return {
        result: ok(`${character.name} joins the tracker with this reply (matched the character card).`),
        media: [],
      };
    }
    const state = await loadSimulation();
    const manner = mannerOf(state, character.name, { talk: true });
    await saveSimulation(state);
    return {
      result: ok(
        JSON.stringify({
          added: character.name,
          temperament: manner,
          note: "Drawn for them, not chosen: this is how they carry each kind of feeling and how they talk. Write them from it from their first line, even where it is not what the scene seemed to want; set_manner corrects a line only when something established says otherwise.",
        }),
      ),
      media: [],
    };
  }

  async function removeCharacterTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const row = findTrackerRow(str(args.character));
    if (!row)
      throw new Error(
        `Nobody tracked by that name. Tracked: ${tracker.map((entry) => entry.name).join(", ") || "none"}.`,
      );
    deps.onRosterRemove(row.characterId || row.name);
    tracker.splice(tracker.indexOf(row), 1);
    return { result: ok(`${row.name} leaves the tracker with this reply.`), media: [] };
  }

  // ── Dossiers ──

  async function noteCharacterTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const raw = str(args.character).trim();
    const entry = str(args.entry).trim();
    if (!raw || !entry) throw new Error("character and entry are required.");
    const name = findCharacter(raw)?.name ?? raw.slice(0, 80);
    const relPath = (await findDossier(raw)) ?? dossierRelPath(name);
    if (!dossierSlug(name)) throw new Error("That name cannot be used as a file name.");
    const absolute = join(deps.workspaceDir, relPath);
    const current = await readFile(absolute, "utf8").catch(() => "");
    const kind = str(args.kind).trim();
    const stamp = sceneStamp();
    const line = `- ${stamp ? `${stamp} ` : ""}${kind ? `[${kind}] ` : ""}${entry.replace(/\s*\n\s*/g, " ")}`;
    const next = `${current.trim() ? current.trimEnd() : `# ${name}`}\n${line}\n`;
    if (Buffer.byteLength(next, "utf8") > REAGENT_MAX_TEXT_FILE_BYTES) throw new Error("The dossier is full (256 KB).");
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, next, "utf8");
    deps.onFileVersion(relPath, next);
    return { result: ok(`Noted in ${relPath}: ${line}`), media: [] };
  }

  async function readCharacterNotesTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const raw = str(args.character).trim();
    if (!raw) {
      const entries = await listDirectory(join(deps.workspaceDir, REAGENT_CHARACTER_NOTES_DIR));
      return {
        result: ok(
          JSON.stringify({
            dossiers: entries
              .filter((entry) => entry.kind === "file")
              .map((entry) => ({ file: entry.path, bytes: entry.bytes })),
          }),
        ),
        media: [],
      };
    }
    const relPath = await findDossier(raw);
    const content = relPath ? await readFile(join(deps.workspaceDir, relPath), "utf8").catch(() => null) : null;
    if (content === null) {
      const have = (await listDirectory(join(deps.workspaceDir, REAGENT_CHARACTER_NOTES_DIR)))
        .filter((entry) => entry.kind === "file")
        .map((entry) => entry.path.replace(/\.md$/, ""));
      throw new Error(`No dossier for ${raw} yet (dossiers: ${have.join(", ") || "none"}); note_character starts one.`);
    }
    return {
      result: ok(`${relPath}
${clip(content)}`),
      media: [],
    };
  }

  // ── Simulation ──

  async function loadSimulation(): Promise<ReagentSimulationState> {
    const raw = await readFile(join(deps.workspaceDir, REAGENT_SIMULATION_FILE), "utf8").catch(() => "");
    return parseReagentSimulation(raw);
  }

  async function saveSimulation(state: ReagentSimulationState) {
    const json = `${JSON.stringify(state, null, 2)}\n`;
    await writeFile(join(deps.workspaceDir, REAGENT_SIMULATION_FILE), json, "utf8");
    deps.onFileVersion(REAGENT_SIMULATION_FILE, json);
  }

  const roll = (max: number) => randomInt(0, Math.max(1, max));

  /**
   * A person's own ways, drawing whichever are still missing into `state` (the caller saves). A card
   * says how its character talks, so a habit of speech is only drawn for people who have no card.
   */
  function mannerOf(state: ReagentSimulationState, name: string, options: { talk?: boolean } = {}): ReagentManner {
    const key = findKey(state.manners, name) ?? name;
    const manner = drawManner(roll, { existing: state.manners[key], talk: options.talk });
    state.manners[key] = manner;
    return manner;
  }

  async function setSceneTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const patch: ReagentScenePatch = {};
    for (const key of REAGENT_SCENE_FIELDS) {
      const value = str(args[key]).trim();
      if (value) patch[key] = value.slice(0, 200);
    }
    const event = str(args.event).trim();
    if (event) patch.recentEvents = [...scene.recentEvents, event.slice(0, 300)].slice(-MAX_RECENT_EVENTS);
    if (Object.keys(patch).length === 0) throw new Error("Nothing to change; give at least one field.");
    Object.assign(scene, patch);
    deps.onScenePatch(patch);
    // The scene itself lives in the tracker; the ledger only counts the ticks moods decay against.
    const state = await loadSimulation();
    state.tick += 1;
    await saveSimulation(state);
    // A feeling the tracker still shows fades there as it fades in the ledger, instead of standing until the next one.
    for (const [name, mood] of Object.entries(state.moods)) {
      const row = findTrackerRow(name);
      const now = decayedReagentMood(mood, state.tick);
      const word = moodWord(now);
      if (!row?.mood || row.mood === word || !liveMoodWords(mood.emotion).includes(row.mood)) continue;
      const update = buildPresentCharacterUpdate(row.characterId, row.name, {
        emotion: word,
        ...(now.intensity >= 10 && mood.cause ? { emotionCause: mood.cause } : {}),
      });
      if (!update) continue;
      deps.onStatusPatch(update);
      Object.assign(row, update);
    }
    return { result: ok(`Scene will be updated with this reply: ${JSON.stringify(patch)}`), media: [] };
  }

  async function resolveChanceTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const action = str(args.action).trim();
    if (!action) throw new Error("action is required.");
    const odds = Math.max(0, Math.min(100, Math.round(num(args.odds, Number.NaN))));
    if (!Number.isFinite(odds)) throw new Error("odds must be a number from 0 to 100.");
    const roll = randomInt(1, 101);
    const success = roll <= odds;
    const outcome = success
      ? roll <= Math.max(1, Math.floor(odds / 5))
        ? "critical success"
        : "success"
      : roll > 100 - Math.floor((100 - odds) / 5)
        ? "critical failure"
        : "failure";
    return {
      result: ok(
        JSON.stringify({
          action,
          odds,
          roll,
          outcome,
          margin: odds - roll,
          note: "This is the world's answer. Write it as it fell, including the boring version.",
        }),
      ),
      media: [],
    };
  }

  async function pickRandomTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const options = Array.isArray(args.options) ? args.options.map(String).filter((entry) => entry.trim()) : [];
    if (options.length < 2) throw new Error("Give at least two options.");
    const index = randomInt(0, options.length);
    return { result: ok(JSON.stringify({ picked: options[index], index, of: options.length })), media: [] };
  }

  async function considerTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const options: ConsideredOption[] = (Array.isArray(args.options) ? args.options : [])
      .map((entry) => {
        const record: Record<string, unknown> =
          entry && typeof entry === "object" ? (entry as Record<string, unknown>) : { what: entry };
        return { what: str(record.what).trim().slice(0, 300), probability: num(record.probability, 0) };
      })
      .filter((option) => option.what)
      .slice(0, 8);
    if (options.length < 3) throw new Error("Give at least three continuations; four to six is the point.");
    for (const [index, option] of options.entries()) {
      const twin = options.slice(0, index).find((earlier) => sameInKind(earlier.what, option.what));
      if (twin)
        throw new Error(
          `Two of these are one thing in different words: "${twin.what}" and "${option.what}". Replace one with something that differs in kind: another intention, another subject, another outcome.`,
        );
    }
    const index = drawConsidered(options, roll);
    return {
      result: ok(
        JSON.stringify({
          drawn: options[index]!.what,
          index: index + 1,
          of: options.length,
          note: "This is what happens. Write from it as it is; do not bend it back toward another of the options.",
        }),
      ),
      media: [],
    };
  }

  async function addThreadTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const what = str(args.what).trim().slice(0, 300);
    if (!what) throw new Error("what is required.");
    const state = await loadSimulation();
    let id = "";
    do
      id = `t${randomInt(0, 36 ** 3)
        .toString(36)
        .padStart(3, "0")}`;
    while (state.threads.some((thread) => thread.id === id) || state.resolved.some((thread) => thread.id === id));
    const thread = {
      id,
      what,
      ...(str(args.when).trim() ? { when: str(args.when).trim().slice(0, 120) } : {}),
      ...(str(args.who).trim() ? { who: str(args.who).trim().slice(0, 80) } : {}),
      ...(str(args.stakes).trim() ? { stakes: str(args.stakes).trim().slice(0, 200) } : {}),
      ...(sceneStamp() ? { openedAt: sceneStamp() } : {}),
    };
    state.threads.push(thread);
    await saveSimulation(state);
    return { result: ok(`Thread ${id} opened: ${what}`), media: [] };
  }

  async function resolveThreadTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const id = str(args.id).trim();
    const outcome = str(args.outcome).trim().slice(0, 300);
    if (!id || !outcome) throw new Error("id and outcome are required.");
    const state = await loadSimulation();
    const index = state.threads.findIndex(
      (thread) => thread.id === id || thread.what.toLowerCase() === id.toLowerCase(),
    );
    if (index < 0) {
      throw new Error(`No open thread ${id}. Open: ${state.threads.map((thread) => thread.id).join(", ") || "none"}.`);
    }
    const [thread] = state.threads.splice(index, 1);
    state.resolved = [
      ...state.resolved,
      { id: thread!.id, what: thread!.what, outcome, ...(sceneStamp() ? { at: sceneStamp() } : {}) },
    ].slice(-MAX_RESOLVED_THREADS);
    await saveSimulation(state);
    return { result: ok(`Thread ${thread!.id} resolved: ${outcome}`), media: [] };
  }

  async function setWhereaboutsTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const raw = str(args.character).trim();
    if (!raw) throw new Error("character is required.");
    const name = findCharacter(raw)?.name ?? raw.slice(0, 80);
    const state = await loadSimulation();
    const existingKey = Object.keys(state.offscreen).find((key) => sameName(key, name));
    if (args.clear === true) {
      if (existingKey) delete state.offscreen[existingKey];
      await saveSimulation(state);
      return { result: ok(`${name} is no longer tracked off-screen.`), media: [] };
    }
    const where = str(args.where).trim().slice(0, 200);
    if (!where) throw new Error("where is required unless clear is true.");
    if (existingKey && existingKey !== name) delete state.offscreen[existingKey];
    state.offscreen[name] = {
      where,
      ...(str(args.doing).trim() ? { doing: str(args.doing).trim().slice(0, 200) } : {}),
      ...(str(args.until).trim() ? { until: str(args.until).trim().slice(0, 120) } : {}),
      ...(sceneStamp() ? { updatedAt: sceneStamp() } : {}),
    };
    await saveSimulation(state);
    return { result: ok(`Off-screen: ${name} is at ${where}.`), media: [] };
  }

  // ── Minds: knowledge, wants, status ──

  /** The ledger name for a character as the model gave it: the card or tracker name when it matches, else as given. */
  const personName = (raw: string) => findCharacter(raw)?.name ?? raw.trim().slice(0, 80);
  const requirePerson = (args: Record<string, unknown>) => {
    const raw = str(args.character).trim();
    if (!raw) throw new Error("character is required.");
    return personName(raw);
  };
  /** The key already used for this person in a per-person record, so case and spelling do not fork a ledger. */
  const keyFor = <T>(record: Record<string, T>, name: string) => findKey(record, name) ?? name;

  async function learnTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const name = requirePerson(args);
    const fact = str(args.fact).trim().slice(0, 300);
    if (!fact) throw new Error("fact is required.");
    const state = await loadSimulation();
    const key = keyFor(state.beliefs, name);
    const list = state.beliefs[key] ?? [];
    if (list.some((entry) => entry.fact.toLowerCase() === fact.toLowerCase()))
      return { result: ok(`${key} already knows that.`), media: [] };
    let id = "";
    do
      id = `k${randomInt(0, 36 ** 3)
        .toString(36)
        .padStart(3, "0")}`;
    while (list.some((entry) => entry.id === id));
    const entry: ReagentBelief = {
      id,
      fact,
      ...(str(args.source).trim() ? { source: str(args.source).trim().slice(0, 120) } : {}),
      ...(args.secret === true ? { secret: true } : {}),
      ...(args.wrong === true ? { wrong: true } : {}),
      ...(sceneStamp() ? { at: sceneStamp() } : {}),
    };
    state.beliefs[key] = [...list, entry].slice(-80);
    await saveSimulation(state);
    return {
      result: ok(
        `${key} now ${entry.wrong ? "believes (wrongly)" : "knows"}${entry.secret ? ", and keeps to themselves" : ""}: ${fact} [${id}]`,
      ),
      media: [],
    };
  }

  async function knowsTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const name = requirePerson(args);
    const about = str(args.about).trim().toLowerCase();
    const state = await loadSimulation();
    const key = findKey(state.beliefs, name);
    const list = key ? state.beliefs[key]! : [];
    const terms = about.split(/\s+/).filter((term) => term.length > 1);
    const matches = about
      ? list.filter((entry) => {
          const hay = `${entry.fact} ${entry.source ?? ""}`.toLowerCase();
          return hay.includes(about) || terms.some((term) => hay.includes(term));
        })
      : list;
    // The ledger only holds what was recorded since it started. Everything in the chat that the
    // person was present for, they know too, so an empty ledger is not ignorance: look in the chat.
    let fromChat: Array<{ index: number; speaker: string; snippet: string }> = [];
    if (about && !matches.length) {
      try {
        const transcript = await loadTranscript();
        fromChat = transcript
          .map((entry) => {
            const hay = entry.content.toLowerCase();
            const score = (hay.includes(about) ? 3 : 0) + terms.filter((term) => hay.includes(term)).length;
            return { entry, score };
          })
          .filter((item) => item.score > 0)
          .sort((a, b) => b.score - a.score || b.entry.index - a.entry.index)
          .slice(0, 5)
          .map(({ entry }) => {
            const at = Math.max(0, entry.content.toLowerCase().indexOf(terms[0] ?? about));
            const start = Math.max(0, at - MESSAGE_SNIPPET / 3);
            return {
              index: entry.index,
              speaker: entry.speaker,
              snippet: `${start > 0 ? "…" : ""}${entry.content.slice(start, start + MESSAGE_SNIPPET)}${
                start + MESSAGE_SNIPPET < entry.content.length ? "…" : ""
              }`,
            };
          });
      } catch {
        /* no transcript here */
      }
    }
    const who = key ?? name;
    const note = !about
      ? undefined
      : matches.length
        ? undefined
        : fromChat.length
          ? `Nothing recorded for ${who}, but it came up in the chat and they know what they were there for. Treat it as known unless they were absent for it, and learn() it to record it.`
          : `Nothing recorded for ${who} and nothing about it in the chat: they do not know it. They cannot react to it, mention it or act on it until they learn it.`;
    return {
      result: ok(
        JSON.stringify({
          character: who,
          knows: matches.map((entry) => ({
            id: entry.id,
            fact: entry.fact,
            ...(entry.source ? { source: entry.source } : {}),
            ...(entry.wrong ? { wrong: true } : {}),
            ...(entry.secret ? { secret: true } : {}),
          })),
          ...(fromChat.length ? { fromChat } : {}),
          ...(note ? { note } : {}),
        }),
      ),
      media: [],
    };
  }

  async function forgetTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const name = requirePerson(args);
    const id = str(args.id).trim();
    const state = await loadSimulation();
    const key = findKey(state.beliefs, name);
    const index = key ? state.beliefs[key]!.findIndex((entry) => entry.id === id) : -1;
    if (!key || index < 0) throw new Error(`No ledger entry ${id} for ${name}.`);
    const [removed] = state.beliefs[key]!.splice(index, 1);
    if (!state.beliefs[key]!.length) delete state.beliefs[key];
    await saveSimulation(state);
    return { result: ok(`${key} no longer knows: ${removed!.fact}`), media: [] };
  }

  async function setObjectiveTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const name = requirePerson(args);
    const want = str(args.want).trim().slice(0, 200);
    if (!want) throw new Error("want is required.");
    const state = await loadSimulation();
    const key = keyFor(state.objectives, name);
    state.objectives[key] = {
      want,
      ...(str(args.obstacle).trim() ? { obstacle: str(args.obstacle).trim().slice(0, 200) } : {}),
      ...(str(args.tactic).trim() ? { tactic: str(args.tactic).trim().slice(0, 200) } : {}),
      ...(sceneStamp() ? { since: sceneStamp() } : {}),
    };
    await saveSimulation(state);
    return {
      result: ok(
        `${key} wants: ${want}${state.objectives[key]!.tactic ? ` (tactic: ${state.objectives[key]!.tactic})` : ""}`,
      ),
      media: [],
    };
  }

  async function tacticResultTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const name = requirePerson(args);
    const result = str(args.result).trim();
    if (result !== "worked" && result !== "failed") throw new Error("result must be worked or failed.");
    const state = await loadSimulation();
    const key = findKey(state.objectives, name);
    if (!key) throw new Error(`${name} has no objective; set_objective first.`);
    const objective = state.objectives[key]!;
    const next = str(args.next_tactic).trim().slice(0, 200);
    if (result === "failed") {
      if (objective.tactic) objective.tried = [...(objective.tried ?? []), objective.tactic].slice(-6);
      if (next) objective.tactic = next;
      else delete objective.tactic;
    } else if (next) objective.tactic = next;
    await saveSimulation(state);
    return {
      result: ok(
        result === "failed"
          ? `${key}'s tactic failed. ${next ? `Now: ${next}.` : "No plan for now; they improvise or stall."}`
          : `${key}'s tactic worked${next ? `; next: ${next}` : ""}.`,
      ),
      media: [],
    };
  }

  async function dropObjectiveTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const name = requirePerson(args);
    const state = await loadSimulation();
    const key = findKey(state.objectives, name);
    if (!key) return { result: ok(`${name} had no objective.`), media: [] };
    const was = state.objectives[key]!.want;
    delete state.objectives[key];
    await saveSimulation(state);
    return {
      result: ok(`${key} no longer wants: ${was}${str(args.why).trim() ? ` (${str(args.why).trim()})` : ""}`),
      media: [],
    };
  }

  async function setStandingTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const name = requirePerson(args);
    const toward = personName(str(args.toward));
    const level = str(args.level).trim();
    if (!toward) throw new Error("toward is required.");
    if (level !== "high" && level !== "low" && level !== "equal") throw new Error("level must be high, low or equal.");
    const state = await loadSimulation();
    const key = keyFor(state.status, name);
    const list = (state.status[key] ?? []).filter((entry) => !sameName(entry.toward, toward));
    list.push({ toward, level, ...(str(args.note).trim() ? { note: str(args.note).trim().slice(0, 160) } : {}) });
    state.status[key] = list.slice(-8);
    await saveSimulation(state);
    return { result: ok(`${key} plays ${level} to ${toward}.`), media: [] };
  }

  // ── Affect ──

  async function appraiseTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const name = requirePerson(args);
    const event = str(args.event).trim().slice(0, 300);
    if (!event) throw new Error("event is required.");
    const agency = str(args.agency).trim();
    if (agency !== "self" && agency !== "other" && agency !== "nobody")
      throw new Error("agency must be self, other or nobody.");
    const about = str(args.about).trim().toLowerCase();
    if (about && !APPRAISAL_STAKES.includes(about as AppraisalStake))
      throw new Error(`about must be one of: ${APPRAISAL_STAKES.join(", ")}.`);
    const appraisal = appraiseEvent({
      impact: num(args.impact, 0),
      agency,
      expected: args.expected === true,
      control: num(args.control, 50),
      about: (about || "goal") as AppraisalStake,
      meant: args.meant === true,
      prospect: args.prospect === true,
    });
    const state = await loadSimulation();
    // Moods fade by the clock set_scene advances. Without that tool nothing would ever move it,
    // so each new feeling counts as a beat and the older ones fade behind it.
    if (!deps.settings.tools.simulation) state.tick += 1;
    const key = keyFor(state.moods, name);
    const stamp = sceneStamp();
    // Their own way of carrying this kind of feeling, in place of one answer for everybody who feels it.
    const kind = mannerKindFor(appraisal.emotion);
    const isCard = deps.characters.some((entry) => sameName(entry.name, name));
    const own = kind ? mannerOf(state, name, { talk: !isCard })[kind] : undefined;
    const shows = appraisal.intensity > 0 ? drawShowLevel(appraisal.intensity, roll) : "nothing";
    state.moods[key] = {
      ...appraisal,
      ...(own ? { tendency: own } : {}),
      cause: event,
      shows,
      atTick: state.tick,
      ...(stamp ? { atTime: stamp } : {}),
    };
    await saveSimulation(state);
    const row = findTrackerRow(name);
    if (row && appraisal.intensity >= 25) {
      const update = buildPresentCharacterUpdate(row.characterId, row.name, {
        emotion: appraisal.emotion,
        emotionCause: event,
      });
      if (update) {
        deps.onStatusPatch(update);
        Object.assign(row, update);
      }
    }
    return {
      result: ok(
        JSON.stringify({
          character: key,
          emotion: appraisal.emotion,
          intensity: appraisal.intensity,
          shows,
          surface: SHOW_LEVEL_NOTES[shows],
          ...(shows === "shows" || shows === "takes over" ? { their_way: own ?? appraisal.tendency } : {}),
          note: "This is what they feel and how much of it is visible, as it fell. It is never stated, and it does not replace what they were already doing or after.",
        }),
      ),
      media: [],
    };
  }

  async function moodCheckTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const raw = str(args.character).trim();
    const state = await loadSimulation();
    const entries = Object.entries(state.moods)
      .filter(([name]) => !raw || sameName(name, personName(raw)))
      .map(([name, mood]) => {
        const now = decayedReagentMood(mood, state.tick);
        return {
          character: name,
          reads: moodWord(now),
          emotion: now.emotion,
          intensity: now.intensity,
          ...(now.shows ? { shows: now.shows } : {}),
          their_way: now.tendency,
          cause: now.cause,
        };
      });
    return { result: ok(JSON.stringify({ moods: entries })), media: [] };
  }

  async function setMannerTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const name = requirePerson(args);
    const state = await loadSimulation();
    const isCard = deps.characters.some((entry) => sameName(entry.name, name));
    const manner = mannerOf(state, name, { talk: !isCard });
    for (const kind of [...REAGENT_MANNER_KINDS, "talk"] as const) {
      const value = str(args[kind]).trim();
      if (value) manner[kind] = value.slice(0, 200);
    }
    await saveSimulation(state);
    return { result: ok(JSON.stringify({ character: keyFor(state.manners, name), ways: manner })), media: [] };
  }

  // ── Speech ──

  async function setVoiceTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const name = requirePerson(args);
    const state = await loadSimulation();
    const key = keyFor(state.voices, name);
    const voice: ReagentVoice = { ...(state.voices[key] ?? {}) };
    for (const field of ["register", "sentences", "fillers", "avoids", "quirks"] as const) {
      const value = str(args[field]).trim();
      if (value) voice[field] = value.slice(0, 160);
    }
    if (typeof args.disfluency === "number" && Number.isFinite(args.disfluency))
      voice.disfluency = Math.max(0, Math.min(1, args.disfluency));
    if (!Object.keys(voice).length) throw new Error("Give at least one voice field.");
    state.voices[key] = voice;
    await saveSimulation(state);
    return { result: ok(`${key}'s voice: ${voiceSummary(voice)}`), media: [] };
  }

  async function turnShapeTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const name = requirePerson(args);
    const addressing = str(args.addressing).trim() ? personName(str(args.addressing)) : "";
    const state = await loadSimulation();
    const moodKey = findKey(state.moods, name);
    const mood = moodKey ? decayedReagentMood(state.moods[moodKey]!, state.tick) : null;
    const statusKey = findKey(state.status, name);
    const status = statusKey
      ? (state.status[statusKey]!.find((entry) => addressing && sameName(entry.toward, addressing))?.level ?? null)
      : null;
    const objectiveKey = findKey(state.objectives, name);
    const tactic = objectiveKey ? state.objectives[objectiveKey]!.tactic : undefined;
    const shape = drawTurnShape({ mood, status, hasTactic: !!tactic }, (max) => randomInt(0, max));
    const voiceKey = findKey(state.voices, name);
    const voice = voiceKey ? state.voices[voiceKey]! : null;
    const spoken = shape !== "silence";
    const rough = spoken && typeof voice?.disfluency === "number" && roll(100) < voice.disfluency * 100;
    const mannerKey = findKey(state.manners, name);
    const talk = mannerKey ? state.manners[mannerKey]!.talk : undefined;
    return {
      result: ok(
        JSON.stringify({
          character: name,
          shape,
          note: TURN_SHAPE_NOTES[shape],
          ...(shape === "pursue tactic" && tactic ? { tactic } : {}),
          ...(voice ? { voice: voiceSummary(voice) } : {}),
          ...(talk ? { talks: talk } : {}),
          ...(rough
            ? {
                rough: drawRoughness(roll),
                rough_note:
                  "This line comes out rough in this form, once. It is in the grammar and the order of the words: no dots, no trailing off, no stammered letters.",
              }
            : spoken && voice?.disfluency !== undefined
              ? { rough: "no: this line comes out clean" }
              : {}),
        }),
      ),
      media: [],
    };
  }

  async function meanVsSayTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const name = requirePerson(args);
    const means = str(args.means).trim().slice(0, 200);
    const says = str(args.says).trim().slice(0, 300);
    if (!means || !says) throw new Error("means and says are required.");
    const state = await loadSimulation();
    const key = keyFor(state.subtext, name);
    const stamp = sceneStamp();
    state.subtext[key] = { means, says, ...(stamp ? { at: stamp } : {}) };
    await saveSimulation(state);
    return { result: ok(`Write only what ${key} says: ${says}`), media: [] };
  }

  // ── Ambient ──

  async function scenePressureTool(): Promise<ReagentToolOutcome> {
    const state = await loadSimulation();
    const chance = randomInt(0, 100);
    if (chance < 65) {
      const habits: string[] = [];
      for (const row of tracker) {
        const content = await readFile(join(deps.workspaceDir, dossierRelPath(row.name)), "utf8").catch(() => "");
        for (const line of content.split("\n")) {
          const match = line.match(/\[habit\]\s*(.+)$/);
          if (match) habits.push(`${row.name}: ${match[1]!.trim()}`);
        }
      }
      const habit = habits.length ? habits[randomInt(0, habits.length)] : null;
      return {
        result: ok(
          JSON.stringify({
            draw: "nothing",
            note: "Nothing happens. Maintenance, a wait, a chore; conversation only if someone has a reason.",
            ...(habit ? { habit } : {}),
          }),
        ),
        media: [],
      };
    }
    if (chance < 85) {
      return {
        result: ok(
          JSON.stringify({
            draw: "friction",
            what: drawFriction(roll),
            note: "A kind of thing; the particulars are whatever this place and these people make of it. Small and unresolved; it costs a minute, not a scene.",
          }),
        ),
        media: [],
      };
    }
    const sources: string[] = [];
    for (const thread of state.threads)
      sources.push(`thread comes due: ${thread.what}${thread.who ? ` (${thread.who})` : ""}`);
    for (const [name, entry] of Object.entries(state.offscreen))
      sources.push(`${name} turns up, calls or texts from ${entry.where}`);
    if (!sources.length) sources.push("someone unexpected at the door or on the phone", "the weather closes in");
    return {
      result: ok(
        JSON.stringify({
          draw: "interruption",
          what: sources[randomInt(0, sources.length)],
          note: "It arrives with its own timing and wants; nobody is ready for it.",
        }),
      ),
      media: [],
    };
  }

  // ── Ask the user ──

  async function askUserTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const question = str(args.question).trim().slice(0, 600);
    if (!question) throw new Error("question is required.");
    const options = (Array.isArray(args.options) ? args.options : [])
      .map((entry) => String(entry).trim().slice(0, 160))
      .filter(Boolean)
      .slice(0, 6);
    const context = str(args.context).trim().slice(0, 800);
    if (!deps.sendEvent) throw new Error("Nobody is there to answer in this run.");
    const { request, outcome } = createQuestion(
      { chatId: deps.chatId, question, options, ...(context ? { context } : {}) },
      deps.signal,
    );
    deps.sendEvent({ type: "reagent_question", data: request });
    const result = await outcome;
    const record: ReagentQuestionRecord = {
      id: request.id,
      question,
      options,
      answer: result.status === "answered" ? result.answer : null,
      at: new Date().toISOString(),
    };
    await chats
      .patchMetadata(deps.chatId, (current) => ({
        ...current,
        [REAGENT_QUESTIONS_METADATA_KEY]: [...readReagentQuestions(current), record].slice(-REAGENT_QUESTION_HISTORY),
      }))
      .catch((error) => logger.warn(error, "[reagent] Could not keep the question history for chat %s", deps.chatId));
    if (result.status !== "answered") {
      return {
        result: ok(
          JSON.stringify({
            answered: false,
            status: result.status,
            note: "No answer. Go on with your best reading of it and do not ask this again in this reply.",
          }),
        ),
        media: [],
      };
    }
    const picked = options.findIndex((option) => option === result.answer);
    return {
      result: ok(
        JSON.stringify({ answered: true, answer: result.answer, ...(picked >= 0 ? { pickedOption: picked + 1 } : {}) }),
      ),
      media: [],
    };
  }

  // ── Noodle ──

  const noodleReader = createReagentNoodleReader(deps.db);
  const queuedNoodle: Record<ReagentNoodleLimit, number> = {
    post: 0,
    reply: 0,
    like: 0,
    repost: 0,
    vote: 0,
    follow: 0,
    change: 0,
  };

  /** The character acting and the account they act as. */
  async function noodleActor(args: Record<string, unknown>) {
    const character = findCharacter(str(args.character));
    if (!character) {
      throw new Error(
        `Say which character: ${deps.characters.map((entry) => entry.name).join(", ") || "none in this chat"}.`,
      );
    }
    if (!deps.characters.some((entry) => entry.id === character.id))
      throw new Error(`${character.name} is not one of this chat's characters; only they can act on Noodle here.`);
    return { character, account: await noodleAccountOf(deps.db, character) };
  }

  /** Queues an action, spending its allowance. */
  function queueNoodle(action: ReagentNoodleAction): string {
    if (!deps.onNoodleAction) throw new Error("Noodle is not available in this chat.");
    const limit = noodleLimitOf(action.kind);
    if (queuedNoodle[limit] >= REAGENT_NOODLE_LIMITS[limit])
      throw new Error(
        `That is as many as one reply gets (${REAGENT_NOODLE_LIMITS[limit]}). Leave it for another time.`,
      );
    queuedNoodle[limit] += 1;
    deps.onNoodleAction(action);
    return "Queued. It goes out when this reply is saved.";
  }

  /** A picture from the workspace, checked now so the post cannot fail for it later. */
  async function noodlePicture(raw: unknown): Promise<string | undefined> {
    const path = str(raw).trim();
    if (!path) return undefined;
    const { absolute } = resolveReagentPath(path, pathOptions(false));
    const kind = classifyFileKind(absolute);
    if (kind === "video") throw new Error("Noodle posts take pictures only, not video.");
    if (kind !== "image") throw new Error("That is not a picture. Use the path of a draft from generate_image.");
    const info = await stat(absolute).catch(() => null);
    if (!info?.isFile()) throw new Error(`No picture at ${path}.`);
    if (info.size > REAGENT_MAX_IMAGE_BYTES) throw new Error("The picture is larger than 20 MB.");
    return absolute;
  }

  const said = (name: string, handle: string, what: string, note: string) =>
    ({ result: ok(`${name} (@${handle}) ${what}. ${note}`), media: [] }) satisfies ReagentToolOutcome;

  async function noodleFeedTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const text = await noodleReader.feed({
      ...(args.limit !== undefined ? { limit: num(args.limit, 12) } : {}),
      ...(str(args.author).trim() ? { author: str(args.author) } : {}),
    });
    return { result: ok(clip(text)), media: [] };
  }

  async function readNoodlePostTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    return { result: ok(clip(await noodleReader.read(str(args.post)))), media: [] };
  }

  async function noodleProfileTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const who = str(args.who).trim();
    const target = who ? await noodleReader.findAccount(who) : (await noodleActor(args)).account;
    if (!target) throw new Error(`Nobody called ${who} on Noodle.`);
    return { result: ok(clip(await noodleReader.profile(target))), media: [] };
  }

  async function noodleNotificationsTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const { account } = await noodleActor(args);
    return { result: ok(clip(await noodleReader.notifications(account))), media: [] };
  }

  async function noodlePostTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const content = str(args.content).trim();
    if (!content) throw new Error("content is required.");
    if (content.length > 1000) throw new Error("Posts are short: keep it under 1000 characters.");
    const { character, account } = await noodleActor(args);
    const quote = str(args.quote).trim();
    if (quote) {
      const problem = await noodleReader.checkTarget(quote);
      if (problem) throw new Error(problem);
    }
    let poll: { question: string; options: string[] } | undefined;
    if (args.poll !== undefined && args.poll !== null) {
      const parsed = noodlePollInputSchema.safeParse(args.poll);
      if (!parsed.success) throw new Error("A poll needs a question and two to four different options.");
      poll = parsed.data;
    }
    const imagePath = await noodlePicture(args.image);
    const note = queueNoodle({
      kind: "post",
      accountId: account.id,
      content,
      ...(quote ? { quotePostId: quote } : {}),
      ...(poll ? { poll } : {}),
      ...(imagePath ? { imagePath } : {}),
    });
    return said(
      character.name,
      account.handle,
      `posts${poll ? " a poll" : ""}${imagePath ? " with a picture" : ""}`,
      note,
    );
  }

  async function noodleReplyTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const content = str(args.content).trim();
    const postId = str(args.post).trim();
    if (!content || !postId) throw new Error("post and content are required.");
    if (content.length > 600) throw new Error("Comments are short: keep it under 600 characters.");
    const { character, account } = await noodleActor(args);
    const replyTo = str(args.reply_to).trim();
    const problem = await noodleReader.checkTarget(postId, replyTo || undefined);
    if (problem) throw new Error(problem);
    const imagePath = await noodlePicture(args.image);
    const note = queueNoodle({
      kind: "reply",
      accountId: account.id,
      postId,
      content,
      ...(replyTo ? { parentInteractionId: replyTo } : {}),
      ...(imagePath ? { imagePath } : {}),
    });
    return said(character.name, account.handle, `replies${imagePath ? " with a picture" : ""}`, note);
  }

  /** Like and repost share their checks: the post exists and this character has not done it already. */
  const noodleTouchTool =
    (kind: "like" | "repost") =>
    async (args: Record<string, unknown>): Promise<ReagentToolOutcome> => {
      const postId = str(args.post).trim();
      if (!postId) throw new Error("post is required.");
      const { character, account } = await noodleActor(args);
      const problem = await noodleReader.checkTarget(postId);
      if (problem) throw new Error(problem);
      if (await noodleReader.hasInteraction(account.id, postId, kind))
        throw new Error(`${character.name} already did that.`);
      return said(
        character.name,
        account.handle,
        kind === "like" ? "likes it" : "reposts it",
        queueNoodle({ kind, accountId: account.id, postId }),
      );
    };

  async function noodleVoteTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const postId = str(args.post).trim();
    if (!postId) throw new Error("post is required.");
    const { character, account } = await noodleActor(args);
    const checked = await noodleReader.checkVote(account.id, postId, str(args.option));
    if (typeof checked === "string") throw new Error(checked);
    return said(
      character.name,
      account.handle,
      "votes",
      queueNoodle({ kind: "vote", accountId: account.id, postId, optionId: checked.optionId }),
    );
  }

  async function noodleFollowTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const { character, account } = await noodleActor(args);
    const target = await noodleReader.findAccount(str(args.who));
    if (!target) throw new Error(`Nobody called ${str(args.who).trim()} on Noodle.`);
    if (target.id === account.id) throw new Error("They cannot follow themselves.");
    const followed = args.follow !== false;
    const already = (account.settings.social.followingAccountIds ?? []).includes(target.id);
    if (followed === already)
      throw new Error(`${character.name} ${already ? "already follows" : "does not follow"} ${target.displayName}.`);
    return said(
      character.name,
      account.handle,
      `${followed ? "follows" : "unfollows"} ${target.displayName}`,
      queueNoodle({ kind: "follow", accountId: account.id, targetAccountId: target.id, followed }),
    );
  }

  async function noodleEditTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const content = str(args.content).trim();
    if (!content) throw new Error("content is required.");
    const { character, account } = await noodleActor(args);
    const interactionId = str(args.comment).trim() || undefined;
    const postId = str(args.post).trim() || undefined;
    const problem = await noodleReader.checkOwned(account.id, postId, interactionId);
    if (problem) throw new Error(problem);
    return said(
      character.name,
      account.handle,
      `edits their ${interactionId ? "comment" : "post"}`,
      queueNoodle({ kind: "edit", accountId: account.id, content, postId, interactionId }),
    );
  }

  async function noodleDeleteTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const { character, account } = await noodleActor(args);
    const interactionId = str(args.comment).trim() || undefined;
    const postId = str(args.post).trim() || undefined;
    const undo = str(args.undo).trim();
    if (undo === "like" || undo === "repost") {
      if (!postId) throw new Error("post is required.");
      if (!(await noodleReader.hasInteraction(account.id, postId, undo)))
        throw new Error(`${character.name} has not given that ${undo}.`);
      return said(
        character.name,
        account.handle,
        `takes back their ${undo}`,
        queueNoodle({ kind: undo === "like" ? "unlike" : "unrepost", accountId: account.id, postId }),
      );
    }
    const problem = await noodleReader.checkOwned(account.id, postId, interactionId);
    if (problem) throw new Error(problem);
    return said(
      character.name,
      account.handle,
      `deletes their ${interactionId ? "comment" : "post"}`,
      queueNoodle({ kind: "delete", accountId: account.id, postId, interactionId }),
    );
  }

  async function noodleSetProfileTool(args: Record<string, unknown>): Promise<ReagentToolOutcome> {
    const bio = typeof args.bio === "string" ? args.bio.trim() : undefined;
    const location = typeof args.location === "string" ? args.location.trim() : undefined;
    if (bio === undefined && location === undefined) throw new Error("Give a bio or a location.");
    const { character, account } = await noodleActor(args);
    return said(
      character.name,
      account.handle,
      "updates their profile",
      queueNoodle({
        kind: "profile",
        accountId: account.id,
        ...(bio !== undefined ? { bio } : {}),
        ...(location !== undefined ? { location } : {}),
      }),
    );
  }

  const imageTool =
    (name: keyof ReagentImageTools) =>
    async (args: Record<string, unknown>): Promise<ReagentToolOutcome> => {
      if (!deps.images) throw new Error("Pictures are not available in this chat.");
      const outcome = await deps.images[name](args);
      return { result: ok(outcome.text), media: outcome.media ?? [] };
    };

  const handlers: Record<string, (args: Record<string, unknown>) => Promise<ReagentToolOutcome>> = {
    image_guide: imageTool("guide"),
    generate_image: imageTool("generate"),
    view_image: imageTool("view"),
    list_images: imageTool("list"),
    send_image: imageTool("send"),
    ask_user: askUserTool,
    ...Object.fromEntries(
      CHASTER_TOOLS.map((tool) => [
        tool.function.name,
        async (args: Record<string, unknown>): Promise<ReagentToolOutcome> => {
          const run = deps.chaster?.[tool.function.name];
          if (!run) throw new Error("Chaster is not available in this chat.");
          const outcome = await run(args);
          return { result: ok(clip(outcome.text)), media: outcome.media ?? [] };
        },
      ]),
    ),
    noodle_feed: noodleFeedTool,
    read_noodle_post: readNoodlePostTool,
    noodle_profile: noodleProfileTool,
    noodle_notifications: noodleNotificationsTool,
    noodle_post: noodlePostTool,
    noodle_reply: noodleReplyTool,
    noodle_like: noodleTouchTool("like"),
    noodle_repost: noodleTouchTool("repost"),
    noodle_vote: noodleVoteTool,
    noodle_follow: noodleFollowTool,
    noodle_edit: noodleEditTool,
    noodle_delete: noodleDeleteTool,
    noodle_set_profile: noodleSetProfileTool,
    learn: learnTool,
    knows: knowsTool,
    forget: forgetTool,
    set_objective: setObjectiveTool,
    tactic_result: tacticResultTool,
    drop_objective: dropObjectiveTool,
    set_status: setStandingTool,
    appraise: appraiseTool,
    mood_check: moodCheckTool,
    set_manner: setMannerTool,
    set_voice: setVoiceTool,
    turn_shape: turnShapeTool,
    mean_vs_say: meanVsSayTool,
    scene_pressure: scenePressureTool,
    list_characters: listCharactersTool,
    add_character: addCharacterTool,
    remove_character: removeCharacterTool,
    note_character: noteCharacterTool,
    read_character_notes: readCharacterNotesTool,
    set_scene: setSceneTool,
    resolve_chance: resolveChanceTool,
    pick_random: pickRandomTool,
    consider: considerTool,
    add_thread: addThreadTool,
    resolve_thread: resolveThreadTool,
    set_whereabouts: setWhereaboutsTool,
    read_file: readFileTool,
    list_dir: listDirTool,
    write_file: writeFileTool,
    edit_file: editFileTool,
    delete_file: deleteFileTool,
    update_memory: updateMemoryTool,
    search_messages: searchMessagesTool,
    read_messages: readMessagesTool,
    set_character_status: setStatusTool,
    lookup_lorebook: lookupLorebookTool,
    write_lorebook_entry: writeLorebookEntryTool,
    fetch_url: fetchUrlTool,
    web_search: webSearchTool,
    run_command: runCommandTool,
  };

  function ok(result: string): ToolExecutionResult {
    return { toolCallId: "", name: "", result, success: true };
  }
  function fail(message: string): ToolExecutionResult {
    return { toolCallId: "", name: "", result: JSON.stringify({ error: message }), success: false };
  }

  return {
    async execute(call: LLMToolCall): Promise<ReagentToolOutcome & { activity: ReagentActivityEntry }> {
      const started = Date.now();
      let args: Record<string, unknown> = {};
      let outcome: ReagentToolOutcome;
      try {
        const parsed: unknown = JSON.parse(call.function.arguments || "{}");
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
          throw new Error("Arguments must be a JSON object.");
        args = parsed as Record<string, unknown>;
        const handler = handlers[call.function.name];
        if (!handler) throw new Error(`Unknown REagent tool: ${call.function.name}`);
        outcome = await handler(args);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.debug("[reagent] %s failed: %s", call.function.name, message);
        outcome = { result: fail(message), media: [] };
      }
      outcome.result = { ...outcome.result, toolCallId: call.id, name: call.function.name };
      const activity: ReagentActivityEntry = {
        id: newId(),
        tool: call.function.name,
        args: clipArgs(args),
        result: clip(outcome.result.result, 4_000),
        ok: outcome.result.success,
        durationMs: Date.now() - started,
        ...(outcome.media.length ? { media: outcome.media.map(({ kind, name }) => ({ kind, name })) } : {}),
        ...(outcome.approval ? { approval: outcome.approval } : {}),
      };
      return { ...outcome, activity };
    },
  };
}

function clipArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    out[key] = typeof value === "string" && value.length > 1_500 ? `${value.slice(0, 1_500)}…` : value;
  }
  return out;
}
