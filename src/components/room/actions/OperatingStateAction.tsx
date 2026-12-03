"use client";

import { Segmented } from "@/components/ui/fields";
import { getFurnitureType } from "@/domain/modules/registry";
import type { ModuleInstance } from "@/domain/modules/types";
import { useT } from "@/i18n";
import { useArrangementStore } from "@/store/useArrangementStore";
import { stateName } from "../moduleName";
import type { FurnitureActionProps } from "./types";

/** Whether the furniture has operating states to switch between (static furniture has one). */
export const hasOperatingStates = (module: ModuleInstance): boolean =>
  getFurnitureType(module.typeId).states(module.configuration).length > 1;

/** Stan pracy: e.g. folded / unfolded for a wall bed; the change is validated by the store. */
export function OperatingStateAction({ module, onResult }: FurnitureActionProps) {
  const t = useT();
  const store = useArrangementStore.getState;
  const states = getFurnitureType(module.typeId).states(module.configuration);
  return (
    <Segmented
      label={t("arrangement.state")}
      labelHidden // the module's heading already reads "Stan pracy"
      value={module.state}
      options={states.map((s) => ({ value: s, label: stateName(t, s) }))}
      onChange={(s) => onResult(store().setModuleState(module.id, s))}
    />
  );
}
