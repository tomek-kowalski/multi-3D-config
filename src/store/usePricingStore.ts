import { create } from "zustand";
import type { Arrangement } from "@/domain/arrangement/types";
import type { ArrangementEvaluation, EvaluatedModule } from "@/domain/commerce/availability";
import { commercialFingerprint, moduleCommercialKey } from "@/domain/commerce/fingerprint";
import { evaluateArrangement } from "@/services/shop";

/**
 * The one pricing state of the configurator. Every price the customer sees — the live price strip, the
 * order summary, quotations, the final check before the cart transfer or a sales enquiry — comes from the
 * same server evaluation (POST /api/pricing: the server rebuilds the order from the arrangement and prices
 * every SKU from WooCommerce). There is no pricing logic in the browser.
 *
 * - `fingerprint`: commercial fingerprint of the current arrangement (src/domain/commerce/fingerprint.ts);
 *   moving furniture or the camera does not change it, so it never triggers a request.
 * - `evaluation` / `evaluatedFingerprint`: the last successful calculation and what it was made for.
 *   A price is *current* only while both fingerprints are equal; a module's price stays current while its
 *   own key is unchanged (`moduleKeys`).
 * - Changes are debounced; a newer request cancels the older one, and an answer for an older arrangement
 *   never replaces a newer one.
 */
export type PricingStatus = "idle" | "updating" | "ready" | "error" | "no-shop";

interface PricingState {
  readonly fingerprint: string;
  readonly status: PricingStatus;
  readonly evaluation: ArrangementEvaluation | null;
  readonly evaluatedFingerprint: string | null;
  /** moduleId → commercial key of that module when `evaluation` was calculated. */
  readonly moduleKeys: ReadonlyMap<string, string>;
  readonly errorCode: string | null;
  readonly lastSuccessAt: string | null;
  /** Increases with every accepted calculation. */
  readonly revision: number;
}

interface PricingActions {
  /** Schedules a debounced calculation when the commercial fingerprint changed. */
  schedule: (arrangement: Arrangement) => void;
  /** Calculates now (fresh: WooCommerce read without cache). Resolves with the evaluation, or null. */
  refresh: (arrangement: Arrangement, options?: { fresh?: boolean }) => Promise<ArrangementEvaluation | null>;
  /** Accepts an evaluation obtained by the server for `arrangement` (cart transfer, enquiry). */
  accept: (arrangement: Arrangement, evaluation: ArrangementEvaluation) => void;
}

export const PRICE_DEBOUNCE_MS = 300;

let timer: ReturnType<typeof setTimeout> | null = null;
let controller: AbortController | null = null;
let inflight: { fingerprint: string; fresh: boolean; promise: Promise<ArrangementEvaluation | null> } | null = null;

function keysOf(arrangement: Arrangement): Map<string, string> {
  return new Map(arrangement.modules.map((m) => [m.id, moduleCommercialKey(m)]));
}

