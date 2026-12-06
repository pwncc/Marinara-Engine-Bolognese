// Guards the range of REagent's appraisal rules and the tracker's fading emotion.
//
// The rules used to know one answer for anything good that another person caused: gratitude. In a
// friendly roleplay that is nearly every event, so a character's tracked emotion read "gratitude"
// for the whole chat, and it stood there after the feeling itself had faded in the ledger.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_REAGENT_SETTINGS } from "../../../packages/shared/src/index.js";
import type { PresentCharacterUpdate } from "../../../packages/shared/src/index.js";
import {
  APPRAISAL_STAKES,
  appraiseEvent,
  createReagentExecutor,
  drawTurnShape,
  reagentToolDefinitions,
  sharesWholeName,
} from "../../../packages/server/src/services/reagent/reagent-tools.js";
import { judgeCommand } from "../../../packages/server/src/services/reagent/reagent-shell.js";

// ── a short name is the same person only as whole words ──
assert.equal(sharesWholeName("Sam Carter", "sam"), true);
assert.equal(sharesWholeName("Sam", "Samantha"), false, "a name inside another name is someone else");
assert.equal(sharesWholeName("sam-carter", "carter"), true, "dossier file names match the same way");
assert.equal(sharesWholeName("", "sam"), false);

// ── an allow pattern vouches for one command, not for what is chained after it ──
const shell = {
  ...DEFAULT_REAGENT_SETTINGS,
  shellPolicy: "allowlist" as const,
  shellAllow: ["^git status"],
  shellDeny: [],
};
assert.equal(judgeCommand("git status --short", shell), "run");
assert.equal(judgeCommand("git status && del /s /q data", shell), "refuse");
assert.equal(judgeCommand("git status | more", { ...shell, shellPolicy: "ask" }), "ask");

const event = { impact: 3, agency: "other", expected: true, control: 50 } as const;

// ── something good that another person caused is not one emotion ──
assert.equal(appraiseEvent({ ...event, about: "goal", meant: true }).emotion, "gratitude");
assert.equal(
  appraiseEvent({ ...event, about: "goal" }).emotion,
  "satisfaction",
  "gratitude needs an act meant for them",
);
assert.equal(appraiseEvent({ ...event, about: "bond" }).emotion, "affection");
assert.equal(appraiseEvent({ ...event, about: "bond", impact: 1 }).emotion, "warmth");
assert.equal(appraiseEvent({ ...event, about: "standing", meant: true, expected: false }).emotion, "bashfulness");
assert.equal(appraiseEvent({ ...event, about: "standing" }).emotion, "pride");
assert.equal(appraiseEvent({ ...event, about: "safety" }).emotion, "relief");
assert.equal(appraiseEvent({ ...event, about: "taste", expected: false }).emotion, "delight");
assert.equal(appraiseEvent({ ...event, about: "play" }).emotion, "amusement");
// a call from before `about` existed still answers, and no longer with gratitude
assert.equal(appraiseEvent({ ...event, expected: false }).emotion, "joy");

// ── the same on the other side ──
const harm = { ...event, impact: -3 } as const;
assert.equal(appraiseEvent({ ...harm, about: "bond" }).emotion, "hurt");
assert.equal(appraiseEvent({ ...harm, about: "bond", meant: true }).emotion, "anger");
assert.equal(appraiseEvent({ ...harm, about: "bond", agency: "self" }).emotion, "guilt");
assert.equal(appraiseEvent({ ...harm, about: "bond", agency: "nobody" }).emotion, "longing");
assert.equal(appraiseEvent({ ...harm, about: "standing", meant: true, control: 10 }).emotion, "humiliation");
assert.equal(appraiseEvent({ ...harm, about: "goal", control: 10 }).emotion, "disappointment");
assert.equal(appraiseEvent({ ...harm, about: "safety", control: 10 }).emotion, "fear");
// what has not happened yet
assert.equal(appraiseEvent({ ...event, prospect: true, control: 10 }).emotion, "hope");
assert.equal(appraiseEvent({ ...harm, prospect: true, control: 10 }).emotion, "dread");
assert.equal(appraiseEvent({ ...event, impact: 0 }).emotion, "indifference");

// ── over every answer the tool can be given: a wide range, each with something it pushes toward ──
const seen = new Map<string, number>();
const welcomeFromOthers = new Map<string, number>();
for (const about of APPRAISAL_STAKES) {
  for (const agency of ["self", "other", "nobody"] as const) {
    for (const impact of [-5, -3, -1, 1, 3, 5]) {
      for (const expected of [true, false]) {
        for (const control of [10, 90]) {
          for (const meant of [true, false]) {
            for (const prospect of [true, false]) {
              const result = appraiseEvent({ about, agency, impact, expected, control, meant, prospect });
              assert.ok(result.tendency, `${result.emotion} has no tendency`);
              assert.ok(result.intensity > 0 && result.intensity <= 100);
              assert.equal(Math.sign(result.valence), Math.sign(impact));
              seen.set(result.emotion, (seen.get(result.emotion) ?? 0) + 1);
              if (agency === "other" && impact > 0 && !prospect) {
                welcomeFromOthers.set(result.emotion, (welcomeFromOthers.get(result.emotion) ?? 0) + 1);
              }
            }
          }
        }
      }
    }
  }
}
assert.ok(seen.size >= 30, `only ${seen.size} emotions are reachable`);
const welcomeTotal = [...welcomeFromOthers.values()].reduce((sum, count) => sum + count, 0);
assert.ok(welcomeFromOthers.size >= 10, `only ${welcomeFromOthers.size} emotions for a good turn from someone`);
assert.ok(
  welcomeFromOthers.get("gratitude")! / welcomeTotal < 0.2,
  "gratitude is one answer among many for a good turn from someone",
);

