"use client";

import { buttonClass, MmField } from "@/components/ui/fields";
import { useT } from "@/i18n";
import { useArrangementStore } from "@/store/useArrangementStore";
import { commitPlacement } from "./placement";
import type { FurnitureActionProps } from "./types";

/** Obrót: the numeric angle and 90° turns to the left / right. */
export function RotationAction({ module, onResult }: FurnitureActionProps) {
  const t = useT();
  const store = useArrangementStore.getState;
  return (
    <>
      <MmField label={t("arrangement.rotation")} unit="°" step={0.1} value={module.placement.rotationDeg} onCommit={commitPlacement(module.id, "rotationDeg")} />
      <div className="grid grid-cols-2 gap-2">
        <button type="button" className={buttonClass} onClick={() => onResult(store().rotateModule(module.id, 90))}>
          ⟲ {t("arrangement.rotateLeft")}
        </button>
        <button type="button" className={buttonClass} onClick={() => onResult(store().rotateModule(module.id, -90))}>
          ⟳ {t("arrangement.rotateRight")}
        </button>
      </div>
    </>
  );
}
