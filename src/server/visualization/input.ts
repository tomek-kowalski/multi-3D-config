import "server-only";
import type { NextRequest } from "next/server";
import { PHOTO_VIEWS } from "@/components/three/photo/photoCamera";
import { parseEnhancementOptions } from "@/domain/visualization/enhancement";
import { errorJson, readJson } from "@/server/http";
import { getCatalog } from "@/server/shop/catalog";
import { readShopConfig } from "@/server/shop/config";
import { canonicalSnapshot } from "@/server/snapshots";
import type { CameraChoice } from "./generation";

/** Input of the generation and estimate routes: JSON {snapshot, options, camera}. No image. */

const MAX_BODY = 320_000;

export function parseCamera(data: unknown): CameraChoice | null {
  if (!data || typeof data !== "object") return null;
  const d = data as Record<string, unknown>;
  if (d.kind === "current") return { kind: "current" };
  if (d.kind === "view" && (d.view === "auto" || PHOTO_VIEWS.some((v) => v.id === d.view))) return { kind: "view", view: d.view as CameraChoice & { kind: "view" } extends { view: infer V } ? V : never };
  if (d.kind === "coverage" && Array.isArray(d.moduleIds) && d.moduleIds.length > 0 && d.moduleIds.length <= 40 && d.moduleIds.every((id) => typeof id === "string" && id.length <= 80)) {
    const az = d.azimuthDeg;
    const el = d.elevationDeg;
    if (typeof az === "number" && typeof el === "number" && Number.isFinite(az) && Number.isFinite(el)) return { kind: "coverage", moduleIds: d.moduleIds as string[], azimuthDeg: az, elevationDeg: el };
  }
  return null;
}

/** WooCommerce product names from the cached catalog (none when the shop cannot be read: names unknown). */
export async function productNames(): Promise<Map<string, string>> {
  const shop = readShopConfig();
  if (!shop) return new Map();
  const catalog = await getCatalog(shop).catch(() => null);
  return new Map((catalog?.products ?? []).map((p) => [p.sku, p.name]));
}

export async function readGenerationInput(request: NextRequest) {
  const body = await readJson(request, MAX_BODY);
  if (!body) return { error: errorJson("invalid_request", 400) } as const;
  const snapshot = canonicalSnapshot(body.snapshot);
  if (!snapshot) return { error: errorJson("invalid_snapshot", 422) } as const;
  const options = parseEnhancementOptions(body.options);
  if (!options) return { error: errorJson("invalid_options", 422) } as const;
  const camera = parseCamera(body.camera);
  if (!camera) return { error: errorJson("invalid_camera", 422) } as const;
  return { snapshot, options, camera } as const;
}