// ── a new emotion bends the next line the way its family does ──
const mood = { ...appraiseEvent({ ...harm, about: "taste", impact: -2, expected: false }), atTick: 0 };
assert.equal(mood.emotion, "annoyance");
assert.equal(
  drawTurnShape({ mood: { ...mood, intensity: 60 }, hasTactic: false }, () => 78),
  "interrupt",
);
assert.equal(
  drawTurnShape({ mood: null, hasTactic: false }, () => 78),
  "backchannel",
);

// ── the tool asks for what the event touches ──
const appraise = reagentToolDefinitions({ ...DEFAULT_REAGENT_SETTINGS, enabled: true }).find(
  (tool) => tool.function.name === "appraise",
)!;
const parameters = appraise.function.parameters as {
  properties: Record<string, { enum?: string[] }>;
  required: string[];
};
assert.deepEqual(parameters.properties.about!.enum, [...APPRAISAL_STAKES]);
assert.ok(parameters.required.includes("about"));

// ── through the executor: the tracker takes the emotion, then follows it as it fades ──
const workspaceDir = mkdtempSync(join(tmpdir(), "reagent-appraisal-"));
try {
  const patches: PresentCharacterUpdate[] = [];
  const executor = createReagentExecutor({
    db: {} as never,
    chatId: "scratch",
    chatName: "Scratch",
    settings: { ...DEFAULT_REAGENT_SETTINGS, enabled: true },
    workspaceDir,
    characters: [{ id: "c1", name: "Mira" }],
    trackerCharacters: [{ characterId: "c1", name: "Mira", mood: "calm" } as never],
    scene: { date: "", time: "", location: "", weather: "", temperature: "", recentEvents: [] } as never,
    callingCharacterId: "c1",
    onStatusPatch: (update) => patches.push(update),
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

  let result = await call("appraise", {
    character: "Mira",
    event: "He remembered the song she likes",
    about: "bond",
    impact: 4,
    agency: "other",
    expected: false,
  });
  assert.ok(result.ok, result.text);
  assert.match(result.text, /"emotion\\?":\\?"joy/);
  assert.equal(patches.at(-1)!.mood, "joy");
  assert.equal(patches.at(-1)!.emotionCause, "He remembered the song she likes");

  result = await call("appraise", { character: "Mira", event: "x", about: "love", impact: 2, agency: "other" });
  assert.equal(result.ok, false, "an unknown stake is refused, not read as a goal");
  assert.match(result.text, /goal, bond, standing, safety, taste, play/);

  // 4 unexpected = 90; halves every two scene ticks: 64, 45, 32, 23, 16, 11, 8
  const shown: string[] = [];
  for (let tick = 0; tick < 7; tick++) {
    const before = patches.length;
    assert.ok((await call("set_scene", { time: `${10 + tick}:00` })).ok);
    assert.ok(patches.length - before <= 1);
    shown.push(patches.at(-1)!.mood!);
  }
  assert.deepEqual(shown, [
    "joy",
    "joy, fading",
    "joy, fading",
    "trace of joy",
    "trace of joy",
    "trace of joy",
    "settled, warm undertone",
  ]);
  assert.equal(patches.at(-1)!.emotionCause, null, "a settled mood keeps no cause");
  const settled = patches.length;
  await call("set_scene", { time: "18:00" });
  assert.equal(patches.length, settled, "a settled mood is not written again");

  // an emotion the writer set by hand is not the ledger's to fade
  await call("appraise", {
    character: "Mira",
    event: "The tea went cold",
    about: "taste",
    impact: -2,
    agency: "nobody",
  });
  await call("set_character_status", { character: "Mira", emotion: "wistful" });
  const afterHand = patches.length;
  await call("set_scene", { time: "19:00" });
  assert.equal(patches.length, afterHand, "set_scene leaves a hand-set emotion alone");

  // one limb's update carries the others: the tracker replaces the limbs of a row whole
  await call("set_character_status", { character: "Mira", limbs: { "right leg": "bandaged" } });
  await call("set_character_status", { character: "Mira", limbs: { "left hand": "holding a mug" } });
  assert.deepEqual(patches.at(-1)!.limbs, { "right leg": "bandaged", "left hand": "holding a mug" });

  // replacement text is text: "$&" must not paste the matched text back in
  assert.ok((await call("write_file", { path: "price.txt", content: "cost: TBD" })).ok);
  assert.ok((await call("edit_file", { path: "price.txt", old_text: "TBD", new_text: "$& and $1" })).ok);
  assert.equal(readFileSync(join(workspaceDir, "price.txt"), "utf8"), "cost: $& and $1");
} finally {
  rmSync(workspaceDir, { recursive: true, force: true });
}

process.stdout.write("REagent appraisal regression passed.\n");
