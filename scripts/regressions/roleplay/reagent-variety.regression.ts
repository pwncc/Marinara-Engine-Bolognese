// Guards the places where REagent's dice replace the writer's first idea.
//
// The emotion tool used to hand every person who felt embarrassment the same three behaviours, the
// speech tool asked for hesitation and got dots, and nothing counted what a long chat kept repeating.
// Replies came out alike: the same people, the same "That's... X... yeah" whenever a moment turned
// awkward. A person now has their own drawn way of carrying each kind of feeling, how much of a
// feeling shows is drawn, a spread of stated continuations is drawn from with the unlikely ones
// given a fair chance, and the recent replies' worn habits are counted back to the writer.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_REAGENT_SETTINGS, parseReagentSimulation } from "../../../packages/shared/src/index.js";
import {
  buildReagentPromptBlock,
  createReagentExecutor,
  mannerKindFor,
  reagentToolDefinitions,
} from "../../../packages/server/src/services/reagent/reagent-tools.js";
import {
  drawConsidered,
  drawManner,
  drawShowLevel,
  findWornPatterns,
  sameInKind,
} from "../../../packages/server/src/services/reagent/reagent-variety.js";

// ── what the recent replies have worn out ──
const worn = findWornPatterns([
  'Dana set the mug down. "That\'s... a lot... yeah." She let out a slow breath and looked at the floor.',
  '"That\'s... kind of intense... yeah." Dana let out a slow breath. "I mean, okay."',
  'Dana rubbed her neck. "That\'s... not what I expected... yeah."',
  '"W-what? That\'s... wow... yeah." Dana let out a slow breath and laughed.',
  'Dana shrugged. "That\'s... fair, I guess... yeah."',
]);
const wornText = worn.join("\n");
assert.match(wornText, /begin "that's …": 5/, "the way lines open is counted");
assert.match(wornText, /end "… yeah": 5/, "and the way they close");
assert.match(wornText, /trailing dots: 10 in 5 replies/);
assert.match(wornText, /"let out a slow breath" \(in 3 replies\)/, "a set phrase is listed once, whole");
assert.ok(!/"let out a slow"/.test(wornText.replace('"let out a slow breath"', "")), "and not again as its pieces");
assert.ok(!/dana/.test(wornText), "a name is not a phrase");

assert.deepEqual(findWornPatterns(worn.slice(0, 0)), []);
assert.deepEqual(
  findWornPatterns(['"That\'s... a lot... yeah."', '"That\'s... much... yeah."', '"That\'s... odd... yeah."']),
  [],
  "three replies are not yet a habit",
);
assert.deepEqual(
  findWornPatterns([
    "The bus was late, so Priya read the timetable twice and then the adverts.",
    '"Did you bring the form?" Tom had it folded into quarters in his coat.',
    "Rain came through the gap over the door. Nobody moved the bucket.",
    '"Forty minutes," the driver said, and nothing else for the rest of the route.',
    "Priya counted her change onto the counter and came up short by a coin.",
  ]),
  [],
  "replies that do not repeat themselves are left alone",
);

// replies that all open and close the same way
const shaped = findWornPatterns([
  '"Where is it?" He looked. "Did you move it?"',
  '"Not there." She pointed. "Is that yours?"',
  '"Blue one." He lifted it. "Does it open?"',
  '"Try it." She waited. "Well?"',
]).join("\n");
assert.match(shaped, /all opened on a spoken line/);
assert.match(shaped, /all ended on a question/);

// ── a spread is drawn with the unlikely given a fair chance ──
const spread = [0.5, 0.2, 0.15, 0.1, 0.05].map((probability, index) => ({ what: `option ${index}`, probability }));
const drawn = new Array<number>(spread.length).fill(0);
let total = 0;
drawConsidered(spread, (max) => ((total = max), 0));
for (let at = 0; at < total; at++) drawn[drawConsidered(spread, () => at)]! += 1;
assert.ok(drawn[0]! / total < 0.4, "the favourite no longer comes up half the time");
assert.ok(drawn[0]! > drawn[1]!, "but still most often");
assert.ok(drawn[4]! / total > 0.08, "and the one-in-twenty comes up about one time in ten");
// percentages are read as percentages
assert.equal(
  drawConsidered(
    [
      { what: "a", probability: 99 },
      { what: "b", probability: 1 },
    ],
    () => 0,
  ),
  0,
);

assert.equal(sameInKind("She changes the subject to dinner", "She changes the subject to the dinner plans"), true);
assert.equal(sameInKind("She changes the subject to dinner", "She laughs and asks who told him"), false);

// ── how much of a feeling shows ──
const levels = (intensity: number) => Array.from({ length: 100 }, (_, at) => drawShowLevel(intensity, () => at));
assert.ok(
  levels(20).every((level) => level === "nothing" || level === "leaks"),
  "a slight feeling stays in",
);
assert.ok(levels(40).filter((level) => level === "nothing").length >= 30, "an ordinary one often does too");
assert.ok(levels(90).filter((level) => level === "shows" || level === "takes over").length >= 75);

