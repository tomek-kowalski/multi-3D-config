// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sceneOpenings, wallHighlights } from "@/components/three/room/roomScene";
import { WallLabelOverlay } from "@/components/three/room/WallLabels";
import { addModule, setPlacement } from "@/domain/arrangement/operations";
import type { Arrangement } from "@/domain/arrangement/types";
import { DEFAULT_ROOM } from "@/domain/room/defaults";
import { addOpening } from "@/domain/room/operations";
import type { RoomConfiguration } from "@/domain/room/types";
import { useLocaleStore } from "@/i18n";
import { useArrangementStore } from "@/store/useArrangementStore";
import { SpacePanel } from "./SpacePanel";
import { MainMenu } from "./RoomConfigurator";
import { CollisionNotes, DockingPrompt, ViewOverlay } from "./ViewOverlay";

function unwrap<T>(r: { ok: true; value: T } | { ok: false; issues: readonly unknown[] }): T {
  if (!r.ok) throw new Error(JSON.stringify(r.issues));
  return r.value;
}

afterEach(cleanup);
beforeEach(() => {
  useLocaleStore.setState({ locale: "pl" });
  useArrangementStore.getState().reset();
  useArrangementStore.setState({ showWallLabels: true, dockingEnabled: true, roomPanelOpen: false, activeMenu: "arrangement" });
});

const store = () => useArrangementStore.getState();
const button = (name: string | RegExp) => screen.getByRole("button", { name });

/** Two windows on the back wall (A), one door on the left wall (D), nothing on B and C. */
function roomWithOpenings(): RoomConfiguration {
  let room: RoomConfiguration = DEFAULT_ROOM;
  room = unwrap(addOpening(room, "window", "back")).room;
  room = unwrap(addOpening(room, "window", "back")).room;
  room = unwrap(addOpening(room, "door", "left")).room;
  return room;
}

describe("adding windows and doors in the menu", () => {
  it("places new openings automatically and explains when the wall is full", () => {
    render(<SpacePanel />);
    for (let i = 0; i < 3; i++) fireEvent.click(button("+ Okno"));
    expect(store().arrangement.room.openings.map((o) => o.offset)).toEqual([0, 1200, 2400]);
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(button("+ Okno"));
    expect(screen.getByRole("alert").textContent).toContain("Brak miejsca na ścianie A");
    expect(store().arrangement.room.openings).toHaveLength(3);
  });
});

describe("opening settings follow the selected wall", () => {
  beforeEach(() => store().replaceArrangement({ room: roomWithOpenings(), modules: [] }));
  const cardTitles = () => screen.queryAllByRole("button", { name: /^(Okno|Drzwi) · / }).map((b) => b.textContent);

  it("lists only the openings of the selected wall", () => {
    render(<SpacePanel />);
    expect(screen.getByRole("heading", { name: "Ściana A (tylna)" })).toBeTruthy();
    expect(cardTitles()).toEqual(["Okno · window-1", "Okno · window-2"]);
    fireEvent.click(document.querySelector('[data-wall-card="left"]')!);
    expect(screen.getByRole("heading", { name: "Ściana D (lewa)" })).toBeTruthy();
    expect(cardTitles()).toEqual(["Drzwi · door-1"]);
    // Every field of the opening is there.
    const card = within(document.querySelector("[data-openings-for='left']") as HTMLElement);
    for (const label of ["Od lewego końca ściany", "Od podłogi", "Szerokość", "Wysokość", "Strefa wolna przed otworem"]) {
      expect(card.getByLabelText(label)).toBeTruthy();
    }
    expect(card.getByRole("button", { name: "Usuń" })).toBeTruthy();
  });

  it("shows only the wall and the add buttons for a wall without openings", () => {
    render(<SpacePanel />);
    fireEvent.click(document.querySelector('[data-wall-card="right"]')!);
    expect(screen.getByRole("heading", { name: "Ściana B (prawa)" })).toBeTruthy();
    expect(button("+ Okno")).toBeTruthy();
    expect(button("+ Drzwi")).toBeTruthy();
    expect(cardTitles()).toEqual([]);
    expect(document.querySelector("[data-openings-for]")).toBeNull();
  });

  it("does not change any opening when switching walls, and the 3D scene keeps all of them", () => {
    const before = structuredClone(store().arrangement.room.openings);
    render(<SpacePanel />);
    for (const wall of ["left", "right", "front", "back", "left"]) fireEvent.click(document.querySelector(`[data-wall-card="${wall}"]`)!);
    expect(store().arrangement.room.openings).toEqual(before);
    expect(sceneOpenings(store().arrangement.room).map((o) => o.id)).toEqual(["window-1", "window-2", "door-1"]);
  });
});