export const usePricingStore = create<PricingState & PricingActions>()((set, get) => {
  const run = (arrangement: Arrangement, fresh: boolean): Promise<ArrangementEvaluation | null> => {
    const fingerprint = commercialFingerprint(arrangement);
    // De-duplication: the same calculation already running is shared.
    if (inflight && inflight.fingerprint === fingerprint && (inflight.fresh || !fresh)) return inflight.promise;
    controller?.abort();
    const own = new AbortController();
    controller = own;
    if (arrangement.modules.length === 0) {
      set({ fingerprint, status: "idle", errorCode: null });
      return Promise.resolve(null);
    }
    set({ status: "updating" });
    const promise = evaluateArrangement(arrangement, { fresh, signal: own.signal })
      .then((answer) => {
        // Outdated (a newer arrangement exists) or cancelled: never overwrite newer state.
        if (own.signal.aborted || get().fingerprint !== fingerprint) return answer.ok ? answer.value : null;
        if (answer.ok) {
          set({
            status: answer.value.decision === "unknown" ? "error" : "ready",
            evaluation: answer.value,
            evaluatedFingerprint: fingerprint,
            moduleKeys: keysOf(arrangement),
            errorCode: answer.value.decision === "unknown" ? "shop_unavailable" : null,
            lastSuccessAt: answer.value.decision === "unknown" ? get().lastSuccessAt : answer.value.checkedAt,
            revision: get().revision + 1,
          });
          return answer.value;
        }
        set({ status: answer.code === "shop_not_configured" ? "no-shop" : "error", errorCode: answer.code });
        return null;
      })
      .catch(() => null)
      .finally(() => {
        if (inflight?.promise === promise) inflight = null;
      });
    inflight = { fingerprint, fresh, promise };
    return promise;
  };

  return {
    fingerprint: "",
    status: "idle",
    evaluation: null,
    evaluatedFingerprint: null,
    moduleKeys: new Map(),
    errorCode: null,
    lastSuccessAt: null,
    revision: 0,

    schedule: (arrangement) => {
      const fingerprint = commercialFingerprint(arrangement);
      const state = get();
      if (fingerprint === state.fingerprint && state.status !== "idle") return; // Non-commercial change.
      set({ fingerprint });
      if (timer) clearTimeout(timer);
      if (arrangement.modules.length === 0) {
        controller?.abort();
        set({ status: "idle", errorCode: null });
        return;
      }
      if (fingerprint === state.evaluatedFingerprint && state.evaluation) {
        // Back to an already calculated configuration (e.g. undo): reuse it.
        set({ status: "ready", errorCode: null });
        return;
      }
      set({ status: "updating" });
      timer = setTimeout(() => {
        timer = null;
        void run(arrangement, false);
      }, PRICE_DEBOUNCE_MS);
    },

    refresh: (arrangement, options = {}) => {
      if (timer) clearTimeout(timer);
      timer = null;
      set({ fingerprint: commercialFingerprint(arrangement) });
      return run(arrangement, options.fresh === true);
    },

    accept: (arrangement, evaluation) => {
      const fingerprint = commercialFingerprint(arrangement);
      if (fingerprint !== get().fingerprint) return;
      set({
        status: evaluation.decision === "unknown" ? "error" : "ready",
        evaluation,
        evaluatedFingerprint: fingerprint,
        moduleKeys: keysOf(arrangement),
        lastSuccessAt: evaluation.decision === "unknown" ? get().lastSuccessAt : evaluation.checkedAt,
        revision: get().revision + 1,
      });
    },
  };
});

/** Whether the shown evaluation belongs to the current configuration. */
export function isCurrent(state: Pick<PricingState, "fingerprint" | "evaluatedFingerprint" | "evaluation">): boolean {
  return state.evaluation !== null && state.evaluatedFingerprint === state.fingerprint;
}

/** The module's evaluated price and whether it is still current (its own configuration unchanged). */
export function modulePrice(
  state: Pick<PricingState, "evaluation" | "moduleKeys">,
  module: Parameters<typeof moduleCommercialKey>[0],
): { readonly module: EvaluatedModule; readonly current: boolean } | null {
  const evaluated = state.evaluation?.modules.find((m) => m.moduleId === module.id);
  if (!evaluated) return null;
  return { module: evaluated, current: state.moduleKeys.get(module.id) === moduleCommercialKey(module) };
}

/** Keeps the pricing state in step with the arrangement (called once by the configurator). */
export function bindLivePricing(subscribe: (listener: (arrangement: Arrangement) => void) => () => void, initial: Arrangement): () => void {
  usePricingStore.getState().schedule(initial);
  return subscribe((arrangement) => usePricingStore.getState().schedule(arrangement));
}

/** Test hook: resets timers and requests. */
export function resetPricingForTests(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  controller?.abort();
  controller = null;
  inflight = null;
  usePricingStore.setState({ fingerprint: "", status: "idle", evaluation: null, evaluatedFingerprint: null, moduleKeys: new Map(), errorCode: null, lastSuccessAt: null, revision: 0 });
}
