"use client";

import { useId, useState, type ComponentType } from "react";
import { IssueList } from "@/components/ui/fields";
import type { ModuleInstance } from "@/domain/modules/types";
import type { Arrangement } from "@/domain/arrangement/types";
import type { Issue } from "@/domain/shared/issues";
import { useT, type MessageKey } from "@/i18n";
import { useArrangementStore, type ActionResult } from "@/store/useArrangementStore";
import {
  CloseIcon,
  CopyIcon,
  MagnetIcon,
  MoveIcon,
  PlusSquareIcon,
  RotateIcon,
  RulerIcon,
  SlidersIcon,
  TrashIcon,
  UnfoldIcon,
} from "./actionIcons";
import { AddNextToAction } from "./AddNextToAction";
import { DuplicateAction } from "./DuplicateAction";
import { hasOperatingStates, OperatingStateAction } from "./OperatingStateAction";
import { PositionAction } from "./PositionAction";
import { RotationAction } from "./RotationAction";
import { issuesOf, type FurnitureActionProps } from "./types";
import { WallDistancesAction } from "./WallDistancesAction";
import { WallDockingAction } from "./WallDockingAction";

export type FurnitureActionId = "position" | "rotation" | "docking" | "distances" | "state" | "duplicate" | "addNext";

interface FurnitureAction {
  readonly id: FurnitureActionId;
  readonly label: MessageKey;
  readonly Icon: ComponentType<{ className?: string }>;
  readonly Panel: ComponentType<FurnitureActionProps>;
  /** Shown only for furniture that supports it (absent: every furniture type). */
  readonly supports?: (module: ModuleInstance) => boolean;
}

const ACTIONS: readonly FurnitureAction[] = [
  { id: "position", label: "furnitureActions.position", Icon: MoveIcon, Panel: PositionAction },
  { id: "rotation", label: "furnitureActions.rotation", Icon: RotateIcon, Panel: RotationAction },
  { id: "docking", label: "furnitureActions.docking", Icon: MagnetIcon, Panel: WallDockingAction },
  { id: "distances", label: "furnitureActions.distances", Icon: RulerIcon, Panel: WallDistancesAction },
  { id: "state", label: "arrangement.state", Icon: UnfoldIcon, Panel: OperatingStateAction, supports: hasOperatingStates },
  { id: "duplicate", label: "arrangement.duplicate", Icon: CopyIcon, Panel: DuplicateAction },
  { id: "addNext", label: "furnitureActions.addNext", Icon: PlusSquareIcon, Panel: AddNextToAction },
];

// Compact for a mouse; at least 44 × 44 px on touch screens (coarse pointer), where the row may wrap.
const toolButton =
  "inline-flex size-8 shrink-0 items-center justify-center rounded-md transition-colors pointer-coarse:size-11 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-stone-800";

/**
 * The contextual action toolbar of the selected furniture card: one icon per supported action; an icon
 * opens its module inline below the toolbar (one at a time; clicking it again closes it). Remounted per
 * furniture instance (keyed by its id), so selecting another piece starts with every module closed.
 */
