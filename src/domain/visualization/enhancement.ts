/**
 * Context options for the AI enhancement of a quotation visualization ("Pora dnia", "Styl oświetlenia",
 * …). They describe only the photograph around the furniture: light, room character, decoration and
 * people. They never change the furniture configuration, the selected products or the prices, and they
 * are not part of the arrangement, its fingerprint or the order.
 *
 * Shared by the browser (the controls) and the configurator's server (validation and the request to the
 * AI provider), so both accept exactly the same values.
 */

export const TIME_OF_DAY = ["auto", "morning", "midday", "afternoon", "evening", "night"] as const;
export const LIGHTING_STYLE = ["auto", "natural", "soft", "warm", "cool", "dramatic"] as const;
export const ROOM_TYPE = ["auto", "bedroom", "living", "kids", "guest", "office", "studio"] as const;
export const DECOR_LEVEL = ["none", "minimal", "moderate", "rich"] as const;
export const PEOPLE = ["none", "one", "several"] as const;

export type TimeOfDay = (typeof TIME_OF_DAY)[number];
export type LightingStyle = (typeof LIGHTING_STYLE)[number];
export type RoomType = (typeof ROOM_TYPE)[number];
export type DecorLevel = (typeof DECOR_LEVEL)[number];
export type People = (typeof PEOPLE)[number];

/** Free-text customer instructions: length limit (characters). */
export const MAX_INSTRUCTIONS = 500;

export interface EnhancementOptions {
  readonly timeOfDay: TimeOfDay;
  readonly lighting: LightingStyle;
  readonly roomType: RoomType;
  readonly decor: DecorLevel;
  readonly people: People;
  /** "Dodatkowe instrukcje": context only; it can never override the preservation rules. */
  readonly instructions: string;
}

export const DEFAULT_ENHANCEMENT_OPTIONS: EnhancementOptions = {
  timeOfDay: "auto",
  lighting: "auto",
  roomType: "auto",
  decor: "minimal",
  people: "none",
  instructions: "",
};

/** The option fields with their allowed values, in the order the controls show them. */
export const ENHANCEMENT_CHOICES = {
  timeOfDay: TIME_OF_DAY,
  lighting: LIGHTING_STYLE,
  roomType: ROOM_TYPE,
  decor: DECOR_LEVEL,
  people: PEOPLE,
} as const;

export type EnhancementChoiceField = keyof typeof ENHANCEMENT_CHOICES;

function pick<T extends string>(allowed: readonly T[], value: unknown, fallback: T): T | null {
  if (value === undefined) return fallback;
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : null;
}

/** Control characters except line breaks and tabs are removed; whitespace is trimmed. */
export function cleanInstructions(value: string): string {
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim();
}

/** Strict validation (server side): unknown values or too long instructions are rejected, not repaired. */
export function parseEnhancementOptions(data: unknown): EnhancementOptions | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const d = data as Record<string, unknown>;
  const D = DEFAULT_ENHANCEMENT_OPTIONS;
  const timeOfDay = pick(TIME_OF_DAY, d.timeOfDay, D.timeOfDay);
  const lighting = pick(LIGHTING_STYLE, d.lighting, D.lighting);
  const roomType = pick(ROOM_TYPE, d.roomType, D.roomType);
  const decor = pick(DECOR_LEVEL, d.decor, D.decor);
  const people = pick(PEOPLE, d.people, D.people);
  if (d.instructions !== undefined && typeof d.instructions !== "string") return null;
  const instructions = cleanInstructions(typeof d.instructions === "string" ? d.instructions : "");
  if (!timeOfDay || !lighting || !roomType || !decor || !people || instructions.length > MAX_INSTRUCTIONS) return null;
  return { timeOfDay, lighting, roomType, decor, people, instructions };
}