// ── a person's own ways ──
const manner = drawManner(() => 0, { talk: true });
assert.deepEqual(Object.keys(manner).sort(), ["cross", "glad", "low", "talk", "uneasy"]);
assert.equal(drawManner(() => 1, { existing: manner }).uneasy, manner.uneasy, "once drawn, a way is theirs");
assert.equal(drawManner(() => 0).talk, undefined);
assert.notEqual(drawManner(() => 1).uneasy, manner.uneasy);
assert.equal(mannerKindFor("embarrassment"), "uneasy");
assert.equal(mannerKindFor("resentment"), "cross");
assert.equal(mannerKindFor("surprise"), undefined, "attention has no manner of its own");
// a hand-edited ledger keeps its ways, and an older ledger without any still parses
assert.deepEqual(parseReagentSimulation('{"manners":{"Ilse":{"cross":"goes very polite","nope":"x"}}}').manners, {
  Ilse: { cross: "goes very polite" },
});
assert.deepEqual(parseReagentSimulation('{"tick":2}').manners, {});

// ── through the executor ──
const workspaceDir = mkdtempSync(join(tmpdir(), "reagent-variety-"));
try {
  const settings = { ...DEFAULT_REAGENT_SETTINGS, enabled: true };
  const executor = createReagentExecutor({
    db: {} as never,
    chatId: "scratch",
    chatName: "Scratch",
    settings,
    workspaceDir,
    characters: [{ id: "c1", name: "Mira" }],
    trackerCharacters: [{ characterId: "c1", name: "Mira", mood: "calm" } as never],
    scene: { date: "", time: "", location: "", weather: "", temperature: "", recentEvents: [] } as never,
    callingCharacterId: "c1",
    onStatusPatch: () => {},
    onRosterRemove: () => {},
    onScenePatch: () => {},
    onFileVersion: () => {},
  });
  let calls = 0;
  const call = async (name: string, args: Record<string, unknown>) => {
    const outcome = await executor.execute({
      id: `call-${++calls}`,
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    });
    return { ok: outcome.result.success, text: outcome.result.result };
  };
  const ledger = () => parseReagentSimulation(readFileSync(join(workspaceDir, "simulation.json"), "utf8"));

  // an appraisal carries the person's own way, never one answer for everybody
  let result = await call("appraise", {
    character: "Mira",
    event: "She called him by the wrong name in front of his friends",
    about: "standing",
    impact: -3,
    agency: "self",
    expected: false,
  });
  assert.ok(result.ok, result.text);
  const appraisal = JSON.parse(result.text) as { emotion: string; shows: string; their_way?: string };
  assert.equal(appraisal.emotion, "shame");
  const mira = ledger().manners.Mira!;
  assert.ok(mira.uneasy && mira.cross && mira.low && mira.glad, "all her ways were drawn at once");
  assert.equal(mira.talk, undefined, "a card says how its own character talks");
  assert.equal(ledger().moods.Mira!.tendency, mira.uneasy);
  assert.equal(ledger().moods.Mira!.shows, appraisal.shows);
  if (appraisal.shows === "nothing" || appraisal.shows === "leaks")
    assert.equal(appraisal.their_way, undefined, "a feeling that is kept in comes with no way to act it out");
  else assert.equal(appraisal.their_way, mira.uneasy);

  // the same kind of feeling again is carried the same way: it is hers
  await call("appraise", { character: "Mira", event: "He noticed", about: "standing", impact: -2, agency: "other" });
  assert.equal(ledger().manners.Mira!.uneasy, mira.uneasy);

  // the prompt shows what is on the surface, and no stock behaviour
  const block = buildReagentPromptBlock({
    settings,
    workspaceDir,
    memory: "",
    toolNames: [],
    simulation: ledger(),
    trackerCharacters: [{ characterId: "c1", name: "Mira" } as never],
  });
  const miraLine = block.split("\n").find((line) => line.startsWith("- Mira:"))!;
  assert.ok(!miraLine.includes("avoid their eyes"), "the stock behaviour for the emotion is gone");
  assert.match(miraLine, /kept in|their way: /);

  // corrected by hand, and readable without changing anything
  result = await call("set_manner", { character: "Mira", cross: "goes very polite and very brief" });
  assert.equal(ledger().manners.Mira!.cross, "goes very polite and very brief");
  assert.equal(ledger().manners.Mira!.uneasy, mira.uneasy);

  // someone new comes with a temperament and a way of talking
  result = await call("add_character", { name: "Halloran" });
  assert.ok(result.ok, result.text);
  const halloran = JSON.parse(result.text) as { temperament: Record<string, string> };
  assert.deepEqual(Object.keys(halloran.temperament).sort(), ["cross", "glad", "low", "talk", "uneasy"]);
  assert.deepEqual(ledger().manners.Halloran, halloran.temperament);

  // a spread: too few and near-twins are sent back, otherwise one of them is what happens
  result = await call("consider", {
    moment: "x",
    options: [
      { what: "a", probability: 0.5 },
      { what: "b", probability: 0.5 },
    ],
  });
  assert.equal(result.ok, false);
  result = await call("consider", {
    moment: "Mira, asked why she is late",
    options: [
      { what: "She explains about the missed bus in detail", probability: 0.5 },
      { what: "She explains in detail about the bus she missed", probability: 0.2 },
      { what: "She asks whether there is any food left", probability: 0.3 },
    ],
  });
  assert.equal(result.ok, false, "one thing in two wordings is not two options");
  assert.match(result.text, /differs in kind/);
  const options = [
    "She explains about the missed bus in detail",
    "She asks whether there is any food left",
    "She hands over the parcel she was sent for and says nothing",
    "She starts an argument about who was meant to call whom",
  ];
  result = await call("consider", {
    moment: "Mira, asked why she is late",
    options: options.map((what, index) => ({ what, probability: [0.5, 0.25, 0.15, 0.1][index] })),
  });
  assert.ok(result.ok, result.text);
  assert.ok(options.includes((JSON.parse(result.text) as { drawn: string }).drawn));

  // a rough line gets a form that is not dots
  await call("set_voice", { character: "Mira", disfluency: 1 });
  let rough = "";
  for (let attempt = 0; attempt < 40 && !rough; attempt++) {
    const turn = JSON.parse((await call("turn_shape", { character: "Mira" })).text) as {
      shape: string;
      rough?: string;
    };
    if (turn.shape !== "silence") rough = turn.rough ?? "";
  }
  assert.ok(rough && !rough.startsWith("no"), "every spoken line of hers is rough, in a drawn form");
} finally {
  rmSync(workspaceDir, { recursive: true, force: true });
}

