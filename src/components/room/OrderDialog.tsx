"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { detectCollisions } from "@/domain/arrangement/collisions";
import type { EvaluatedLine, EvaluatedModule, LineAvailability } from "@/domain/commerce/availability";
import { buildOrder } from "@/domain/commerce/order";
import { formatIssue, isMessageKey, summaryValue, useLocaleStore, useT, type MessageKey, type Translate } from "@/i18n";
import { browserBff } from "@/services/bff";
import { cartClaimFor, savedQuoteFor } from "@/services/quotation";
import { formatMinor, prepareCart, submitCartForm, submitEnquiry, type EnquiryContactInput } from "@/services/shop";
import { useArrangementStore } from "@/store/useArrangementStore";
import { productNameOf, useShopCatalogStore } from "@/store/useShopCatalogStore";
import { buttonClass, IssueList, primaryButtonClass } from "@/components/ui/fields";
import { QuotePanel } from "./QuotePanel";
import { describeCollision, typeName } from "./ArrangementPanel";
import { isCurrent, usePricingStore } from "@/store/usePricingStore";
import { useQuoteGalleryStore } from "@/store/useQuoteGalleryStore";

const AVAILABILITY_KEY: Readonly<Record<LineAvailability, MessageKey>> = {
  available: "availability.available",
  backorder: "availability.backorder",
  insufficient: "availability.insufficient",
  unavailable: "availability.componentUnavailable",
  unknown: "availability.unknown",
};

const AVAILABILITY_TONE: Readonly<Record<LineAvailability, string>> = {
  available: "bg-emerald-50 text-emerald-800",
  backorder: "bg-sky-50 text-sky-800",
  insufficient: "bg-amber-50 text-amber-900",
  unavailable: "bg-amber-50 text-amber-900",
  unknown: "bg-stone-100 text-stone-700",
};

function moduleAvailabilityText(t: Translate, m: EvaluatedModule): string {
  if (m.productStock === "outofstock") return t("availability.productUnavailable");
  if (m.availability === "unavailable") {
    // The furniture's own main component (first line) unavailable: the product itself.
    return t(m.lines[0]?.availability === "unavailable" ? "availability.productUnavailable" : "availability.componentUnavailable");
  }
  return t(AVAILABILITY_KEY[m.availability]);
}

function lineDetail(t: Translate, line: EvaluatedLine): string {
  const parts: string[] = [t(line.issue === "not_found" ? "availability.notInShop" : line.issue === "no_price" ? "availability.noPrice" : AVAILABILITY_KEY[line.availability])];
  parts.push(t("availability.required", { count: line.requiredTotal ?? line.quantity }));
  if (line.stockQuantity !== undefined) parts.push(t("availability.inStock", { count: line.stockQuantity }));
  parts.push(t(line.backordersAllowed ? "availability.backordersAllowed" : "availability.backordersNotAllowed"));
  return parts.join(" · ");
}

type Submit = { kind: "idle" } | { kind: "busy" } | { kind: "error"; message: string } | { kind: "sent"; number: string | null };

/** The dialog's tabs: "arrangement" — ordering (Zamówienie), "quote" — quotation (Oferta). */
export type OrderDialogTab = "arrangement" | "quote";

/**
 * One dialog for the quotation ("Oferta") and the order ("Zamówienie"), opened on either tab by its own
 * button. Ordering: current WooCommerce gross prices and availability per piece of furniture, then either
 * the native WooCommerce cart (everything can be bought now) or the sales department (something cannot).
 * The configuration is never changed or reduced here. The quotation gallery is kept outside the dialog,
 * so it survives switching tabs.
 */
