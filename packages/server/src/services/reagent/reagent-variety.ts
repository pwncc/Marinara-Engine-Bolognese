// ──────────────────────────────────────────────
// REagent variety: where the server's dice replace the model's first idea.
//
// A model asked what happens next answers with the likeliest thing, every time, and a long chat
// then copies its own earlier answers. Sampling settings are not ours to turn, so variety comes from
// two other places: draws that carry meaning (a person's own way of carrying a feeling, how much of
// it shows, what form a rough line takes, which of several stated continuations happens), and a
// count of what the recent replies have already worn out.
//
// Draws are specifications, not noise: a random word in the prompt barely moves a strong model,
// while a drawn trait it has to write from does.
// ──────────────────────────────────────────────

import {
  REAGENT_MANNER_KINDS,
  type ReagentManner,
  type ReagentMannerKind,
  type ReagentShowLevel,
} from "@marinara-engine/shared";

/** Returns an integer in [0, max). */
export type Roll = (max: number) => number;

const pick = <T>(list: readonly T[], roll: Roll): T => list[roll(list.length)]!;

// ── A person's own way ──
// Behaviour, never a line of speech: a quoted example would be copied into every reply.

const MANNERS: Record<ReagentMannerKind | "talk", readonly string[]> = {
  uneasy: [
    "gets exact: dates, amounts, the precise order things happened in",
    "talks more and faster, about something next to the subject",
    "finds a job for their hands and does it thoroughly",
    "makes the joke first, at their own expense, and carries straight on",
    "goes formal: full sentences, politeness, the other person's name",
    "turns prickly and picks at a small unrelated thing",
    "agrees quickly with whatever is said so that it can be over",
    "asks practical questions about what happens next",
    "says the awkward thing outright, flatly, and waits",
    "goes literal and answers only the exact words that were asked",
    "laughs, too early or a beat late",
    "gets generous: offers food, a seat, help nobody asked for",
    "holds very still and lets the other person fill the gap",
    "becomes busy with a phone, a bag, a drawer, and answers from there",
    "explains how it came about, step by step, at more length than anyone wanted",
    "gets stubborn about a detail and will not let it be wrong",
    "changes position: stands, sits, goes to the window, the sink, the door",
    "lowers their voice and slows down, as if the room had other people in it",
    "turns the question round onto the other person and keeps it there",
    "acts as if nothing happened and picks up the earlier topic exactly where it was",
    "gets cheerful in a way that is slightly too even",
    "states what they will do about it, as a plan, and starts",
    "goes quiet and looks straight at the other person",
    "complains about something else entirely: the heat, a noise, their day",
  ],
  cross: [
    "goes very polite and very brief",
    "gets loud quickly and is over it quickly",
    "says nothing now and brings it up hours later, worded carefully",
    "tidies; slams nothing, but everything is put down precisely",
    "gets sarcastic and then dislikes having been",
    "argues the facts point by point and wants each one conceded",
    "leaves to do something that suddenly needs doing",
    "says what is wrong in one plain sentence and expects an answer",
    "laughs, not kindly",
    "goes on as before but stops volunteering anything",
    "takes it out on a task: scrubs, walks fast, types hard",
    "asks questions they already know the answers to",
    "gets slow and deliberate, and explains as if to a child",
    "makes it about a principle rather than about themselves",
    "swears, at the situation rather than the person",
    "keeps score aloud: this time, the last time, the time before",
    "becomes extremely reasonable, which is worse",
    "eats, smokes, drinks or checks something before they answer",
    "withdraws a small kindness they would normally do without thinking",
    "tells a third person about it, at length, rather than the one concerned",
    "goes blunt: no softening words, no explanations",
    "teases with an edge and watches how it lands",
  ],
  low: [
    "keeps to the routine, a little more carefully than usual",
    "talks about the practical parts and nothing else",
    "wants sleep: yawns, lies down, puts everything off",
    "gets very kind to other people and waves off anything aimed at them",
    "goes for a walk, a drive, an errand that did not need doing",
    "says it once, plainly, and does not want it discussed",
    "makes dry jokes about it",
    "eats nothing, or eats something childish",
    "wants company in the room but not conversation",
    "works: longer, later, on something that could wait",
    "gets irritable about small things and apologises for each",
    "asks about other people's day and listens to all of it",
    "tidies or sorts something that has been untouched for months",
    "talks about some other time, before, as if that were the subject",
    "goes slack: the cup unwashed, the same clothes, tasks left half done",
    "cries easily and without fuss, and keeps doing what they were doing",
    "watches or scrolls something they are not following",
    "becomes agreeable about everything, with no preferences",
    "stays near whoever is there, underfoot, without saying why",
    "decides something abruptly: cancels, books, throws something out",
  ],
  glad: [
    "teases; the fonder, the ruder",
    "feeds people, fixes things, carries things",
    "says it straight out, once, and is embarrassed by nothing",
    "gets talkative and goes off on tangents",
    "goes quiet and stays close",
    "touches: a shoulder, a sleeve, a shove in passing",
    "makes plans out loud, for later today, for next month",
    "brings up a small thing the other person said long ago",
    "gets competitive and playful, turns things into bets and games",
    "sings, hums, whistles, drums on things",
    "becomes bossy in the other person's interest",
    "hides it under a complaint that fools nobody",
    "laughs easily, at things that are barely jokes",
    "gives things: lends, hands over, saves the last one",
    "asks a lot of questions and wants the long answers",
    "does their ordinary tasks faster and less carefully",
    "is physically restless: cannot sit, paces, starts things",
    "lets a silence go on comfortably and does not fill it",
    "tells people about it who did not ask",
    "gets generous with time: stays later, walks the long way, stops checking the clock",
  ],
  talk: [
    "finishes sentences; speaks in whole thoughts even when upset",
    "starts in the middle, as if the listener had heard the first half",
    "names things exactly: brands, street names, what time it was",
    "asks instead of telling; much of what they say ends as a question",
    "runs clauses together and rarely comes to a full stop",
    "uses few words and lets gestures do the rest",
    "comes at a subject through a story about someone else",
    "repeats the other person's last words back before answering",
    "understates everything, good and bad, by a wide margin",
    "exaggerates for effect and knows it",
    "corrects themselves mid-sentence to get a word right",
    "talks to objects, animals and themselves as readily as to people",
    "swears casually and without heat",
    "never swears; has mild substitutes of their own",
    "speaks in instructions and suggestions",
    "drops subjects and small words; telegraphic",
    "uses the listener's name more than people usually do",
    "thinks aloud, so decisions arrive in pieces",
    "is precise about feelings and vague about facts",
    "is precise about facts and vague about feelings",
    "lists things, in order, and keeps count",
    "says nothing for a moment before anything that matters, then says it in one go",
    "borrows the words of their work or trade for everything else",
    "gives the conclusion first and the reasons only if asked",
  ],
};