export function FurnitureActionBar({
  module,
  initialAction = null,
  onHandOff,
  addNextChoice,
  onAddNextChoice,
}: {
  module: ModuleInstance;
  initialAction?: FurnitureActionId | null;
  /** The product chosen in "Dodaj obok", kept by the list so it outlives the module and the card. */
  addNextChoice?: string;
  onAddNextChoice?: (value: string) => void;
  /**
   * Called when an action selected a new furniture piece (Duplicate / Add next to): the open module moves
   * with the selection to the new card, so the action can be repeated.
   */
  onHandOff?: (moduleId: string, action: FurnitureActionId) => void;
}) {
  const t = useT();
  const panelId = useId();
  const arrangement = useArrangementStore((s) => s.arrangement);
  const store = useArrangementStore.getState;
  const actions = ACTIONS.filter((a) => a.supports?.(module) ?? true);
  const [activeId, setActiveId] = useState<FurnitureActionId | null>(initialAction);
  const active = actions.find((a) => a.id === activeId) ?? null;
  // The result of the last action, valid only for the arrangement it was computed on: once anything
  // moves or changes (drag, docking, another edit), an old "no space" notice no longer describes the scene.
  const [result, setResult] = useState<{ issues: readonly Issue[]; for: Arrangement | null }>({ issues: [], for: null });
  const issues = result.for === arrangement ? result.issues : [];
  const onResult = (r: ActionResult) => {
    setResult({ issues: issuesOf(r), for: store().arrangement });
    const selected = store().selectedModuleId;
    if (r.ok && active && selected && selected !== module.id) onHandOff?.(selected, active.id);
  };

  return (
    // Clicks inside the toolbar and its modules never reach the card's selection toggle.
    <div className="space-y-2 px-2 pb-2" data-furniture-actions={module.id} onClick={(e) => e.stopPropagation()}>
      <div role="toolbar" aria-label={t("furnitureActions.toolbar")} className="flex flex-wrap items-center gap-0.5 border-t border-blue-200 pt-2 pointer-coarse:gap-1">
        {actions.map(({ id, label, Icon }) => {
          const pressed = id === active?.id;
          return (
            <button
              key={id}
              type="button"
              aria-label={t(label)}
              title={t(label)}
              aria-expanded={pressed}
              aria-controls={pressed ? panelId : undefined}
              data-action={id}
              onClick={() => setActiveId(pressed ? null : id)}
              className={`${toolButton} ${pressed ? "bg-blue-600 text-white shadow-sm hover:bg-blue-700" : "text-stone-700 hover:bg-white hover:text-stone-900"}`}
            >
              <Icon />
            </button>
          );
        })}
        {/* Konfiguruj / Usuń stay together at the end of the row, also when it wraps. */}
        <div className="ml-auto flex items-center gap-0.5 pointer-coarse:gap-1">
          <span className="mx-1 h-5 w-px bg-blue-200" aria-hidden="true" />
          <button
            type="button"
            aria-label={t("arrangement.configure")}
            title={t("arrangement.configure")}
            data-action="configure"
            onClick={() => store().setActiveMenu("module")}
            className={`${toolButton} text-stone-700 hover:bg-white hover:text-stone-900`}
          >
            <SlidersIcon />
          </button>
          <button
            type="button"
            aria-label={t("arrangement.remove")}
            title={t("arrangement.remove")}
            data-action="remove"
            onClick={() => onResult(store().removeModule(module.id))}
            className={`${toolButton} text-red-700 hover:bg-red-50`}
          >
            <TrashIcon />
          </button>
        </div>
      </div>

      {active && (
        <section id={panelId} aria-label={t(active.label)} data-action-panel={active.id} className="space-y-3 rounded-lg border border-stone-200 bg-white p-3">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-stone-900">{t(active.label)}</h3>
            <button
              type="button"
              aria-label={t("furnitureActions.close", { action: t(active.label) })}
              title={t("furnitureActions.close", { action: t(active.label) })}
              onClick={() => setActiveId(null)}
              className="-m-1 inline-flex size-7 shrink-0 items-center justify-center rounded-md pointer-coarse:-m-2 pointer-coarse:size-11 text-stone-500 transition-colors hover:bg-stone-100 hover:text-stone-900 focus-visible:outline-2 focus-visible:outline-stone-800"
            >
              <CloseIcon className="size-4" />
            </button>
          </div>
          {active.id === "addNext" ? (
            <AddNextToAction module={module} onResult={onResult} choice={addNextChoice} onChoose={onAddNextChoice} />
          ) : (
            <active.Panel module={module} onResult={onResult} />
          )}
        </section>
      )}
      <IssueList issues={issues} />
    </div>
  );
}

