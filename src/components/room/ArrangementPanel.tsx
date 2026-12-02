"use client";

import { useMemo, useRef, useState } from "react";
import { SectionHeading } from "@/components/configurator/SectionHeading";
import { detectCollisions, issuesForModule, type CollisionIssue } from "@/domain/arrangement/collisions";
import { DOCKING_GAP_MM } from "@/domain/arrangement/docking";
import { moduleFootprint } from "@/domain/arrangement/spatial";
import { getFurnitureType, listFurnitureTypes } from "@/domain/modules/registry";
import type { Arrangement } from "@/domain/arrangement/types";
import type { ModuleInstance } from "@/domain/modules/types";
import { WALL_IDS, WALL_LETTERS } from "@/domain/room/types";
import {
  backWallContact,
  moduleWallRelations,
  reportedWallRelations,
  wallContactDisplay,
  type WallRelation,
} from "@/domain/arrangement/wallContact";
import type { Issue } from "@/domain/shared/issues";
import { isMessageKey, useT, type Translate } from "@/i18n";
import { downloadBlob } from "@/services/download";
import { productConfiguration, useShopCatalogStore } from "@/store/useShopCatalogStore";
import { ProductCatalog } from "./ProductCatalog";
import { typeName, useModuleName } from "./moduleName";
import { useArrangementStore, type ActionResult } from "@/store/useArrangementStore";
import { buttonClass, Card, dangerButtonClass, IssueList, MmField, Segmented, SelectField } from "@/components/ui/fields";

const issuesOf = (r: ActionResult): readonly Issue[] => (r.ok ? [] : r.issues);

export { typeName } from "./moduleName";

export function stateName(t: Translate, state: string): string {
  const key = `state.${state}`;
  return isMessageKey(key) ? t(key) : state;
}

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

/** Localized line for a wall relation, from the shared display rules (src/domain/arrangement/wallContact.ts). */
export function wallRelationText(t: Translate, relation: WallRelation): string {
  const display = wallContactDisplay(relation);
  const params = { wall: display.wallLetter, distance: display.distanceText };
  return display.kind === "collision"
    ? t("wallContact.collision", params)
    : display.kind === "contact"
      ? t("wallContact.contact", params)
      : t("wallContact.distance", params);
}

/** Measured clearance to the walls and, for products that must be wall-mounted, the requirement status. */
function WallContactInfo({ module }: { module: ModuleInstance }) {
  const t = useT();
  const room = useArrangementStore((s) => s.arrangement.room);
  const relations = reportedWallRelations(moduleWallRelations(room, module));
  const mounting = getFurnitureType(module.typeId).wallMounting;
  const back = mounting ? backWallContact(room, module) : null;
  const tone = (r: WallRelation) =>
    r.status === "collision" ? "text-red-700" : r.status === "contact" ? "text-emerald-700" : "text-stone-700";
  return (
    <div className="space-y-1.5" aria-live="polite">
      <p className="text-sm font-medium text-stone-800">{t("wallContact.title")}</p>
      {relations.length === 0 ? (
        <p className="text-xs text-stone-500">{t("wallContact.none")}</p>
      ) : (
        <ul className="space-y-0.5 text-sm tabular-nums">
          {relations.map((r) => (
            <li key={r.wall} className={`font-medium ${tone(r)}`} data-wall={r.wall} data-status={r.status}>
              {wallRelationText(t, r)}
            </li>
          ))}
        </ul>
      )}
      <p className="text-xs text-stone-500">{t("wallContact.hint")}</p>
      {mounting && (
        <p className={`rounded-md px-2 py-1.5 text-xs ${back ? "bg-emerald-50 text-emerald-800" : "bg-amber-50 text-amber-900"}`}>
          {t("wallContact.mountingRequired")} {back ? t("wallContact.mountingMet", { wall: WALL_LETTERS[back.wall] }) : t("wallContact.mountingMissing")}
        </p>
      )}
    </div>
  );
}