export function OrderDialog({ onClose, initialTab = "arrangement" }: { onClose: () => void; initialTab?: OrderDialogTab }) {
  const t = useT();
  const locale = useLocaleStore((s) => s.locale);
  const arrangement = useArrangementStore((s) => s.arrangement);
  const catalog = useShopCatalogStore((s) => s.bySku);
  const [tab, setTab] = useState<OrderDialogTab>(initialTab);
  // Closing the dialog stops a visualization still being generated.
  useEffect(() => () => useQuoteGalleryStore.getState().job?.cancel(), []);
  const title = t(tab === "quote" ? "quote.title" : "order.title");
  const [accepted, setAccepted] = useState<ReadonlySet<string>>(new Set());
  const [submit, setSubmit] = useState<Submit>({ kind: "idle" });
  const [enquiryOpen, setEnquiryOpen] = useState(false);
  const [contact, setContact] = useState<EnquiryContactInput>({ name: "", email: "", phone: "", message: "" });
  const idempotencyKey = useRef<string | null>(null);

  const result = useMemo(() => buildOrder(arrangement), [arrangement]);
  const order = result.ok ? result.value : null;
  const collisions = useMemo(() => detectCollisions(arrangement), [arrangement]);
  // The shared pricing state (the same one the live price strip shows). Opening the summary reads
  // WooCommerce without cache; later changes follow the configurator's debounced recalculation.
  const pricing = usePricingStore();
  const hasOrder = order !== null;
  useEffect(() => {
    if (tab === "arrangement" && hasOrder) void usePricingStore.getState().refresh(useArrangementStore.getState().arrangement, { fresh: true });
  }, [tab, hasOrder]);
  const current = isCurrent(pricing);
  const evaluation = pricing.evaluation;
  const loading = pricing.status === "updating" || !current;
  const state =
    pricing.status === "error" || pricing.status === "no-shop"
      ? ({ status: "error", code: pricing.status === "no-shop" ? "shop_not_configured" : (pricing.errorCode ?? "shop_unavailable"), issues: [] } as const)
      : current && evaluation
        ? ({ status: "ready", evaluation } as const)
        : ({ status: "loading" } as const);
  const update = (next: NonNullable<typeof evaluation>) => usePricingStore.getState().accept(useArrangementStore.getState().arrangement, next);
  const [priceNotice, setPriceNotice] = useState<string | null>(null);
  const shownTotal = current ? (evaluation?.totalMinor ?? null) : null;
  const priceChanged = (next: NonNullable<typeof evaluation>) => {
    if (next.totalMinor === shownTotal) return false;
    update(next);
    const fmt = (minor: number | null) => (minor === null ? t("order.priceIncomplete") : formatMinor(minor, next.currency, locale));
    setPriceNotice(t("order.priceChanged", { before: fmt(shownTotal), after: fmt(next.totalMinor) }));
    return true;
  };
  const money = (minor: number | null) => (minor === null || !evaluation ? null : formatMinor(minor, evaluation.currency, locale));

  // Confirmations: one checkbox per distinct text, covering every module that requires it.
  const confirmations = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const m of order?.modules ?? []) for (const c of m.confirmations) map.set(c.label, [...(map.get(c.label) ?? []), `${m.moduleId}:${c.id}`]);
    return [...map.entries()].map(([label, keys]) => ({ label, keys }));
  }, [order]);
  const allAccepted = confirmations.every((c) => c.keys.every((k) => accepted.has(k)));

  const decision = state.status === "ready" ? state.evaluation.decision : null;
  const busy = submit.kind === "busy";
  const moduleName = (moduleId: string, typeId: string) => {
    const m = arrangement.modules.find((x) => x.id === moduleId);
    return (m && productNameOf(m, catalog)) ?? typeName(t, typeId);
  };

  const toCart = async () => {
    if (!order || busy) return;
    setSubmit({ kind: "busy" });
    // A stored quotation of exactly this arrangement is linked through a single-use claim.
    const claim = await cartClaimFor(arrangement, browserBff);
    const answer = await prepareCart(arrangement, [...accepted], claim);
    if (answer.ok) {
      // The final WooCommerce check found another price: show it and let the customer confirm again.
      if (priceChanged(answer.value.evaluation)) {
        setSubmit({ kind: "idle" });
        return;
      }
      setPriceNotice(null);
      submitCartForm(answer.value.form); // Navigates away; the button stays disabled.
      return;
    }
    if (answer.evaluation) update(answer.evaluation);
    setSubmit({
      kind: "error",
      message: t(answer.code === "not_purchasable" ? "order.changedBeforeCart" : answer.code === "shop_unavailable" ? "order.shopUnavailable" : answer.code === "confirmations_required" ? "order.confirmationsRequired" : "order.cartFailed"),
    });
  };

  const sendEnquiry = async () => {
    if (!order || busy) return;
    idempotencyKey.current ??= crypto.randomUUID();
    setSubmit({ kind: "busy" });
    // Current WooCommerce prices immediately before sending; a changed amount is shown first.
    const latest = await usePricingStore.getState().refresh(arrangement, { fresh: true });
    if (!latest) {
      setSubmit({ kind: "error", message: t("order.shopUnavailable") });
      return;
    }
    if (priceChanged(latest)) {
      setSubmit({ kind: "idle" });
      return;
    }
    setPriceNotice(null);
    const answer = await submitEnquiry(arrangement, contact, idempotencyKey.current, savedQuoteFor(arrangement)?.id ?? null);
    if (answer.ok) {
      idempotencyKey.current = null;
      if (answer.value.evaluation) update(answer.value.evaluation);
      setSubmit({ kind: "sent", number: answer.value.number });
      return;
    }
    setSubmit({
      kind: "error",
      message: t(answer.code === "invalid_contact" ? "enquiry.invalidContact" : answer.code === "rate_limited" ? "enquiry.rateLimited" : "enquiry.failed"),
    });
  };

  const integrationError =
    state.status === "error" ? (state.code === "shop_not_configured" ? t("order.noShop") : t("order.shopUnavailable")) : decision === "unknown" ? t("order.shopUnavailable") : null;

  return (
    <div role="dialog" aria-modal="true" aria-labelledby="order-title" className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 p-0 sm:items-center sm:p-6" onClick={onClose}>
      <div
        className={`flex max-h-[92dvh] w-full flex-col rounded-t-2xl bg-white shadow-xl sm:rounded-2xl ${tab === "quote" ? "max-w-5xl" : "max-w-2xl"}`}
        onClick={(e) => e.stopPropagation()}
        data-dialog-tab={tab}
      >
        <header className="flex items-center justify-between border-b border-stone-200 px-6 py-4">
          <h2 id="order-title" className="text-lg font-semibold text-stone-900">
            {title}
          </h2>
          <button type="button" onClick={onClose} className="rounded-lg px-2 py-1 text-stone-500 hover:bg-stone-100" aria-label={t("common.close")}>
            ✕
          </button>
        </header>

        <div role="tablist" aria-label={title} className="grid grid-cols-2 border-b border-stone-200 text-sm font-semibold">
          {(
            [
              ["arrangement", t("order.scopeAll", { count: arrangement.modules.length })],
              ["quote", t("quote.tab")],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              id={`order-tab-${id}`}
              aria-selected={tab === id}
              aria-controls={`order-panel-${id}`}
              onClick={() => setTab(id)}
              className={`border-b-2 px-3 py-3 transition-colors ${tab === id ? "border-stone-900 text-stone-900" : "border-transparent text-stone-500 hover:text-stone-900"}`}
            >
              {label}
            </button>
          ))}
        </div>

        {tab === "quote" ? (
          <div role="tabpanel" id="order-panel-quote" aria-labelledby="order-tab-quote" className="flex-1 overflow-y-auto px-6 py-5">
            <QuotePanel />
          </div>
        ) : (
          <>
            <div role="tabpanel" id="order-panel-arrangement" aria-labelledby="order-tab-arrangement" className="flex-1 space-y-5 overflow-y-auto px-6 py-5">
              {!result.ok && <IssueList issues={result.issues} />}

              {collisions.length > 0 && (
                <div role="status" className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                  <p className="font-semibold">{t("order.collisionsWarning")}</p>
                  <ul className="mt-1 list-disc pl-4">
                    {collisions.map((c, i) => (
                      <li key={i}>{describeCollision(t, c, arrangement.modules)}</li>
                    ))}
                  </ul>
                </div>
              )}

              {integrationError && (
                <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">
                  {integrationError}
                </p>
              )}

              {order?.modules.map((m) => {
                const evaluated = evaluation?.modules.find((e) => e.moduleId === m.moduleId);
                const problems = evaluated?.lines.filter((l) => l.availability !== "available") ?? [];
                return (
                  <article key={m.moduleId} className="rounded-xl border border-stone-200 p-4" aria-busy={loading}>
                    <div className="flex items-baseline justify-between gap-3">
                      <h3 className="text-sm font-semibold text-stone-900">
                        {moduleName(m.moduleId, m.typeId)} <span className="font-normal text-stone-500">· {m.moduleId}</span>
                      </h3>
                      <span className={`text-sm font-semibold tabular-nums ${current ? "text-stone-900" : "text-stone-400"}`}>
                        {loading && !evaluated ? t("order.priceLoading") : (money(evaluated?.totalMinor ?? null) ?? (evaluated ? t("order.priceIncomplete") : ""))}
                      </span>
                    </div>
                    {evaluated && (
                      <p className={`mt-1 inline-block rounded-md px-2 py-0.5 text-xs font-medium ${AVAILABILITY_TONE[evaluated.availability]}`}>{moduleAvailabilityText(t, evaluated)}</p>
                    )}
                    <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-0.5 text-xs">
                      {m.summary.map((row) => (
                        <div key={row.labelKey} className="contents">
                          <dt className="text-stone-500">{isMessageKey(row.labelKey) ? t(row.labelKey) : row.labelKey}</dt>
                          <dd className="text-stone-800">{summaryValue((key, params) => (isMessageKey(key) ? t(key, params) : key), row)}</dd>
                        </div>
                      ))}
                    </dl>
                    {problems.length > 0 && (
                      <ul className="mt-2 space-y-1 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-950">
                        {problems.map((line) => (
                          <li key={`${line.sku}|${line.note ?? ""}`}>
                            <span className="font-medium">{line.name ?? line.sku}</span>: {lineDetail(t, line)}
                          </li>
                        ))}
                      </ul>
                    )}
                    <details className="mt-2 text-xs text-stone-600">
                      <summary className="cursor-pointer text-stone-500">{t("order.lines", { count: m.items.length })}</summary>
                      <ul className="mt-1 space-y-0.5 font-mono text-[11px]">
                        {(evaluated?.lines ?? m.items.map((i) => ({ ...i, name: null, unitMinor: null, availability: null }))).map((line) => (
                          <li key={`${line.sku}|${line.note ?? ""}`}>
                            {line.quantity} × {line.sku}
                            {line.note ? `  (${line.note})` : ""}
                            {line.unitMinor !== null ? ` · ${money(line.unitMinor)}` : ""}
                            {line.availability && line.availability !== "available" ? ` · ${t(AVAILABILITY_KEY[line.availability])}` : ""}
                          </li>
                        ))}
                      </ul>
                    </details>
                  </article>
                );
              })}

              {order && evaluation && (
                <div className="flex items-baseline justify-between border-t border-stone-200 pt-3">
                  <span className="text-sm font-semibold text-stone-900">{t("order.total")}</span>
                  <span className={`text-base font-semibold tabular-nums ${current ? "text-stone-900" : "text-stone-400"}`}>{money(evaluation.totalMinor) ?? t("order.priceIncomplete")}</span>
                </div>
              )}

              {order && decision === "sales" && !enquiryOpen && submit.kind !== "sent" && (
                <p role="status" className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                  {t("order.salesRequired")}
                </p>
              )}

              {order && decision === "cart" && confirmations.length > 0 && (
                <fieldset className="space-y-2">
                  <legend className="text-sm font-medium text-stone-800">{t("order.terms")}</legend>
                  {confirmations.map((c) => (
                    <label key={c.label} className="flex items-start gap-2 text-sm text-stone-700">
                      <input
                        type="checkbox"
                        className="mt-0.5 size-4 accent-stone-900"
                        checked={c.keys.every((k) => accepted.has(k))}
                        onChange={(e) =>
                          setAccepted((prev) => {
                            const next = new Set(prev);
                            for (const k of c.keys) {
                              if (e.target.checked) next.add(k);
                              else next.delete(k);
                            }
                            return next;
                          })
                        }
                      />
                      <span>{c.label}</span>
                    </label>
                  ))}
                </fieldset>
              )}

              {order && decision === "sales" && enquiryOpen && submit.kind !== "sent" && (
                <form
                  className="space-y-3 rounded-xl border border-stone-200 p-4"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void sendEnquiry();
                  }}
                >
                  <p className="text-sm font-medium text-stone-900">{t("enquiry.title")}</p>
                  <p className="text-xs text-stone-500">{t("enquiry.intro")}</p>
                  {(
                    [
                      ["name", "text", "name", true],
                      ["email", "email", "email", true],
                      ["phone", "tel", "tel", false],
                    ] as const
                  ).map(([field, type, autoComplete, required]) => (
                    <label key={field} className="block text-xs text-stone-700">
                      {t(`enquiry.${field}` as MessageKey)}
                      {required ? " *" : ""}
                      <input
                        type={type}
                        autoComplete={autoComplete}
                        required={required}
                        value={contact[field]}
                        maxLength={field === "phone" ? 40 : 200}
                        onChange={(e) => setContact((c) => ({ ...c, [field]: e.target.value }))}
                        className="mt-1 w-full rounded-lg border border-stone-300 px-3 py-2 text-sm"
                      />
                    </label>
                  ))}
                  <label className="block text-xs text-stone-700">
                    {t("enquiry.message")}
                    <textarea
                      value={contact.message}
                      maxLength={2000}
                      rows={3}
                      onChange={(e) => setContact((c) => ({ ...c, message: e.target.value }))}
                      className="mt-1 w-full rounded-lg border border-stone-300 px-3 py-2 text-sm"
                    />
                  </label>
                  <p className="text-[11px] text-stone-500">{t("enquiry.privacy")}</p>
                  <div className="flex justify-end gap-2">
                    <button type="button" className={buttonClass} disabled={busy} onClick={() => setEnquiryOpen(false)}>
                      {t("common.cancel")}
                    </button>
                    <button type="submit" className={primaryButtonClass} disabled={busy || loading}>
                      {busy ? t("enquiry.sending") : t("enquiry.send")}
                    </button>
                  </div>
                </form>
              )}

              {priceNotice && (
                <p role="alert" className="rounded-lg border border-sky-300 bg-sky-50 px-3 py-2 text-sm text-sky-900">
                  {priceNotice}
                </p>
              )}
              {submit.kind === "sent" && (
                <p role="status" className="rounded-lg border border-emerald-300 bg-emerald-50 px-3 py-2 text-sm text-emerald-900">
                  {t("enquiry.sent", { number: submit.number ?? "—" })}
                </p>
              )}
              {submit.kind === "error" && (
                <p role="alert" className="text-xs text-red-700">
                  {submit.message}
                </p>
              )}
              {state.status === "error" && state.issues.length > 0 && (
                <ul className="text-xs text-red-700">
                  {state.issues.map((issue, i) => (
                    <li key={i}>{formatIssue(t, issue)}</li>
                  ))}
                </ul>
              )}
              <p className="text-xs text-stone-500">{t("order.priceNote")}</p>
            </div>

            <footer className="flex flex-wrap items-center justify-end gap-2 border-t border-stone-200 px-6 py-4">
              {loading && <span className="mr-auto text-xs text-stone-500">{t("order.checking")}</span>}
              {decision === "sales" ? (
                !enquiryOpen &&
                submit.kind !== "sent" && (
                  <button type="button" className={primaryButtonClass} disabled={!order || loading || busy} onClick={() => setEnquiryOpen(true)}>
                    {t("order.toSales")}
                  </button>
                )
              ) : (
                <button type="button" className={primaryButtonClass} disabled={!order || decision !== "cart" || loading || busy || !allAccepted} onClick={() => void toCart()}>
                  {busy ? t("order.transferring") : t("order.toCart")}
                </button>
              )}
            </footer>
          </>
        )}
      </div>
    </div>
  );
}