/** Fill in whatever lines of a person's manner are still missing. `talk` only when asked for. */
export function drawManner(roll: Roll, options: { existing?: ReagentManner; talk?: boolean } = {}): ReagentManner {
  const manner: ReagentManner = { ...options.existing };
  for (const kind of REAGENT_MANNER_KINDS) manner[kind] ??= pick(MANNERS[kind], roll);
  if (options.talk) manner.talk ??= pick(MANNERS.talk, roll);
  return manner;
}

// ── How much of a feeling shows ──

/** [nothing, leaks, shows, takes over] by strength: people mostly keep ordinary feelings to themselves. */
const SHOW_WEIGHTS: ReadonlyArray<{ under: number; weights: readonly [number, number, number, number] }> = [
  { under: 25, weights: [70, 30, 0, 0] },
  { under: 50, weights: [40, 40, 20, 0] },
  { under: 75, weights: [15, 35, 45, 5] },
  { under: Infinity, weights: [5, 15, 50, 30] },
];
const SHOW_LEVEL_ORDER: readonly ReagentShowLevel[] = ["nothing", "leaks", "shows", "takes over"];

export function drawShowLevel(intensity: number, roll: Roll): ReagentShowLevel {
  const { weights } = SHOW_WEIGHTS.find((band) => intensity < band.under)!;
  let at = roll(100);
  for (const [index, weight] of weights.entries()) {
    if (at < weight) return SHOW_LEVEL_ORDER[index]!;
    at -= weight;
  }
  return "shows";
}

export const SHOW_LEVEL_NOTES: Record<ReagentShowLevel, string> = {
  nothing:
    "None of it reaches the surface. They carry on exactly as they were, with their own errand and their usual manners; nobody present could tell.",
  leaks:
    "It leaks once: one small thing, off the subject, that only someone watching closely would catch. Otherwise they carry on as they were.",
  shows: "It shows, in their own way below, and not in words about the feeling.",
  "takes over": "It takes over for now, in their own way below; they cannot attend to much else until it passes.",
};

// ── A rough line ──

