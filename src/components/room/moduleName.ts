"use client";

import { useCallback } from "react";
import type { ArrangementEvaluation } from "@/domain/commerce/availability";
import type { CatalogProduct } from "@/domain/commerce/catalog";
import type { ModuleInstance } from "@/domain/modules/types";
import { getFurnitureType } from "@/domain/modules/registry";
import { isMessageKey, useT, type Translate } from "@/i18n";
import { usePricingStore } from "@/store/usePricingStore";
import { productNameOf, useShopCatalogStore } from "@/store/useShopCatalogStore";

/** Name of a furniture template (translations); for a placed module use `moduleDisplayName`. */
export function typeName(t: Translate, typeId: string): string {
  const key = getFurnitureType(typeId).nameKey;
  return isMessageKey(key) ? t(key) : typeId;
}

/** Name of an operational state (e.g. "Złożone"); an unknown state shows its id. */
export function stateName(t: Translate, state: string): string {
  const key = `state.${state}`;
  return isMessageKey(key) ? t(key) : state;
}

type NamedModule =Pick<ModuleInstance, "id" | "typeId" | "productSku">;

/**
 * Customer-facing name of a placed module. Product names change in WooCommerce (e.g. every season), so
 * they are never hardcoded: the shop's current name comes first — from the server's pricing answer (loaded
 * automatically for every arrangement), else from the catalog seen in the product picker. The template
 * name from the translations is only the fallback without a shop (development) or before the first answer.
 */
export function moduleDisplayName(
  t: Translate,
  module: NamedModule,
  evaluation: ArrangementEvaluation | null,
  catalog: ReadonlyMap<string, CatalogProduct>,
): string {
  const evaluated = evaluation?.modules.find((e) => e.moduleId === module.id);
  return evaluated?.productName ?? productNameOf(module, catalog) ?? typeName(t, module.typeId);
}

/** `moduleDisplayName` bound to the current translations, pricing answer and shop catalog. */
export function useModuleName(): (module: NamedModule) => string {
  const t = useT();
  const evaluation = usePricingStore((s) => s.evaluation);
  const catalog = useShopCatalogStore((s) => s.bySku);
  return useCallback((module: NamedModule) => moduleDisplayName(t, module, evaluation, catalog), [t, evaluation, catalog]);
}
