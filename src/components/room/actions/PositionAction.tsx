"use client";

import { MmField } from "@/components/ui/fields";
import { getFurnitureType } from "@/domain/modules/registry";
import { useT } from "@/i18n";
import { useArrangementStore } from "@/store/useArrangementStore";
import { commitPlacement } from "./placement";
import type { FurnitureActionProps } from "./types";

/** Położenie: X, Z and the mounting height, in millimetres. */
export function PositionAction({ module }: FurnitureActionProps) {
  const t = useT();
  const room = useArrangementStore((s) => s.arrangement.room);
  const footprint = getFurnitureType(module.typeId).footprint(module.configuration);
  return (
    <>
      <p className="text-xs text-stone-500">{t("arrangement.positionHint")}</p>
      <div className="grid grid-cols-2 gap-2">
        <MmField label={t("arrangement.x")} value={module.placement.x} min={0} max={room.width} onCommit={commitPlacement(module.id, "x")} />
        <MmField label={t("arrangement.z")} value={module.placement.z} min={0} max={room.depth} onCommit={commitPlacement(module.id, "z")} />
        <MmField
          label={t("arrangement.y")}
          value={module.placement.y}
          min={0}
          max={Math.max(0, room.height - footprint.height)}
          onCommit={commitPlacement(module.id, "y")}
        />
      </div>
    </>
  );
}
