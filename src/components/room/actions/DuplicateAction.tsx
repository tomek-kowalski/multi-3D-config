"use client";

import { buttonClass } from "@/components/ui/fields";
import { useT } from "@/i18n";
import { useArrangementStore } from "@/store/useArrangementStore";
import type { FurnitureActionProps } from "./types";

/** Powiel moduł: a copy with its own configuration, to the left / right (relative to the front). */
export function DuplicateAction({ onResult }: FurnitureActionProps) {
  const t = useT();
  const store = useArrangementStore.getState;
  return (
    <>
      <p className="text-xs text-stone-500">{t("arrangement.duplicateHint")}</p>
      <div className="grid grid-cols-2 gap-2">
        <button type="button" className={buttonClass} onClick={() => onResult(store().duplicateSelected("left"))}>
          ← {t("arrangement.toLeft")}
        </button>
        <button type="button" className={buttonClass} onClick={() => onResult(store().duplicateSelected("right"))}>
          {t("arrangement.toRight")} →
        </button>
      </div>
    </>
  );
}