const ROUGHNESS = [
  "starts the sentence one way, abandons it and says it another way",
  "uses a nearly-right word and corrects it, or lets it stand",
  "the sentence runs past its point and has to be ended by hand",
  "answers before the other person has finished and gets part of it wrong",
  "loses the thread halfway and says so",
  "says the same thing twice in different words",
  "breaks off because something else took their attention, and comes back to it or does not",
  "gets the order of events wrong and has to back up",
  "begins with the least important part",
  "leaves the sentence unfinished because the rest is obvious to them",
  "takes a moment in silence first, then speaks cleanly",
  "puts the words in an order nobody would write down",
] as const;

export const drawRoughness = (roll: Roll): string => pick(ROUGHNESS, roll);

// ── The slant of a reply ──
// Drawn before the model reads the message, for every reply, so variety does not wait on a tool call.

const ATTENTION = [
  "on the other person: their face, their hands, what they are leaving out",
  "on what they were doing before this, which they want to get back to",
  "on a practical consequence: what this costs, what has to be done about it and by when",
  "on something from earlier today that has nothing to do with this",
  "on their own body: tired, hungry, sore, cold or restless",
  "on the room: an object, a sound, something out of place",
  "on the clock: what comes next, who is waiting, how long this may take",
  "on what this says about them and how it makes them look",
  "on a memory this brings up, which they may or may not mention",
  "on someone who is not here",
  "on getting one particular thing out of this exchange before it ends",
  "on nothing in particular; they are only half here",
] as const;

const AMOUNT: ReadonlyArray<readonly [number, string]> = [
  [15, "a few words, or none"],
  [35, "a line or two"],
  [35, "a short back-and-forth's worth"],
  [15, "at some length, more than was asked for"],
];

export function drawReplySlant(roll: Roll): { attention: string; says: string } {
  let at = roll(100);
  let says = AMOUNT[1]![1];
  for (const [weight, amount] of AMOUNT) {
    if (at < weight) {
      says = amount;
      break;
    }
    at -= weight;
  }
  return { attention: pick(ATTENTION, roll), says };
}

// ── Small frictions ──
// Kinds of thing, with the particulars left to the scene, so the same kettle does not boil every time.

const FRICTIONS = [
  "a device wants something: a charge, an update, a login, an answer",
  "someone needs the bathroom, a drink, something to eat",
  "the weather turns a notch",
  "a small thing is not where it should be",
  "a noise from outside, next door or upstairs",
  "a message arrives from someone who is not here",
  "the time is later, or earlier, than anyone thought",
  "something is running out",
  "a body complains: a back, a headache, a foot gone to sleep",
  "an animal or a child wants attention, here or nearby",
  "something small breaks, spills or sticks",
  "a chore comes due in the middle of things",
  "money comes up: a price, a debt, who paid last time",
  "someone remembers a thing they were supposed to have done",
  "the room is too warm, too cold, too bright or too loud for one of them",
  "a stranger nearby does something mildly odd",
  "two people want the same seat, socket, blanket or turn",
  "a smell arrives",
  "a plan for later has to be confirmed, moved or dropped",
  "something on a screen or a radio catches one of them",
  "a piece of clothing is wrong for what is happening",
  "transport: a bus missed, a lift offered, a car that needs moving",
  "something arrives: post, a parcel, a person with a clipboard",
  "an old injury, an allergy or a habit makes itself felt",
  "one of them is thinking about something else entirely, and it shows",
  "a question gets asked that has nothing to do with any of this",
  "the light changes",
  "something needs deciding that nobody wants to decide",
  "a name, a word or a date will not come to mind",
  "work reaches in: a message, a swapped shift, a thing left undone",
] as const;

export const drawFriction = (roll: Roll): string => pick(FRICTIONS, roll);

// ── A spread of continuations ──

export interface ConsideredOption {
  what: string;
  /** The model's own estimate, 0-1 or 0-100. */
  probability: number;
}

const FUNCTION_WORDS = new Set(
  (
    "a an the and or but nor so yet if then than that this these those there here it its it's i i'm i'll i've i'd me my " +
    "mine you your yours you're you've you'll you'd he him his he's she her hers she's we us our ours we're they them " +
    "their theirs they're is am are was were be been being do does did done doing don't doesn't didn't have has had " +
    "having haven't hasn't hadn't will would shall should can could may might must won't wouldn't can't couldn't " +
    "shouldn't isn't aren't wasn't weren't not no yes to of in on at by for with from into onto over under up down " +
    "out off about as like just only very too also still even all any some each both more most much many few what " +
    "who whom whose which when where why how one two again back now well oh ah okay ok yeah right really that's " +
    "there's what's let's who's get got go goes going went come came"
  ).split(" "),
);

