"use client";

import { useState } from "react";
import type { EvaluatedLine } from "@/domain/commerce/availability";
import { useLocaleStore, useT } from "@/i18n";
import { formatMinor } from "@/services/shop";
import { useArrangementStore } from "@/store/useArrangementStore";
import { isCurrent, modulePrice, usePricingStore } from "@/store/usePricingStore";
import { productNameOf, useShopCatalogStore } from "@/store/useShopCatalogStore";
import { typeName } from "./ArrangementPanel";

/** The module's priced lines merged per WooCommerce product (one SKU = one product position). */
function productsOf(lines: readonly EvaluatedLine[]) {
  const bySku = new Map<string, { sku: string; name: string; quantity: number; unitMinor: number | null; totalMinor: number | null }>();
  for (const l of lines) {
    const p = bySku.get(l.sku);
    if (!p) bySku.set(l.sku, { sku: l.sku, name: l.name ?? l.sku, quantity: l.quantity, unitMinor: l.unitMinor, totalMinor: l.totalMinor });
    else {
      p.quantity += l.quantity;
      p.totalMinor = p.totalMinor === null || l.totalMinor === null ? null : p.totalMinor + l.totalMinor;
    }
  }
  return [...bySku.values()];
}

/**
 * Always-visible price strip of the configurator: one row per piece of furniture in the arrangement (its
 * WooCommerce product name and gross price, each with its own expandable product breakdown), then the value
 * of the whole arrangement. Everything comes from the shared pricing state (usePricingStore): no extra
 * calculation or request when a row is expanded. While a new price is calculated the last amount stays,
 * dimmed and marked "Aktualizacja ceny…"; it is never shown as confirmed until it belongs to the current
 * configuration. Availability is only summarised here; the details stay in the order summary.
 */
