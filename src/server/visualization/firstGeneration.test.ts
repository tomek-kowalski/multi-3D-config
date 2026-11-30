import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { planCoverage } from "@/components/three/photo/photoCamera";
import { detectCollisions } from "@/domain/arrangement/collisions";
import { buildOrder } from "@/domain/commerce/order";
import { importArrangementJson } from "@/domain/serialization/arrangementJson";
import { toSnapshotDocument } from "@/domain/sharing/snapshot";
import { DEFAULT_ENHANCEMENT_OPTIONS } from "@/domain/visualization/enhancement";
import { validateScene } from "@/domain/visualization/scene";
import { canonicalSnapshot } from "@/server/snapshots";
import { buildGenerationRequest, insideRoomCamera } from "./generation";
import { productNames } from "./input";
import { estimateTokens, MAX_PROMPT_CHARS } from "./pricing";

// The local shop's configurable products, as its catalog lists them (GET /api/catalog/products).
vi.mock("@/server/shop/catalog", () => ({
  getCatalog: vi.fn(async () => ({
    products: [
      { sku: "CFG-CLICKBED-O", name: "ClickBed O" },
      { sku: "CFG-CABINET", name: "Szafka modułowa" },
    ],
    problems: [],
    currency: "PLN",
    loadedAt: "",
  })),
}));

/**
 * Readiness of the representative configuration for the first paid generation
 * (docs/ai-test/first-generation.uklad-mebli.json — importable in "Układ mebli"): an unfolded wall bed
 * with mattress between two cabinets with drawers, doors and handles, two windows and a door.
 */
describe("first paid generation: representative configuration", () => {
  const arrangement = (() => {
    const r = importArrangementJson(readFileSync("docs/ai-test/first-generation.uklad-mebli.json", "utf8"));
    if (!r.ok) throw new Error(JSON.stringify(r.issues));
    return r.value;
  })();

  it("is a valid, orderable, collision-free arrangement of the required elements", () => {
    expect(arrangement.modules.map((m) => [m.typeId, m.state, m.productSku])).toEqual([
      ["cabinet", "closed", "CFG-CABINET"],
      ["cabinet", "closed", "CFG-CABINET"],
      ["clickbed-o", "unfolded", "CFG-CLICKBED-O"],
    ]);
    expect(arrangement.room.openings.map((o) => o.kind).sort()).toEqual(["door", "window", "window"]);
    expect(detectCollisions(arrangement)).toEqual([]);
    expect(buildOrder(arrangement).ok).toBe(true);
  });

  it("builds a complete, valid request from structured data only", async () => {
    vi.stubEnv("WOOCOMMERCE_URL", "http://shop.test");
    const plan = planCoverage(arrangement, 16 / 9);
    expect(plan.uncovered).toEqual([]);
    const v = plan.views[0];
    const camera = v.kind === "standard" ? ({ kind: "view", view: v.view } as const) : ({ kind: "coverage", moduleIds: v.moduleIds, azimuthDeg: v.azimuthDeg, elevationDeg: v.elevationDeg } as const);
    const snapshot = canonicalSnapshot(toSnapshotDocument({ arrangement, presentation: {} }))!;
    const r = await buildGenerationRequest({
      arrangement: snapshot.snapshot.arrangement,
      arrangementSha256: snapshot.arrangementSha256,
      presentation: {},
      camera,
      options: DEFAULT_ENHANCEMENT_OPTIONS,
      productNames: await productNames(),
    });
    vi.unstubAllEnvs();
    expect(validateScene(JSON.parse(JSON.stringify(r.scene))).ok).toBe(true);
    expect(r.api).toEqual({ model: "gpt-image-2.6-sunburst", preset: "detail", quality: "high", complexity: "high", size: "2048x1152", n: 1, outputFormat: "png" });
    expect(r.prompt.length).toBeLessThan(MAX_PROMPT_CHARS);
    // Product identities from the catalog.
    expect(r.scene.furniture.map((f) => f.product.name)).toEqual(["Szafka modułowa", "Szafka modułowa", "ClickBed O"]);
    // Every component of the furniture has geometry, except parts no source describes (stated as such).
    const bed = r.scene.furniture[2];
    expect(bed.components.filter((c) => c.size === null).map((c) => c.kind)).toEqual([]);
    for (const cabinet of r.scene.furniture.slice(0, 2)) {
      expect(cabinet.components.every((c) => c.size && c.at)).toBe(true);
      expect(cabinet.components.filter((c) => c.kind === "handle")).toHaveLength(4); // door + 3 drawers
    }
    // Materials: resolved from the registry; only the bed's mattress and mechanism colours are unknown
    // (not in the supplied assets), and nothing else.
    const unknownColour = Object.entries(r.scene.materials).filter(([, m]) => m.color.hex === null).map(([k]) => k);
    const unknownUsers = new Set(r.scene.furniture.flatMap((f) => f.components.filter((c) => c.material && unknownColour.includes(c.material)).map((c) => c.kind)));
    expect([...unknownUsers].sort()).toEqual(["lifting-mechanism", "mattress"]);
    expect(Object.values(r.scene.materials).some((m) => m.decor?.code === "K003")).toBe(true); // bed front
    expect(Object.values(r.scene.materials).some((m) => m.decor?.code === "8685")).toBe(true); // bed body
    expect(estimateTokens(r.prompt.length).costMicro).toBeLessThan(100_000);
    // A photograph taken from inside the room: below the ceiling, within the walls, everything in frame.
    const { position, fov } = r.scene.camera;
    const room = arrangement.room;
    expect(position[0]).toBeGreaterThan(0);
    expect(position[0]).toBeLessThan(room.width);
    expect(position[2]).toBeGreaterThan(0);
    expect(position[2]).toBeLessThan(room.depth);
    expect(position[1]).toBeLessThan(room.height);
    expect(fov).toBeGreaterThanOrEqual(40);
    expect(fov).toBeLessThanOrEqual(75);
    const fitted = insideRoomCamera(arrangement, { position: position.map((v) => v / 1000), target: r.scene.camera.target.map((v) => v / 1000), fov }, 16 / 9);
    expect(fitted.moved).toBe(false); // already inside: stable
    expect(fitted.fov).toBe(fov); // and everything already fits at this lens
  });
});