const WORD = /[\p{L}\p{N}]+(?:'[\p{L}]+)*/gu;
const contentWords = (text: string) =>
  new Set((text.toLowerCase().replace(/[’‘]/g, "'").match(WORD) ?? []).filter((word) => !FUNCTION_WORDS.has(word)));

/** Two options that say the same thing in other words: most of their content words are shared. */
export function sameInKind(a: string, b: string): boolean {
  const [left, right] = [contentWords(a), contentWords(b)];
  if (left.size < 3 || right.size < 3) return a.trim().toLowerCase() === b.trim().toLowerCase();
  const shared = [...left].filter((word) => right.has(word)).length;
  return shared / (left.size + right.size - shared) >= 0.7;
}

/**
 * Draw one continuation. A model's stated odds lean hard toward its favourite, the same lean that
 * makes its replies alike, so the draw goes by the square root of each estimate: the likeliest
 * option of five still comes up most, about a third of the time instead of half.
 */
export function drawConsidered(options: ConsideredOption[], roll: Roll): number {
  const weights = options.map((option) => {
    const p = option.probability > 1 ? option.probability / 100 : option.probability;
    return Math.round(Math.sqrt(Math.max(0.01, Math.min(1, Number.isFinite(p) ? p : 0.01))) * 1000);
  });
  let at = roll(weights.reduce((sum, weight) => sum + weight, 0));
  for (const [index, weight] of weights.entries()) {
    if (at < weight) return index;
    at -= weight;
  }
  return 0;
}

// ── What the recent replies have worn out ──

const WEAR_WINDOW = 8;
const WEAR_MIN_REPLIES = 4;
const MARK = /[\p{L}\p{N}]+(?:'[\p{L}]+)*|…|,|—/gu;

/** One spelling for quotes, dots and dashes, and no markup, so the same tic counts as the same. */
function normalise(text: string): string {
  return text
    .replace(/<[^>]+>/g, " ")
    .replace(/[“”„«»]/g, '"')
    .replace(/[’‘]/g, "'")
    .replace(/\.(?:\s?\.){1,}/g, "…")
    .replace(/…+/g, "…")
    .replace(/--+|–/g, "—")
    .replace(/[*_~`#>]/g, "")
    .replace(/[ \t]+/g, " ");
}

/** Words that are names: seen with a capital somewhere other than the start of a sentence. */
function properNouns(texts: string[]): Set<string> {
  const names = new Set<string>();
  for (const text of texts) {
    for (const match of text.matchAll(/(\S)(\s+)(\p{Lu}[\p{L}']*)/gu)) {
      const [, before, , word] = match;
      if (/[.!?…"\n:—]/.test(before!) || /^I(?:'|$)/.test(word!)) continue;
      names.add(word!.toLowerCase());
    }
  }
  return names;
}

function wornPhrases(replies: string[], names: Set<string>): string[] {
  const seenIn = new Map<string, Set<number>>();
  for (const [index, reply] of replies.entries()) {
    for (const clause of reply.split(/[.!?;:"\n…—()]+/)) {
      const words = clause.toLowerCase().match(WORD) ?? [];
      for (let size = 3; size <= 7; size++) {
        for (let start = 0; start + size <= words.length; start++) {
          const gram = words.slice(start, start + size);
          if (gram.some((word) => names.has(word))) continue;
          const content = gram.filter((word) => !FUNCTION_WORDS.has(word)).length;
          if (content < (size === 3 ? 2 : 1)) continue;
          const key = gram.join(" ");
          (seenIn.get(key) ?? seenIn.set(key, new Set()).get(key)!).add(index);
        }
      }
    }
  }
  const repeated = [...seenIn]
    .map(([phrase, where]) => ({ phrase, replies: where.size, size: phrase.split(" ").length }))
    .filter((entry) => entry.replies >= 3)
    .sort((a, b) => b.size - a.size || b.replies - a.replies);
  const kept: typeof repeated = [];
  // Longest first, so a phrase is listed once and not again as each of its pieces.
  for (const entry of repeated) {
    if (!kept.some((longer) => ` ${longer.phrase} `.includes(` ${entry.phrase} `))) kept.push(entry);
  }
  return kept
    .sort((a, b) => b.replies * b.size - a.replies * a.size)
    .slice(0, 6)
    .map((entry) => `"${entry.phrase}" (in ${entry.replies} replies)`);
}

/** The spoken part of each reply: what is inside quotes, or everything when the chat uses none. */
function spokenSentences(replies: string[]): string[][] {
  const quoted = replies.map((reply) => [...reply.matchAll(/"([^"\n]{1,800})"/g)].map((match) => match[1]!));
  const usesQuotes = quoted.filter((spans) => spans.length > 0).length * 2 >= replies.length;
  return replies.map((reply, index) =>
    (usesQuotes ? quoted[index]! : [reply]).flatMap((span) =>
      span
        .split(/(?<=[.!?])\s+|\n+/)
        .map((sentence) => sentence.trim())
        .filter(Boolean),
    ),
  );
}

function wornLineShapes(sentences: string[][], names: Set<string>): string[] {
  const openers = new Map<string, { count: number; replies: Set<number> }>();
  const closers = new Map<string, { count: number; replies: Set<number> }>();
  const bump = (map: typeof openers, key: string, reply: number) => {
    const entry = map.get(key) ?? map.set(key, { count: 0, replies: new Set() }).get(key)!;
    entry.count += 1;
    entry.replies.add(reply);
  };
  const isMark = (token: string | undefined) => token === "…" || token === "," || token === "—";
  for (const [reply, list] of sentences.entries()) {
    for (const sentence of list) {
      const tokens = sentence.toLowerCase().match(MARK) ?? [];
      if (tokens.length < 3) continue;
      const [first, second] = tokens;
      if (!isMark(first) && isMark(second) && !names.has(first!)) bump(openers, `${first} ${second}`, reply);
      const [beforeLast, last] = tokens.slice(-2);
      if (isMark(beforeLast) && !isMark(last) && !names.has(last!)) bump(closers, `${beforeLast} ${last}`, reply);
    }
  }
  // A comma opener is ordinary speech until it is every other line; dots and dashes are a tic sooner.
  const worn = (map: typeof openers) =>
    [...map]
      .filter(([key, entry]) => entry.replies.size >= (key.includes(",") ? 3 : 2) && entry.count >= 3)
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, 3);
  return [
    ...worn(openers).map(([key, entry]) => `spoken lines that begin "${key}": ${entry.count}`),
    ...worn(closers).map(([key, entry]) => `spoken lines that end "${key}": ${entry.count}`),
  ];
}

function wornMarks(replies: string[], sentences: string[][]): string[] {
  const out: string[] = [];
  const all = replies.join("\n");
  const dots = all.match(/…/g)?.length ?? 0;
  if (dots >= Math.max(6, Math.ceil(replies.length * 1.5)))
    out.push(
      `trailing dots: ${dots} in ${replies.length} replies. This reply has none: a pause is a full stop, something done, or not there at all`,
    );
  const cutOff = sentences.flat().filter((sentence) => /—\s*$/.test(sentence)).length;
  if (cutOff >= 4) out.push(`spoken lines cut off with a dash: ${cutOff}`);
  const stammers = all.match(/\b(\p{L})-\1\p{L}/giu)?.length ?? 0;
  if (stammers >= 3) out.push(`stammered first letters: ${stammers}`);
  return out;
}

function wornReplyShape(replies: string[]): string[] {
  const out: string[] = [];
  const last = replies.slice(-4);
  if (last.length < 4) return out;
  // Narration at either end is the ordinary case; a spoken line there four times running is a habit.
  if (last.every((reply) => reply.trimStart().startsWith('"')))
    out.push("the last 4 replies all opened on a spoken line");
  if (last.every((reply) => reply.trimEnd().endsWith('"'))) out.push("the last 4 replies all closed on a spoken line");
  const closesAsking = last.map((reply) => /\?["')\]]*\s*$/.test(reply.trimEnd()));
  if (closesAsking.every(Boolean)) out.push("the last 4 replies all ended on a question");
  return out;
}

/**
 * Count what the writer's recent replies keep doing: set phrases, the way spoken lines begin and
 * end, dots and dashes standing in for hesitation, replies that open and close alike. A long chat
 * teaches the model its own habits; naming them, counted, is what interrupts that.
 *
 * ponytail: English word lists and quote marks only. Other languages still get the phrase and
 * punctuation counts; give them their own function words when someone plays in one.
 */
export function findWornPatterns(recentReplies: string[]): string[] {
  const replies = recentReplies
    .map(normalise)
    .filter((reply) => reply.trim())
    .slice(-WEAR_WINDOW);
  if (replies.length < WEAR_MIN_REPLIES) return [];
  const names = properNouns(replies);
  const sentences = spokenSentences(replies);
  return [
    ...wornPhrases(replies, names),
    ...wornLineShapes(sentences, names),
    ...wornMarks(replies, sentences),
    ...wornReplyShape(replies),
  ];
}