// ── the prompt carries the count and the versions already written ──
const tools = reagentBlock({ recentReplies: [], earlierVersions: [] });
assert.ok(!tools.includes("### Worn out"));
assert.ok(!tools.includes("### Versions of this reply"));
const loaded = reagentBlock({
  recentReplies: [
    '"That\'s... a lot... yeah."',
    '"That\'s... much... yeah."',
    '"That\'s... odd... yeah."',
    '"That\'s... new... yeah."',
  ],
  earlierVersions: ["She laughed it off and changed the subject.", ""],
});
assert.match(loaded, /### Worn out[\s\S]*begin "that's …": 4/);
assert.match(loaded, /### Versions of this reply that already exist[\s\S]*Version 1: She laughed it off/);
assert.ok(!loaded.includes("Version 2"), "an empty swipe is not a version");

// ── every reply gets a slant drawn before the model reads the message ──
assert.ok(!tools.includes("### Drawn for this reply"), "nothing is drawn without dice");
const slanted = (at: number) =>
  buildReagentPromptBlock({
    settings: { ...DEFAULT_REAGENT_SETTINGS, enabled: true },
    workspaceDir: "w",
    memory: "",
    toolNames: [],
    speakers: ["Mira", "Tom"],
    roll: (max) => at % max,
  });
const drawnLines = (block: string) => block.split("\n").filter((line) => /^- (Mira|Tom): first turn: /.test(line));
assert.equal(drawnLines(slanted(0)).length, 2, "one line for each person who answers");
assert.match(drawnLines(slanted(0))[0]!, /first turn: answer\. .* Attention on .*\. Says .*\./);
assert.notEqual(drawnLines(slanted(0))[0], drawnLines(slanted(77))[0], "another roll is another reply");
assert.match(
  buildReagentPromptBlock({
    settings: { ...DEFAULT_REAGENT_SETTINGS, enabled: true },
    workspaceDir: "w",
    memory: "",
    toolNames: [],
    roll: () => 0,
  }),
  /- Whoever answers: first turn: /,
);

// ── one switch turns the whole of it off ──
const withoutVariety = {
  ...DEFAULT_REAGENT_SETTINGS,
  enabled: true,
  tools: { ...DEFAULT_REAGENT_SETTINGS.tools, variety: false },
};
const toolNames = (settings: typeof withoutVariety) =>
  reagentToolDefinitions(settings).map((tool) => tool.function.name);
assert.ok(toolNames({ ...DEFAULT_REAGENT_SETTINGS, enabled: true }).includes("consider"));
assert.ok(!toolNames(withoutVariety).includes("consider"));
const plain = buildReagentPromptBlock({
  settings: withoutVariety,
  workspaceDir: "w",
  memory: "",
  toolNames: [],
  speakers: ["Mira"],
  roll: () => 0,
  recentReplies: ["a lot", "much", "odd", "new"].map((word) => `"That's... ${word}... yeah."`),
  earlierVersions: ["She laughed it off."],
});
for (const heading of ["### Drawn for this reply", "### Worn out", "### Versions of this reply", "Spread, not path"])
  assert.ok(!plain.includes(heading), `${heading} is left out with Variety off`);

function reagentBlock(extra: { recentReplies: string[]; earlierVersions: string[] }) {
  return buildReagentPromptBlock({
    settings: { ...DEFAULT_REAGENT_SETTINGS, enabled: true },
    workspaceDir: "w",
    memory: "",
    toolNames: [],
    ...extra,
  });
}

console.log("reagent-variety.regression.ts passed");
