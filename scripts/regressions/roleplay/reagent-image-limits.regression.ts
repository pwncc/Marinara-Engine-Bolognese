import assert from "node:assert/strict";
import {
  DEFAULT_REAGENT_IMAGE_LIMITS,
  REAGENT_IMAGE_LIMIT_MAX,
  normalizeReagentImageLimits,
} from "../../../packages/shared/src/types/reagent.js";

// The picture limits are one saved setting: whole numbers from 1 up to the maximum, defaults otherwise.
assert.deepEqual(normalizeReagentImageLimits(null), DEFAULT_REAGENT_IMAGE_LIMITS);
assert.deepEqual(normalizeReagentImageLimits({ drafts: "60", sent: 40.9 }), { drafts: 60, sent: 40 });
assert.deepEqual(normalizeReagentImageLimits({ drafts: 0, sent: -3 }), DEFAULT_REAGENT_IMAGE_LIMITS);
assert.deepEqual(normalizeReagentImageLimits({ drafts: "many", sent: 1e9 }), {
  drafts: DEFAULT_REAGENT_IMAGE_LIMITS.drafts,
  sent: REAGENT_IMAGE_LIMIT_MAX,
});

console.log("REagent picture limits are clamped to whole numbers within range.");
