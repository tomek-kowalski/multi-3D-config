/**
 * Plain-language descriptions derived deterministically from authorized material data, for text that an
 * image model reads: a colour name from an sRGB hex value, and a finish class from the finish profile's
 * roughness / metalness / clearcoat. They add words, not information: nothing beyond the hex value and the
 * finish profile is assumed. Thresholds are documented here and covered by tests.
 */

function hsl(hex: string): { h: number; s: number; l: number; r: number; b: number; chroma: number } {
  const n = Number.parseInt(hex.slice(1), 16);
  const r = ((n >> 16) & 255) / 255;
  const g = ((n >> 8) & 255) / 255;
  const b = (n & 255) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  let h = 0;
  if (d !== 0) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return { h, s, l, r, b, chroma: d };
}

/** E.g. "#F2F0EA" → "off-white (warm)", "#484B50" → "dark grey (anthracite)", "#C9A273" → "light warm brown (honey)". */
export function colorWords(hex: string | null): string | null {
  if (!hex || !/^#[0-9A-Fa-f]{6}$/.test(hex)) return null;
  const { h, s, l, r, b, chroma } = hsl(hex);
  const undertone = r - b > 0.025 ? "warm" : b - r > 0.025 ? "cool" : "neutral";
  // Neutrals: little saturation or little absolute chroma (HSL saturation exaggerates near white / black),
  // or very light / very dark.
  if (s < 0.12 || chroma < 0.06 || l > 0.94 || l < 0.08) {
    if (l >= 0.96) return "pure white";
    if (l >= 0.9) return `off-white (${undertone})`;
    if (l >= 0.75) return `very light grey (${undertone})`;
    if (l >= 0.55) return `light grey (${undertone})`;
    if (l >= 0.35) return `medium grey (${undertone})`;
    if (l >= 0.2) return `dark grey (anthracite, ${undertone})`;
    if (l >= 0.08) return "very dark grey (near black)";
    return "black";
  }
  const shade = l >= 0.8 ? "very light" : l >= 0.62 ? "light" : l >= 0.42 ? "medium" : l >= 0.25 ? "dark" : "very dark";
  let hue: string;
  if (h < 15 || h >= 345) hue = "red";
  else if (h < 45) hue = l < 0.62 ? "brown" : "beige";
  else if (h < 70) hue = l < 0.5 ? "olive brown" : "yellow";
  else if (h < 165) hue = "green";
  else if (h < 200) hue = "teal";
  else if (h < 255) hue = "blue";
  else if (h < 290) hue = "violet";
  else hue = "pink";
  const wood = hue === "brown" ? (l >= 0.42 ? " (honey / medium wood tone)" : " (dark wood tone)") : "";
  return `${shade} ${hue}${wood}`;
}

export type FinishClass = "matte" | "satin" | "gloss" | "mirror-gloss";

/**
 * Sheen class from the finish profile: roughness ≥ 0.55 matte, ≥ 0.3 satin, ≥ 0.1 gloss, below that
 * mirror-gloss; a clearcoat of at least 0.5 makes it at least gloss (lacquered).
 */
export function finishClass(roughness: number | null, clearcoat = 0): FinishClass | null {
  if (roughness === null) return null;
  let c: FinishClass = roughness >= 0.55 ? "matte" : roughness >= 0.3 ? "satin" : roughness >= 0.1 ? "gloss" : "mirror-gloss";
  if (clearcoat >= 0.5 && (c === "matte" || c === "satin")) c = "gloss";
  return c;
}
