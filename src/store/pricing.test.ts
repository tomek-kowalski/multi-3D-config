import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addModule, rotateModule, setPlacement, updateModuleConfiguration } from "@/domain/arrangement/operations";
import type { Arrangement } from "@/domain/arrangement/types";
import type { BedConfiguration } from "@/domain/beds/bedType";
import { commercialFingerprint } from "@/domain/commerce/fingerprint";
import { DEFAULT_ROOM } from "@/domain/room/defaults";
import type { Result } from "@/domain/shared/issues";
import { isCurrent, modulePrice, PRICE_DEBOUNCE_MS, resetPricingForTests, usePricingStore } from "./usePricingStore";

const unwrap = <T,>(r: Result<T>): T => {
  if (!r.ok) throw new Error(JSON.stringify(r.issues));
  return r.value;
};

/** A fake /api/pricing: every module costs 100 zł per line; answers can be delayed per call. */
let calls: { body: { arrangement: { modules: { id: string }[] }; fresh: boolean }; resolve: () => void }[] = [];
function evaluationFor(body: { arrangement: { modules: { id: string; configuration: unknown }[] } }, total: number) {
  return {
    evaluation: {
      currency: "PLN",
      decision: "cart",
      issues: [],
      checkedAt: new Date().toISOString(),
      totalMinor: total * body.arrangement.modules.length,
      modules: body.arrangement.modules.map((m) => ({ moduleId: m.id, typeId: "x", lines: [], totalMinor: total, availability: "available" })),
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  resetPricingForTests();
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(
      (url: string, init: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          const body = JSON.parse(String(init.body));
          const size = JSON.stringify(body.arrangement.modules.map((m: { configuration: unknown }) => m.configuration)).length;
          init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
          calls.push({ body, resolve: () => resolve(Response.json(evaluationFor(body, size))) });
        }),
    ),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function bed(): Arrangement {
  return unwrap(addModule({ room: { ...DEFAULT_ROOM, width: 6000 }, modules: [] }, "clickbed-o", undefined, "CFG-CLICKBED-O")).arrangement;
}

async function settle() {
  await vi.advanceTimersByTimeAsync(PRICE_DEBOUNCE_MS + 10);
}

describe("live pricing state", () => {
  it("prices the arrangement after a debounce and marks it current", async () => {
    const a = bed();
    usePricingStore.getState().schedule(a);
    expect(usePricingStore.getState().status).toBe("updating");
    await settle();
    expect(calls).toHaveLength(1);
    calls[0].resolve();
    await vi.runAllTimersAsync();
    const s = usePricingStore.getState();
    expect(s.status).toBe("ready");
    expect(isCurrent(s)).toBe(true);
    expect(modulePrice(s, a.modules[0])?.current).toBe(true);
  });

  it("never asks for prices when furniture is moved, rotated or folded", async () => {
    let a = bed();
    usePricingStore.getState().schedule(a);
    await settle();
    calls[0].resolve();
    await vi.runAllTimersAsync();
    a = unwrap(setPlacement(a, "module-1", { x: 1500 })).arrangement;
    usePricingStore.getState().schedule(a);
    a = unwrap(rotateModule(a, "module-1", 90)).arrangement;
    usePricingStore.getState().schedule(a);
    a = { ...a, modules: a.modules.map((m) => ({ ...m, state: "unfolded" })) };
    usePricingStore.getState().schedule(a);
    await settle();
    expect(calls).toHaveLength(1);
    expect(isCurrent(usePricingStore.getState())).toBe(true);
  });

  it("debounces rapid changes into one request and never lets an older answer win", async () => {
    let a = bed();
    const c = a.modules[0].configuration as BedConfiguration;
    for (const size of ["90x200", "120x200", "160x200"]) {
      a = unwrap(updateModuleConfiguration(a, "module-1", { ...c, size })).arrangement;
      usePricingStore.getState().schedule(a);
      await vi.advanceTimersByTimeAsync(50);
    }
    await settle();
    expect(calls).toHaveLength(1);
    // A change while the request runs: the first request is cancelled, the second answers.
    const older = a;
    a = unwrap(updateModuleConfiguration(a, "module-1", { ...c, size: "180x200" })).arrangement;
    usePricingStore.getState().schedule(a);
    await settle();
    expect(calls).toHaveLength(2);
    calls[0].resolve(); // aborted: ignored
    calls[1].resolve();
    await vi.runAllTimersAsync();
    const s = usePricingStore.getState();
    expect(s.evaluatedFingerprint).toBe(commercialFingerprint(a));
    expect(s.evaluatedFingerprint).not.toBe(commercialFingerprint(older));
  });

  it("keeps an unchanged module's price current while another module is recalculated", async () => {
    let a = bed();
    a = unwrap(addModule(a, "cabinet", undefined, "CFG-CABINET")).arrangement;
    usePricingStore.getState().schedule(a);
    await settle();
    calls[0].resolve();
    await vi.runAllTimersAsync();
    const c = a.modules[0].configuration as BedConfiguration;
    a = unwrap(updateModuleConfiguration(a, "module-1", { ...c, mattress: true, firmness: "H3" })).arrangement;
    usePricingStore.getState().schedule(a);
    const s = usePricingStore.getState();
    expect(isCurrent(s)).toBe(false);
    expect(modulePrice(s, a.modules[0])?.current).toBe(false);
    expect(modulePrice(s, a.modules[1])?.current).toBe(true);
    // The previous amount is kept (never replaced by zero) until the new one arrives.
    expect(s.evaluation?.totalMinor).toBeGreaterThan(0);
  });

  it("shares one request between simultaneous callers", async () => {
    const a = bed();
    const first = usePricingStore.getState().refresh(a, { fresh: true });
    const second = usePricingStore.getState().refresh(a, { fresh: true });
    expect(calls).toHaveLength(1);
    calls[0].resolve();
    expect(await first).toEqual(await second);
  });
});
