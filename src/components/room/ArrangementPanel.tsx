"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { SectionHeading } from "@/components/configurator/SectionHeading";
import { detectCollisions, issuesForModule, type CollisionIssue } from "@/domain/arrangement/collisions";
import { DOCKING_GAP_MM } from "@/domain/arrangement/docking";
import { moduleFootprint } from "@/domain/arrangement/spatial";
import type { ModuleInstance } from "@/domain/modules/types";
import type { Issue } from "@/domain/shared/issues";
import { useT, type Translate } from "@/i18n";
import { downloadBlob } from "@/services/download";
import { ProductCatalog } from "./ProductCatalog";
import { FurnitureActionBar, type FurnitureActionId } from "./actions/FurnitureActionBar";
import { typeName, useModuleName } from "./moduleName";
import { useArrangementStore, type ActionResult } from "@/store/useArrangementStore";
import { buttonClass, dangerButtonClass, IssueList } from "@/components/ui/fields";

const issuesOf = (r: ActionResult): readonly Issue[] => (r.ok ? [] : r.issues);

export { stateName, typeName } from "./moduleName";
export { wallRelationText } from "./actions/WallDistancesAction";

/**
 * Human-readable collision line for a module. `selfId`: the module the line is about (a module–module
 * conflict then names the other one); `label`: how the module itself (and a window/door) is named (default: its id).
 */
export function describeCollision(
  t: Translate,
  issue: CollisionIssue,
  modules: readonly ModuleInstance[],
  selfId?: string,
  label: (id: string) => string = (id) => id,
  nameOf: (module: ModuleInstance) => string = (module) => typeName(t, module.typeId),
): string {
  const phase = issue.phase === "operation" ? ` ${t("collision.duringOperation")}` : "";
  switch (issue.kind) {
    case "outside-room":
      return t("collision.outsideRoom", { module: label(issue.moduleId) }) + phase;
    case "opening":
      return t("collision.opening", { module: label(issue.moduleId), opening: label(issue.openingId) }) + phase;
    case "module": {
      const self = selfId ?? issue.moduleId;
      const other = issue.moduleId === self ? issue.otherId : issue.moduleId;
      const otherModule = modules.find((m) => m.id === other);
      return t("collision.module", { module: label(self), other: otherModule ? `${nameOf(otherModule)} (${other})` : other }) + phase;
    }
    case "wall-mounting":
      return t("collision.wallMounting", { module: label(issue.moduleId) });
  }
}

/**
 * Brings the selected card (with its toolbar) into view when the menu scrolls on its own (the desktop
 * sidebar). Where the whole page scrolls (phones, tablets) nothing moves: the 3D view stays where it was.
 */
function revealInMenu(card: HTMLElement) {
  for (let el = card.parentElement; el; el = el.parentElement) {
    const overflow = getComputedStyle(el).overflowY;
    if (overflow !== "auto" && overflow !== "scroll") continue;
    if (el.scrollHeight <= el.clientHeight) return;
    const box = el.getBoundingClientRect();
    const rect = card.getBoundingClientRect();
    const margin = 8;
    if (rect.top < box.top + margin) el.scrollTop -= box.top + margin - rect.top;
    else if (rect.bottom > box.bottom - margin) el.scrollTop += Math.min(rect.bottom - box.bottom + margin, rect.top - box.top - margin);
    return;
  }
}

/**
 * "Meble w pomieszczeniu": one card per piece of furniture (name, module id, dimensions, selection). The
 * selected card — selected here or in the 3D view, one shared selection — carries the action toolbar.
 */
