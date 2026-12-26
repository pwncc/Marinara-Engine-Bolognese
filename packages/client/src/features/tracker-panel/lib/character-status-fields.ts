import type { PresentCharacter } from "@marinara-engine/shared";
import { normalizeCharacterCustomFieldName } from "./character-custom-field-names";

export interface CharacterStatusLabels {
  emotionCause: string;
  temperature: string;
  notes: string;
}

type StatusSource = { text: keyof CharacterStatusLabels } | { limb: string };

/**
 * REagent's status (why they feel that way, temperature, body notes, limbs) shown as the card's own
 * custom fields, so the tracker cards need no rows of their own for it. `restore` puts an edited
 * card back into the stored shape; `isStatusField` tells the two kinds of rows apart.
 */
export function withStatusFields(
  source: PresentCharacter,
  labels: CharacterStatusLabels,
  { hideEmotionCause = false }: { hideEmotionCause?: boolean } = {},
) {
  const own = source.customFields ?? {};
  const taken = new Set(Object.keys(own).map(normalizeCharacterCustomFieldName));
  const shown = new Map<string, StatusSource>();
  const fields: Record<string, string> = {};
  const show = (label: string, value: unknown, from: StatusSource) => {
    if (typeof value !== "string" || !value.trim()) return;
    let name = label;
    for (let n = 2; taken.has(normalizeCharacterCustomFieldName(name)); n += 1) name = `${label} ${n}`;
    taken.add(normalizeCharacterCustomFieldName(name));
    shown.set(name, from);
    fields[name] = value;
  };
  if (!hideEmotionCause) show(labels.emotionCause, source.emotionCause, { text: "emotionCause" });
  show(labels.temperature, source.temperature, { text: "temperature" });
  show(labels.notes, source.notes, { text: "notes" });
  for (const [limb, value] of Object.entries(source.limbs ?? {})) show(limb, value, { limb });

  const character: PresentCharacter = shown.size ? { ...source, customFields: { ...fields, ...own } } : source;

  const restore = (updated: PresentCharacter): PresentCharacter => {
    if (!shown.size) return updated;
    const customFields = { ...(updated.customFields ?? {}) };
    const next: PresentCharacter = { ...updated, customFields };
    const limbs = { ...(source.limbs ?? {}) };
    for (const [name, from] of shown) {
      let value = customFields[name];
      delete customFields[name];
      let limb = "limb" in from ? from.limb : null;
      if (value === undefined && limb !== null) {
        // A row that went away while a new name came in was renamed: it stays a limb.
        const renamed = Object.keys(customFields).find((key) => !Object.hasOwn(own, key));
        if (renamed !== undefined) {
          delete limbs[limb];
          limb = renamed;
          value = customFields[renamed];
          delete customFields[renamed];
        }
      }
      const text = typeof value === "string" ? value.trim() : "";
      if ("text" in from) next[from.text] = text || null;
      else if (text) limbs[limb!] = text;
      else delete limbs[limb!];
    }
    if (source.limbs) next.limbs = limbs;
    return next;
  };

  return { character, restore, isStatusField: (name: string) => shown.has(name) };
}