export function LivePrice() {
  const t = useT();
  const locale = useLocaleStore((s) => s.locale);
  const modules = useArrangementStore((s) => s.arrangement.modules);
  const selectedId = useArrangementStore((s) => s.selectedModuleId);
  const pricing = usePricingStore();
  const catalog = useShopCatalogStore((s) => s.bySku);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  if (modules.length === 0) return null;

  const evaluation = pricing.evaluation;
  const current = isCurrent(pricing);
  const updating = pricing.status === "updating" || (!current && pricing.status !== "error" && pricing.status !== "no-shop");
  const failed = pricing.status === "error" || pricing.status === "no-shop";
  const money = (minor: number) => formatMinor(minor, evaluation?.currency ?? "PLN", locale);

  // Customer-facing names: the WooCommerce product name (from the pricing answer, else the loaded catalog);
  // identical products are numbered "(2)", "(3)" in arrangement order — never technical module ids.
  const baseNames = modules.map((m) => {
    const evaluated = evaluation?.modules.find((e) => e.moduleId === m.id);
    return evaluated?.productName ?? productNameOf(m, catalog) ?? typeName(t, m.typeId);
  });
  const names = baseNames.map((name, i) => {
    const same = baseNames.filter((n) => n === name).length;
    return same > 1 ? `${name} (${baseNames.slice(0, i + 1).filter((n) => n === name).length})` : name;
  });

  const amount = (minor: number | null | undefined, confirmed: boolean, testId: string, size = "text-base") => {
    if (minor === null || minor === undefined) {
      if (failed && !updating) return <span data-price={testId} className="text-sm font-medium text-red-700">{t("price.failed")}</span>;
      if (evaluation && !updating && confirmed) return <span data-price={testId} className="text-sm font-medium text-red-700">{t("price.failed")}</span>;
      return <span data-price={testId} className="text-sm text-stone-500">{t("price.calculating")}</span>;
    }
    return (
      <span data-price={testId} data-confirmed={confirmed} className={`${size} font-semibold tabular-nums transition-opacity ${confirmed ? "text-stone-900" : "text-stone-400"}`}>
        {money(minor)}
      </span>
    );
  };

  const toggle = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const needsSales = current && evaluation?.decision === "sales";
  return (
    <section
      aria-label={t("price.title")}
      aria-live="polite"
      aria-busy={updating}
      data-live-price
      className="sticky bottom-0 z-10 border-t border-stone-200 bg-white/95 px-6 py-3 backdrop-blur lg:static lg:bg-white"
    >
      <ul className="max-h-[38vh] space-y-0.5 overflow-y-auto">
        {modules.map((m, index) => {
          const own = modulePrice(pricing, m);
          // A furniture price is current while its own configuration is unchanged since the calculation.
          const confirmed = Boolean(own?.current) && pricing.status !== "error";
          const open = expanded.has(m.id);
          const panelId = `live-price-breakdown-${m.id}`;
          return (
            <li key={m.id} data-furniture-row={m.id} className={`rounded-md px-1 ${m.id === selectedId ? "bg-blue-50/60" : ""}`}>
              <div className="flex items-baseline justify-between gap-3 py-0.5">
                <button
                  type="button"
                  aria-expanded={open}
                  aria-controls={panelId}
                  onClick={() => toggle(m.id)}
                  className="flex min-w-0 items-baseline gap-1.5 text-left text-xs text-stone-700 hover:text-stone-900"
                  title={t("price.showProducts")}
                  data-furniture-name
                >
                  <span aria-hidden className={`inline-block transition-transform ${open ? "rotate-90" : ""}`}>
                    ▸
                  </span>
                  <span className="truncate font-medium">{names[index]}</span>
                </button>
                {amount(own?.module.totalMinor, confirmed, "furniture", "text-sm")}
              </div>
              {open && (
                <div id={panelId} data-price-breakdown className={`mb-1 rounded-md bg-stone-50 px-2 py-1.5 ${confirmed ? "" : "opacity-60"}`}>
                  {own ? (
                    <table className="w-full text-[11px] tabular-nums">
                      <thead className="text-stone-400">
                        <tr>
                          <th className="py-0.5 text-left font-normal">{t("price.product")}</th>
                          <th className="w-px whitespace-nowrap py-0.5 pl-2 text-right font-normal">{t("price.quantity")}</th>
                          <th className="w-px whitespace-nowrap py-0.5 pl-2 text-right font-normal">{t("price.unit")}</th>
                          <th className="w-px whitespace-nowrap py-0.5 pl-2 text-right font-normal">{t("price.value")}</th>
                        </tr>
                      </thead>
                      <tbody className="text-stone-700">
                        {productsOf(own.module.lines).map((p) => (
                          <tr key={p.sku} data-breakdown-sku={p.sku}>
                            <td className="max-w-0 truncate py-0.5 pr-2" title={p.name}>
                              {p.name}
                            </td>
                            <td className="w-px whitespace-nowrap py-0.5 pl-2 text-right">{p.quantity}</td>
                            <td className="w-px whitespace-nowrap py-0.5 pl-2 text-right">{p.unitMinor === null ? "—" : money(p.unitMinor)}</td>
                            <td className="w-px whitespace-nowrap py-0.5 pl-2 text-right font-medium">{p.totalMinor === null ? "—" : money(p.totalMinor)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  ) : (
                    <p className="text-[11px] text-stone-500">{t("price.calculating")}</p>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
      <div className="mt-1.5 flex items-baseline justify-between gap-3 border-t border-stone-100 pt-1.5">
        <span className="text-sm font-medium text-stone-900">{t("price.total")}</span>
        {amount(evaluation ? evaluation.totalMinor : null, current && pricing.status === "ready", "total")}
      </div>
      <div className="mt-1 flex items-center justify-between gap-3 text-[11px]">
        <span className="text-stone-500">{t("price.gross")}</span>
        {updating ? (
          <span className="text-stone-500" role="status">
            {t("price.updating")}
          </span>
        ) : failed ? (
          <button type="button" className="text-red-700 underline" onClick={() => void usePricingStore.getState().refresh(useArrangementStore.getState().arrangement)}>
            {t("price.retry")}
          </button>
        ) : needsSales ? (
          <span className="rounded bg-amber-50 px-1.5 py-0.5 font-medium text-amber-900">{t("price.salesConfirmation")}</span>
        ) : null}
      </div>
    </section>
  );
}