function ModuleList({ collisions }: { collisions: readonly CollisionIssue[] }) {
  const t = useT();
  const nameOf = useModuleName();
  const modules = useArrangementStore((s) => s.arrangement.modules);
  const selectedId = useArrangementStore((s) => s.selectedModuleId);
  const select = useArrangementStore((s) => s.selectModule);
  // An action that selected a new piece (Duplicate / Add next to) keeps its module open on the new card.
  const [handOff, setHandOff] = useState<{ moduleId: string; action: FurnitureActionId } | null>(null);
  // Only for the selection that action made: selecting any other piece afterwards starts closed.
  if (handOff && handOff.moduleId !== selectedId) setHandOff(null);
  // The product chosen in "Dodaj obok", for every card: closing the module or moving to the added piece keeps it.
  const [addNextChoice, setAddNextChoice] = useState("");
  const list = useRef<HTMLUListElement>(null);
  useEffect(() => {
    const card = selectedId ? list.current?.querySelector<HTMLElement>(`[data-module-card="${selectedId}"]`) : null;
    if (card) revealInMenu(card);
  }, [selectedId]);
  return (
    <section aria-labelledby="module-list" className="space-y-3">
      <SectionHeading id="module-list">{t("arrangement.placed", { count: modules.length })}</SectionHeading>
      {modules.length === 0 ? (
        <p className="rounded-lg border border-dashed border-stone-300 px-3 py-4 text-center text-xs text-stone-500">{t("arrangement.empty")}</p>
      ) : (
        <ul ref={list} className="space-y-1.5">
          {modules.map((m) => {
            const fp = moduleFootprint(m);
            const conflicts = issuesForModule(collisions, m.id).length;
            const selected = m.id === selectedId;
            return (
              <li
                key={m.id}
                data-module-card={m.id}
                className={`rounded-lg border transition-colors ${selected ? "border-blue-500 bg-blue-50" : "border-stone-200 hover:bg-stone-50"}`}
              >
                <button
                  type="button"
                  aria-pressed={selected}
                  onClick={() => select(selected ? null : m.id)}
                  className="flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-stone-800"
                >
                  <span className="min-w-0">
                    <span className="block text-sm font-medium text-stone-900">{nameOf(m)}</span>
                    <span className="block text-xs tabular-nums text-stone-500">
                      {m.id} · {Math.round(fp.width)} × {Math.round(fp.height)} × {Math.round(fp.depth)} mm
                    </span>
                  </span>
                  {conflicts > 0 && (
                    <span className="shrink-0 rounded-full bg-red-100 px-2 py-0.5 text-xs font-medium text-red-700">{t("arrangement.conflicts", { count: conflicts })}</span>
                  )}
                </button>
                {selected && (
                  <>
                    <CollisionWarnings module={m} collisions={collisions} />
                    <FurnitureActionBar
                      key={m.id}
                      module={m}
                      initialAction={handOff?.moduleId === m.id ? handOff.action : null}
                      onHandOff={(moduleId, action) => setHandOff({ moduleId, action })}
                      addNextChoice={addNextChoice}
                      onAddNextChoice={setAddNextChoice}
                    />
                  </>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/** The selected furniture's own conflicts, named. */
function CollisionWarnings({ module, collisions }: { module: ModuleInstance; collisions: readonly CollisionIssue[] }) {
  const t = useT();
  const nameOf = useModuleName();
  const modules = useArrangementStore((s) => s.arrangement.modules);
  const [recoveryIssues, setRecoveryIssues] = useState<readonly Issue[]>([]);
  const own = issuesForModule(collisions, module.id);
  if (own.length === 0) return null;
  // Furniture outside the room (only possible in a loaded design) can be moved straight back in.
  const outside = own.some((i) => i.kind === "outside-room" && i.phase === "static" && i.moduleId === module.id);
  return (
    <div className="mx-2 mb-2 space-y-2">
      <ul role="status" className="space-y-1 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
        {own.map((issue, i) => (
          <li key={i}>⚠ {describeCollision(t, issue, modules, module.id, undefined, nameOf)}</li>
        ))}
      </ul>
      {outside && (
        <button
          type="button"
          data-bring-into-room
          className={`${buttonClass} w-full`}
          onClick={() => setRecoveryIssues(issuesOf(useArrangementStore.getState().bringIntoRoom(module.id)))}
        >
          {t("arrangement.bringIntoRoom")}
        </button>
      )}
      <IssueList issues={recoveryIssues} />
    </div>
  );
}

function DockingSetting() {
  const t = useT();
  const enabled = useArrangementStore((s) => s.dockingEnabled);
  const setEnabled = useArrangementStore((s) => s.setDockingEnabled);
  return (
    <div className="space-y-1">
      <label className="flex cursor-pointer items-center gap-2 text-sm text-stone-700">
        <input type="checkbox" className="size-4 accent-stone-900" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
        {t("docking.enabled")}
      </label>
      <p className="text-xs text-stone-500">{t("docking.hint", { distance: DOCKING_GAP_MM })}</p>
    </div>
  );
}

function ArrangementFile() {
  const t = useT();
  const input = useRef<HTMLInputElement>(null);
  const [issues, setIssues] = useState<readonly Issue[]>([]);
  const [message, setMessage] = useState<string | null>(null);
  return (
    <section aria-labelledby="arrangement-file" className="space-y-3">
      <SectionHeading id="arrangement-file">{t("arrangement.file")}</SectionHeading>
      <div className="grid grid-cols-2 gap-2">
        <button type="button" className={buttonClass} onClick={() => downloadBlob(new Blob([useArrangementStore.getState().exportJson()], { type: "application/json" }), "uklad-mebli.json")}>
          {t("arrangement.export")}
        </button>
        <button type="button" className={buttonClass} onClick={() => input.current?.click()}>
          {t("arrangement.import")}
        </button>
      </div>
      <input
        ref={input}
        type="file"
        accept="application/json,.json"
        className="hidden"
        aria-label={t("arrangement.import")}
        onChange={async (e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (!file) return;
          const result = useArrangementStore.getState().importJson(await file.text());
          setIssues(issuesOf(result));
          setMessage(result.ok ? t("arrangement.imported", { file: file.name }) : null);
        }}
      />
      {message && <p className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800">{message}</p>}
      <IssueList issues={issues} />
      <button
        type="button"
        className={`${dangerButtonClass} w-full`}
        onClick={() => {
          if (window.confirm(t("arrangement.resetConfirm"))) useArrangementStore.getState().reset();
        }}
      >
        {t("arrangement.reset")}
      </button>
    </section>
  );
}

/** Menu B — the complete furniture arrangement. */
export function ArrangementPanel() {
  const arrangement = useArrangementStore((s) => s.arrangement);
  const collisions = useMemo(() => detectCollisions(arrangement), [arrangement]);
  return (
    <div className="space-y-8">
      <ModuleList collisions={collisions} />
      <DockingSetting />
      <ProductCatalog />
      <ArrangementFile />
    </div>
  );
}