function ModuleList({ collisions }: { collisions: readonly CollisionIssue[] }) {
  const t = useT();
  const nameOf = useModuleName();
  const modules = useArrangementStore((s) => s.arrangement.modules);
  const selectedId = useArrangementStore((s) => s.selectedModuleId);
  const select = useArrangementStore((s) => s.selectModule);
  return (
    <section aria-labelledby="module-list" className="space-y-3">
      <SectionHeading id="module-list">{t("arrangement.placed", { count: modules.length })}</SectionHeading>
      {modules.length === 0 ? (
        <p className="rounded-lg border border-dashed border-stone-300 px-3 py-4 text-center text-xs text-stone-500">{t("arrangement.empty")}</p>
      ) : (
        <ul className="space-y-1.5">
          {modules.map((m) => {
            const fp = moduleFootprint(m);
            const conflicts = issuesForModule(collisions, m.id).length;
            return (
              <li key={m.id}>
                <button
                  type="button"
                  aria-pressed={m.id === selectedId}
                  onClick={() => select(m.id === selectedId ? null : m.id)}
                  className={`flex w-full items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left transition-colors ${
                    m.id === selectedId ? "border-blue-500 bg-blue-50" : "border-stone-200 hover:bg-stone-50"
                  }`}
                >
                  <span>
                    <span className="block text-sm font-medium text-stone-900">{nameOf(m)}</span>
                    <span className="block text-xs tabular-nums text-stone-500">
                      {m.id} · {Math.round(fp.width)} × {Math.round(fp.height)} × {Math.round(fp.depth)} mm
                    </span>
                  </span>
                  {conflicts > 0 && (
                    <span className="rounded-full bg-red-100 px-2 py-0.5 text-xs font-medium text-red-700">{t("arrangement.conflicts", { count: conflicts })}</span>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function SelectedModuleControls({ module, collisions }: { module: ModuleInstance; collisions: readonly CollisionIssue[] }) {
  const t = useT();
  const nameOf = useModuleName();
  const modules = useArrangementStore((s) => s.arrangement.modules);
  const room = useArrangementStore((s) => s.arrangement.room);
  const arrangement = useArrangementStore((s) => s.arrangement);
  const store = useArrangementStore.getState;
  // The result of the last action, valid only for the arrangement it was computed on: once anything
  // moves or changes (drag, docking, another edit), an old "no space" notice no longer describes the scene.
  const [result, setResult] = useState<{ issues: readonly Issue[]; for: Arrangement | null }>({ issues: [], for: null });
  const issues = result.for === arrangement ? result.issues : [];
  const catalog = useShopCatalogStore((s) => s.bySku);
  // "Add next to": the shop's configurable products seen in the picker; templates only without a shop.
  const nextOptions = useMemo(
    () =>
      catalog.size > 0
        ? [...catalog.values()].map((p) => ({ value: `sku:${p.sku}`, label: p.name }))
        : listFurnitureTypes().map((ty) => ({ value: `type:${ty.id}`, label: typeName(t, ty.id) })),
    [catalog, t],
  );
  const [nextChoice, setNextChoice] = useState("");
  const nextValue = nextOptions.some((o) => o.value === nextChoice) ? nextChoice : (nextOptions[0]?.value ?? "");
  const addNext = (side: "left" | "right") => {
    if (nextValue.startsWith("sku:")) {
      const product = catalog.get(nextValue.slice(4));
      if (product) return run(store().addModuleNextTo(product.templateId, side, { productSku: product.sku, configuration: productConfiguration(product) }));
    }
    run(store().addModuleNextTo(nextValue.slice(5), side));
  };
  const type = getFurnitureType(module.typeId);
  const footprint = type.footprint(module.configuration);
  const states = type.states(module.configuration);
  const run = (r: ActionResult) => setResult({ issues: issuesOf(r), for: store().arrangement });
  const own = issuesForModule(collisions, module.id);
  const place = (key: "x" | "y" | "z" | "rotationDeg") => (v: number) => {
    const result = store().setPlacement(module.id, { [key]: v });
    // A typed position near another cabinet gets the same docking offer as a drag.
    if (result.ok && key !== "y") store().proposeDockingFor(module.id);
    return issuesOf(result);
  };

  return (
    <section aria-labelledby="selected-module" className="space-y-4">
      <SectionHeading id="selected-module">
        {t("arrangement.selected")}: {nameOf(module)} · {module.id}
      </SectionHeading>
      <Card selected>
        <p className="text-xs text-stone-500">{t("arrangement.positionHint")}</p>
        <div className="grid grid-cols-2 gap-2">
          <MmField label={t("arrangement.x")} value={module.placement.x} min={0} max={room.width} onCommit={place("x")} />
          <MmField label={t("arrangement.z")} value={module.placement.z} min={0} max={room.depth} onCommit={place("z")} />
          <MmField label={t("arrangement.y")} value={module.placement.y} min={0} max={Math.max(0, room.height - footprint.height)} onCommit={place("y")} />
          <MmField label={t("arrangement.rotation")} unit="°" step={0.1} value={module.placement.rotationDeg} onCommit={place("rotationDeg")} />
        </div>
        <div className="grid grid-cols-2 gap-2">
          <button type="button" className={buttonClass} onClick={() => run(store().rotateModule(module.id, 90))}>
            ⟲ {t("arrangement.rotateLeft")}
          </button>
          <button type="button" className={buttonClass} onClick={() => run(store().rotateModule(module.id, -90))}>
            ⟳ {t("arrangement.rotateRight")}
          </button>
        </div>
        <div className="space-y-1.5">
          <p className="text-sm font-medium text-stone-800">{t("arrangement.snapToWall")}</p>
          <div className="grid grid-cols-4 gap-1.5">
            {WALL_IDS.map((wall) => (
              <button key={wall} type="button" className={`${buttonClass} px-2 text-xs`} onClick={() => run(store().snapToWall(module.id, wall))}>
                {t(`wall.${wall}`)}
              </button>
            ))}
          </div>
          <div className="space-y-1 pt-1">
            <button
              type="button"
              className={`${buttonClass} w-full`}
              onClick={() => {
                store().requestWallDocking(module.id);
                // Already against a wall: nothing to do; otherwise say if no wall can take it.
                if (!store().dockingProposal && !backWallContact(room, module)) run({ ok: false, issues: [{ code: "wall_docking_none" }] });
              }}
            >
              {t("wallDocking.request")}
            </button>
            <p className="text-xs text-stone-500">{t("wallDocking.requestHint")}</p>
          </div>
        </div>
        <WallContactInfo module={module} />
        {states.length > 1 && (
          <Segmented
            label={t("arrangement.state")}
            value={module.state}
            options={states.map((s) => ({ value: s, label: stateName(t, s) }))}
            onChange={(s) => run(store().setModuleState(module.id, s))}
          />
        )}
      </Card>

      <Card>
        <p className="text-sm font-medium text-stone-800">{t("arrangement.duplicate")}</p>
        <p className="text-xs text-stone-500">{t("arrangement.duplicateHint")}</p>
        <div className="grid grid-cols-2 gap-2">
          <button type="button" className={buttonClass} onClick={() => run(store().duplicateSelected("left"))}>
            ← {t("arrangement.toLeft")}
          </button>
          <button type="button" className={buttonClass} onClick={() => run(store().duplicateSelected("right"))}>
            {t("arrangement.toRight")} →
          </button>
        </div>
        <SelectField
          label={t("arrangement.addNextTo")}
          value={nextValue}
          options={nextOptions}
          onChange={setNextChoice}
        />
        <div className="grid grid-cols-2 gap-2">
          <button type="button" className={buttonClass} onClick={() => addNext("left")}>
            ← {t("arrangement.toLeft")}
          </button>
          <button type="button" className={buttonClass} onClick={() => addNext("right")}>
            {t("arrangement.toRight")} →
          </button>
        </div>
      </Card>
      <IssueList issues={issues} />

      {own.length > 0 && (
        <ul role="status" className="space-y-1 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          {own.map((issue, i) => (
            <li key={i}>⚠ {describeCollision(t, issue, modules, module.id, undefined, nameOf)}</li>
          ))}
        </ul>
      )}

      <div className="grid grid-cols-2 gap-2">
        <button type="button" className={buttonClass} onClick={() => store().setActiveMenu("module")}>
          {t("arrangement.configure")}
        </button>
        <button type="button" className={dangerButtonClass} onClick={() => run(store().removeModule(module.id))}>
          {t("arrangement.remove")}
        </button>
      </div>
    </section>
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
  const selectedId = useArrangementStore((s) => s.selectedModuleId);
  const collisions = useMemo(() => detectCollisions(arrangement), [arrangement]);
  const selected = arrangement.modules.find((m) => m.id === selectedId);
  return (
    <div className="space-y-8">
      {selected && <SelectedModuleControls key={selected.id} module={selected} collisions={collisions} />}
      <ModuleList collisions={collisions} />
      <DockingSetting />
      <ProductCatalog />
      <ArrangementFile />
    </div>
  );
}
