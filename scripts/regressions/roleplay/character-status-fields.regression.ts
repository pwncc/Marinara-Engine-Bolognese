import assert from "node:assert/strict";
import type { PresentCharacter } from "../../../packages/shared/src/types/game-state.js";
import { withStatusFields } from "../../../packages/client/src/features/tracker-panel/lib/character-status-fields.js";

const labels = { emotionCause: "Why", temperature: "Temperature", notes: "Body notes" };
const character: PresentCharacter = {
  characterId: "c",
  name: "Ada",
  emoji: "",
  mood: "calm",
  appearance: null,
  outfit: null,
  thoughts: null,
  stats: [],
  customFields: { Rank: "Captain", temperature: "own field" },
  emotionCause: "good news",
  temperature: "flushed",
  notes: null,
  limbs: { "left hand": "holding a cup", head: "" },
};
const { character: view, restore, isStatusField } = withStatusFields(character, labels);

assert.deepEqual(view.customFields, {
  Why: "good news",
  "Temperature 2": "flushed",
  "left hand": "holding a cup",
  Rank: "Captain",
  temperature: "own field",
});
assert.ok(isStatusField("left hand") && !isStatusField("Rank") && !isStatusField("temperature"));
assert.deepEqual(restore(view), character, "An unrelated edit leaves the stored row as it was");

const edit = (change: (fields: Record<string, string>) => void) => {
  const customFields = { ...view.customFields };
  change(customFields);
  return restore({ ...view, customFields });
};
assert.equal(edit((f) => (f.Why = "bad news")).emotionCause, "bad news");
assert.equal(edit((f) => delete f["Temperature 2"]).temperature, null);
assert.deepEqual(edit((f) => delete f["left hand"]).limbs, { head: "" });
assert.deepEqual(edit((f) => (f["New Field"] = "")).customFields, { ...character.customFields, "New Field": "" });
const renamed = edit((f) => {
  delete f["left hand"];
  f["right hand"] = "holding a cup";
});
assert.deepEqual(renamed.limbs, { head: "", "right hand": "holding a cup" });
assert.deepEqual(renamed.customFields, character.customFields);

const hidden = withStatusFields(character, labels, { hideEmotionCause: true });
assert.equal(hidden.character.customFields.Why, undefined);
assert.equal(hidden.restore(hidden.character).emotionCause, "good news", "A hidden reason is kept");

const plain = { ...character, emotionCause: null, temperature: null, limbs: undefined };
assert.equal(withStatusFields(plain, labels).character, plain, "A card without status is upstream's own card");
console.log("REagent status shows as native custom fields and saves back to its own place.");
