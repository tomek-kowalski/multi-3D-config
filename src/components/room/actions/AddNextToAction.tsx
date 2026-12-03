"use client";

import { useMemo, useState } from "react";
import { buttonClass, SelectField } from "@/components/ui/fields";
import { listFurnitureTypes } from "@/domain/modules/registry";
import { useT } from "@/i18n";
import { useArrangementStore } from "@/store/useArrangementStore";
import { productConfiguration, useShopCatalogStore } from "@/store/useShopCatalogStore";
import { typeName } from "../moduleName";
import type { FurnitureActionProps } from "./types";

/**
 * Dodaj obok: another product, placed to the left / right of the selected furniture. The chosen product
 * is kept by the caller when given (`choice` / `onChoose`), otherwise for as long as the module is open.
 */
export function AddNextToAction({
  onResult,
  choice,
  onChoose,
}: FurnitureActionProps & { choice?: string; onChoose?: (value: string) => void }) {
  const t = useT();
  const store = useArrangementStore.getState;
  const catalog = useShopCatalogStore((s) => s.bySku);
  // The shop's configurable products seen in the picker; templates only without a shop.
  const nextOptions = useMemo(
    () =>
      catalog.size > 0
        ? [...catalog.values()].map((p) => ({ value: `sku:${p.sku}`, label: p.name }))
        : listFurnitureTypes().map((ty) => ({ value: `type:${ty.id}`, label: typeName(t, ty.id) })),
    [catalog, t],
  );
  const [ownChoice, setOwnChoice] = useState("");
  const nextChoice = choice ?? ownChoice;
  const setNextChoice = onChoose ?? setOwnChoice;
  const nextValue = nextOptions.some((o) => o.value === nextChoice) ? nextChoice : (nextOptions[0]?.value ?? "");
  const addNext = (side: "left" | "right") => {
    if (nextValue.startsWith("sku:")) {
      const product = catalog.get(nextValue.slice(4));
      if (product) return onResult(store().addModuleNextTo(product.templateId, side, { productSku: product.sku, configuration: productConfiguration(product) }));
    }
    onResult(store().addModuleNextTo(nextValue.slice(5), side));
  };
  return (
    <>
      <SelectField label={t("arrangement.addNextTo")} value={nextValue} options={nextOptions} onChange={setNextChoice} />
      <div className="grid grid-cols-2 gap-2">
        <button type="button" className={buttonClass} onClick={() => addNext("left")}>
          ← {t("arrangement.toLeft")}
        </button>
        <button type="button" className={buttonClass} onClick={() => addNext("right")}>
          {t("arrangement.toRight")} →
        </button>
      </div>
    </>
  );
}