describe("wall labels", () => {
  const labels = () => [...document.querySelectorAll("[data-wall-labels] button")].map((b) => b.textContent);

  it("can be shown and hidden with the checkbox, without touching the wall selection", () => {
    render(
      <>
        <SpacePanel />
        <WallLabelOverlay />
      </>,
    );
    expect(labels()).toEqual(["Ściana A (tylna)", "Ściana B (prawa)", "Ściana C (przednia)", "Ściana D (lewa)"]);
    const checkbox = screen.getByRole("checkbox", { name: "Pokaż oznaczenia ścian" }) as HTMLInputElement;
    expect(checkbox.checked).toBe(true);
    fireEvent.click(checkbox);
    expect(document.querySelector("[data-wall-labels]")).toBeNull();
    expect(store().activeWall).toBe("back");
    fireEvent.click(checkbox);
    expect(labels()).toHaveLength(4);
  });

  it("selects the clicked wall, moves the highlight and opens its settings", () => {
    render(
      <>
        <SpacePanel />
        <WallLabelOverlay />
      </>,
    );
    // Labels stay visibility:hidden until the in-canvas projector positions them (no WebGL in jsdom).
    // Hidden elements get no computed accessible name, so the label is found by its wall instead.
    const label = () => document.querySelector('[data-wall-label="front"]') as HTMLButtonElement;
    expect(label().getAttribute("aria-label")).toBe("Zaznacz: Ściana C (przednia)");
    fireEvent.click(label());
    expect(store().activeWall).toBe("front");
    expect(store().roomPanelOpen).toBe(true); // the wall's settings live in the room panel
    expect(wallHighlights(store().activeWall)).toEqual({ back: false, right: false, front: true, left: false });
    // The menu and the labels agree on the active wall.
    expect(document.querySelector('[data-wall-card="front"]')!.hasAttribute("data-active")).toBe(true);
    expect(document.querySelectorAll("[data-wall-card][data-active]")).toHaveLength(1);
    expect(label().getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("heading", { name: "Ściana C (przednia)" })).toBeTruthy();
  });
});

describe("main menu", () => {
  it("starts with A Układ mebli and B Moduł (no space menu)", () => {
    render(<MainMenu />);
    const tabs = within(screen.getByRole("navigation")).getAllByRole("button").map((b) => b.textContent);
    expect(tabs).toEqual(["AUkład mebli", "BModuł"]);
  });

  it("is translated to English", () => {
    useLocaleStore.setState({ locale: "en" });
    render(<MainMenu />);
    expect(within(screen.getByRole("navigation")).getAllByRole("button").map((b) => b.textContent)).toEqual(["AArrangement", "BModule"]);
  });
});

