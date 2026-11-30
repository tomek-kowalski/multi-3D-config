"use client";

import type { EvaluatedLine } from "@/domain/commerce/availability";
import { useLocaleStore, useT } from "@/i18n";
import { formatMinor } from "@/services/shop";
import { useArrangementStore } from "@/store/useArrangementStore";
import { modulePrice, usePricingStore } from "@/store/usePricingStore";

/**
 * Gross price of one selected configuration element of the selected module, next to its control. It is
 * the sum of the module's priced lines of that element's group (WooLineItem.group) from the shared pricing
 * state — no separate calculation and no extra request. Every line belongs to exactly one group, so the
 * element prices add up to "Cena modułu". Nothing is shown for unselected elements (no lines) or outside
 * the room configurator (no selected module).
 */
export function useItemPrice(group: string): { lines: readonly EvaluatedLine[]; totalMinor: number | null; current: boolean; currency: string } | null {
  const selected = useArrangementStore((s) => s.arrangement.modules.find((m) => m.id === s.selectedModuleId) ?? null);
  const evaluation = usePricingStore((s) => s.evaluation);
  const moduleKeys = usePricingStore((s) => s.moduleKeys);
  const status = usePricingStore((s) => s.status);
  if (!selected || !evaluation) return null;
  const priced = modulePrice({ evaluation, moduleKeys }, selected);
  if (!priced) return null;
  const lines = priced.module.lines.filter((l) => l.group === group);
  if (lines.length === 0) return null;
  const totalMinor = lines.every((l) => l.totalMinor !== null) ? lines.reduce((sum, l) => sum + (l.totalMinor ?? 0), 0) : null;
  return { lines, totalMinor, current: priced.current && status !== "error", currency: evaluation.currency };
}

export function ItemPrice({ group }: { group: string }) {
  const t = useT();
  const locale = useLocaleStore((s) => s.locale);
  const price = useItemPrice(group);
  if (!price) return null;
  const money = (minor: number) => formatMinor(minor, price.currency, locale);
  const tone = price.current ? "text-stone-700" : "text-stone-400";
  if (price.totalMinor === null) {
    return (
      <span data-item-price={group} className="shrink-0 text-xs text-stone-400">
        {t("price.itemUnavailable")}
      </span>
    );
  }
  // A single component in several pieces: "2 × 50,00 zł = 100,00 zł".
  const single = price.lines.length === 1 && price.lines[0].quantity > 1 && price.lines[0].unitMinor !== null ? price.lines[0] : null;
  return (
    <span data-item-price={group} data-confirmed={price.current} className={`shrink-0 text-xs font-medium tabular-nums ${tone}`} title={t("price.gross")}>
      {single ? `${single.quantity} × ${money(single.unitMinor!)} = ` : ""}
      {money(price.totalMinor)}
    </span>
  );
}

/** A labelled element price inside a section (e.g. "Korpus", "Półki"); hidden while the element is not selected. */
export function ItemPriceRow({ label, group }: { label: string; group: string }) {
  const price = useItemPrice(group);
  if (!price) return null;
  return (
    <div className="flex items-baseline justify-between gap-3 text-xs" data-item-row={group}>
      <span className="text-stone-500">{label}</span>
      <ItemPrice group={group} />
    </div>
  );
}