describe("room panel (Wymiary pomieszczenia)", () => {
  it("is opened from a button beneath the two view buttons", () => {
    render(<ViewOverlay />);
    const controls = document.querySelector("[data-view-controls]")!;
    const names = [...controls.querySelectorAll("button")].map((b) => b.textContent);
    expect(names).toEqual(["Całe pomieszczenie", "Wybrany moduł", "Wymiary pomieszczenia"]);
    expect(controls.firstElementChild!.querySelectorAll("button")).toHaveLength(2);
    expect(controls.children[1].textContent).toBe("Wymiary pomieszczenia");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("contains every former space control and scrolls when needed", () => {
    store().replaceArrangement({ room: roomWithOpenings(), modules: [] });
    render(<ViewOverlay />);
    fireEvent.click(button("Wymiary pomieszczenia"));
    const panel = within(screen.getByRole("dialog", { name: "Wymiary pomieszczenia" }));
    for (const label of ["Szerokość", "Głębokość", "Wysokość"]) expect(panel.getAllByLabelText(label).length).toBeGreaterThan(0);
    expect(panel.getByRole("checkbox", { name: "Pokaż oznaczenia ścian" })).toBeTruthy();
    for (const wall of ["back", "right", "front", "left"]) expect(document.querySelector(`[data-wall-card="${wall}"]`)).toBeTruthy();
    expect(panel.getByRole("button", { name: "+ Okno" })).toBeTruthy();
    expect(panel.getByRole("button", { name: "+ Drzwi" })).toBeTruthy();
    expect(panel.getByText("Kolor ściany")).toBeTruthy();
    expect(panel.getAllByLabelText("Strefa wolna przed otworem")).toHaveLength(2); // the two windows of wall A
    fireEvent.click(document.querySelector('[data-wall-card="left"]')!);
    expect(panel.getByText("Kolor drzwi")).toBeTruthy(); // door colour on wall D
    expect(panel.getByText("Podłoga", { selector: "legend span" })).toBeTruthy();
    expect(document.querySelector("[data-room-panel-body]")!.className).toContain("overflow-y-auto");
  });

  it("shows room dimensions in centimetres converted from the stored millimetres", () => {
    store().replaceArrangement({ room: { ...DEFAULT_ROOM, width: 4009, depth: 3500, height: 2600 }, modules: [] });
    render(<ViewOverlay />);
    fireEvent.click(button("Wymiary pomieszczenia"));
    const panel = within(screen.getByRole("dialog"));
    const value = (label: string) => (panel.getByLabelText(label) as HTMLInputElement).value;
    expect([value("Szerokość"), value("Głębokość"), value("Wysokość")]).toEqual(["400.9", "350", "260"]);
    expect(panel.getAllByText("cm").length).toBeGreaterThanOrEqual(3);
    expect(panel.getAllByText("100–2000", { exact: false })).toHaveLength(2); // width and depth
    expect(panel.getByText("180–600", { exact: false })).toBeTruthy();
  });

  it("accepts 0.1 cm input and steps by 0.1 cm (1 mm), storing whole millimetres", () => {
    render(<ViewOverlay />);
    fireEvent.click(button("Wymiary pomieszczenia"));
    const panel = within(screen.getByRole("dialog"));
    fireEvent.click(panel.getByRole("button", { name: "Zwiększ: Szerokość" }));
    expect(store().arrangement.room.width).toBe(4001);
    expect((panel.getByLabelText("Szerokość") as HTMLInputElement).value).toBe("400.1");
    const depth = panel.getByLabelText("Głębokość") as HTMLInputElement;
    fireEvent.change(depth, { target: { value: "350.7" } });
    fireEvent.keyDown(depth, { key: "Enter" });
    expect(store().arrangement.room.depth).toBe(3507);
    fireEvent.change(depth, { target: { value: "350.75" } });
    fireEvent.keyDown(depth, { key: "Enter" });
    expect(panel.getByRole("alert").textContent).toContain("0,1 cm");
    expect(store().arrangement.room.depth).toBe(3507);
    fireEvent.change(depth, { target: { value: "50" } });
    fireEvent.keyDown(depth, { key: "Enter" });
    expect(panel.getByRole("alert").textContent).toBe("Najmniejsza wartość to 100 cm.");
    expect(store().arrangement.room.depth).toBe(3507);
  });

  it("opens at the top centre, closes and reopens with the applied values", () => {
    render(<ViewOverlay />);
    fireEvent.click(button("Wymiary pomieszczenia"));
    const panel = screen.getByRole("dialog", { name: "Wymiary pomieszczenia" });
    expect(panel.className).toContain("left-1/2");
    expect(panel.className).toContain("-translate-x-1/2");
    expect(panel.className).toContain("top-24");
    fireEvent.click(within(panel).getByRole("button", { name: "Zwiększ: Szerokość" }));
    fireEvent.click(within(panel).getByRole("button", { name: /Zamknij/ }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(store().arrangement.room.width).toBe(4001);
    fireEvent.click(button("Wymiary pomieszczenia"));
    expect((within(screen.getByRole("dialog")).getByLabelText("Szerokość") as HTMLInputElement).value).toBe("400.1");
  });
});

describe("docking confirmation", () => {
  function proposeNearby() {
    let a: Arrangement = { room: { ...DEFAULT_ROOM, width: 6000 }, modules: [] };
    a = unwrap(addModule(a, "cabinet")).arrangement;
    a = unwrap(setPlacement(a, "module-1", { x: 2000 })).arrangement;
    a = unwrap(addModule(a, "cabinet")).arrangement;
    a = unwrap(setPlacement(a, "module-2", { x: 2860, z: 260 })).arrangement;
    store().replaceArrangement(a);
    store().proposeDockingFor("module-2");
  }
  const position = () => store().arrangement.modules.find((m) => m.id === "module-2")!.placement;

  it("asks before moving and keeps the manual position when rejected", () => {
    proposeNearby();
    render(<DockingPrompt />);
    expect(screen.getByRole("alertdialog").textContent).toContain(
      "Dosunąć Szafka modułowa (module-2) do prawej strony: Szafka modułowa (module-1)?",
    );
    fireEvent.click(button("Zostaw tutaj"));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(position()).toMatchObject({ x: 2860, z: 260 });
  });

  it("applies the docking position on confirmation", () => {
    proposeNearby();
    render(<DockingPrompt />);
    fireEvent.click(button("Dosuń"));
    expect(position()).toMatchObject({ x: 2800, z: 250 });
  });
});

describe("docking prompt", () => {
  const cabinetsNear = (x: number) => {
    store().reset();
    store().setDockingEnabled(true);
    store().addModule("cabinet");
    store().addModule("cabinet");
    store().setPlacement("module-1", { x: 2000 });
    store().setPlacement("module-2", { x, z: 280 });
  };

  it("is not shown while dragging and asks once on drop", () => {
    cabinetsNear(2850);
    render(<DockingPrompt />);
    act(() => {
      store().setDragging("module-2");
      store().proposeDockingFor("module-2");
    });
    expect(screen.queryByRole("alertdialog")).toBeNull(); // previewed in 3D only
    act(() => {
      store().setDragging(null);
      store().proposeDockingFor("module-2");
    });
    const dialogs = screen.getAllByRole("alertdialog");
    expect(dialogs).toHaveLength(1);
    expect(dialogs[0].getAttribute("data-docking-verdict")).toBe("ok");
    expect(within(dialogs[0]).getByRole("button", { name: "Dosuń" })).toBeTruthy();
    fireEvent.click(within(dialogs[0]).getByRole("button", { name: "Zostaw tutaj" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(store().arrangement.modules[1].placement.x).toBe(2850); // declined: the manual position stays
  });

  it("explains why a nearby position cannot be docked, without offering it", () => {
    cabinetsNear(2850);
    act(() => {
      // Push the target against something: a third cabinet where the docked one would go.
      store().addModule("cabinet");
      store().setPlacement("module-3", { x: 2800, z: 1200 });
      store().setPlacement("module-3", { x: 2800, z: 700 });
    });
    act(() => store().proposeDockingFor("module-2"));
    render(<DockingPrompt />);
    const dialog = screen.getByRole("alertdialog");
    expect(dialog.getAttribute("data-docking-verdict")).toBe("invalid");
    expect(dialog.textContent).toMatch(/Nie można dosunąć/);
    expect(dialog.textContent).toMatch(/koliduje z: Szafka modułowa \(module-3\)/);
    expect(within(dialog).queryByRole("button", { name: "Dosuń" })).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Zamknij" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
});

describe("collision note in the 3D view", () => {
  it("names the conflicting module or obstacle while the conflict exists", () => {
    store().reset();
    store().addModule("cabinet");
    store().addModule("clickbed-o");
    act(() => {
      store().setPlacement("module-2", { x: 1200 }); // bed pushed onto the cabinet (still inside the room)
    });
    render(<CollisionNotes />);
    const note = screen.getByRole("status");
    expect(note.textContent).toContain("Szafka modułowa (module-1) koliduje z: ClickBed O (module-2)");
    act(() => {
      store().setPlacement("module-2", { x: 2400 }); // beside the cabinet, inside the room
    });
    expect(document.querySelector("[data-collision-notes]")).toBeNull();
  });
});

describe("wall docking of a wall-mounted bed", () => {
  /** ClickBed O Classico 180 mm in front of the back wall, slightly askew. */
  const bedNearWall = () => {
    store().reset();
    store().setDockingEnabled(true);
    store().addModule("clickbed-o-classico");
    store().setPlacement("module-1", { x: 2000, z: 380, rotationDeg: 2 });
  };

  it("offers to dock the bed to the wall instead of repeating the mounting warning while positioning", () => {
    bedNearWall();
    render(
      <>
        <DockingPrompt />
        <CollisionNotes />
      </>,
    );
    // While dragging: neither the prompt nor the wall-mounting warning.
    act(() => {
      store().setDragging("module-1");
      store().proposeDockingFor("module-1");
    });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(document.querySelector("[data-collision-notes]")).toBeNull();
    // Dropped near the wall: one actionable question.
    act(() => {
      store().setDragging(null);
      store().proposeDockingFor("module-1");
    });
    const dialog = screen.getByRole("alertdialog");
    expect(dialog.getAttribute("data-docking-kind")).toBe("wall");
    expect(dialog.textContent).toContain("Dosunąć ClickBed O Classico (module-1) do ściany A?");
    expect(dialog.textContent).toContain("Mebel zostanie obrócony o 2° i ustawiony tyłem do ściany.");
    expect(within(dialog).getByRole("button", { name: "Anuluj" })).toBeTruthy();
    expect(document.querySelector("[data-collision-notes]")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Dosuń" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    // Back on the wall, square to it; along the wall the mounting face keeps its place (2° turn: 7 mm).
    const docked = store().arrangement.modules[0].placement;
    expect(docked).toMatchObject({ z: 200, rotationDeg: 0 });
    expect(Math.abs(docked.x - 2000)).toBeLessThan(10);
    expect(document.querySelector("[data-collision-notes]")).toBeNull();
  });

  it("keeps reporting the missing mounting after the proposal is cancelled (final validation)", () => {
    bedNearWall();
    act(() => store().proposeDockingFor("module-1"));
    render(
      <>
        <DockingPrompt />
        <CollisionNotes />
      </>,
    );
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Anuluj" }));
    expect(store().arrangement.modules[0].placement).toMatchObject({ x: 2000, z: 380, rotationDeg: 2 });
    expect(screen.getByRole("status").textContent).toMatch(/wymaga montażu do ściany/);
  });
});
