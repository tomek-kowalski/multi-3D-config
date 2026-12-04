// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useLocaleStore } from "@/i18n";
import { useArrangementStore } from "@/store/useArrangementStore";
import { ArrangementPanel } from "./ArrangementPanel";

const store = () => useArrangementStore.getState();
const card = (id: string) => document.querySelector(`[data-module-card="${id}"]`) as HTMLElement;
const toolbar = () => screen.queryByRole("toolbar", { name: "Akcje wybranego mebla" });
const actionIds = () => [...toolbar()!.querySelectorAll("[data-action]")].map((b) => b.getAttribute("data-action"));
const openPanels = () => [...document.querySelectorAll("[data-action-panel]")].map((p) => p.getAttribute("data-action-panel"));

afterEach(cleanup);
beforeEach(() => {
  useLocaleStore.setState({ locale: "pl" });
  store().reset();
  store().replaceArrangement({ ...store().arrangement, modules: [] });
  store().addModule("cabinet"); // module-1
  store().addModule("clickbed-o"); // module-2, selected
  store().setPlacement("module-1", { x: 600 });
  store().setPlacement("module-2", { x: 2600 });
});

describe("furniture card action toolbar", () => {
  it("is shown only inside the selected card; the old panel is gone", () => {
    render(<ArrangementPanel />);
    expect(screen.getAllByRole("toolbar")).toHaveLength(1);
    expect(within(card("module-2")).getByRole("toolbar")).toBeTruthy();
    expect(within(card("module-1")).queryByRole("toolbar")).toBeNull();
    expect(screen.queryByText(/^Wybrany/)).toBeNull();
    // Card keeps name, id and dimensions.
    expect(card("module-1").textContent).toMatch(/module-1 · \d+ × \d+ × \d+ mm/);
  });

  it("shows only the actions the furniture type supports", () => {
    render(<ArrangementPanel />);
    expect(actionIds()).toEqual(["position", "rotation", "docking", "distances", "state", "duplicate", "addNext", "configure", "remove"]);
    act(() => store().selectModule("module-1")); // a cabinet has a single operating state
    expect(actionIds()).toEqual(["position", "rotation", "docking", "distances", "duplicate", "addNext", "configure", "remove"]);
  });

  it("opens one module at a time, toggles, switches and closes", () => {
    render(<ArrangementPanel />);
    const position = screen.getByRole("button", { name: "Położenie" });
    expect(position.getAttribute("title")).toBe("Położenie");
    fireEvent.click(position);
    expect(openPanels()).toEqual(["position"]);
    expect(position.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByLabelText("X — od ściany lewej")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Obrót" }));
    expect(openPanels()).toEqual(["rotation"]);
    expect(position.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "Obrót" }));
    expect(openPanels()).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Odległości" }));
    fireEvent.click(screen.getByRole("button", { name: "Zamknij: Odległości" }));
    expect(openPanels()).toEqual([]);
  });

  it("does not change the selection when an action is used", () => {
    // Away from the back wall: the 2162 mm wide bed turned by 90° must still fit inside the room.
    store().setPlacement("module-2", { z: 1500 });
    render(<ArrangementPanel />);
    fireEvent.click(screen.getByRole("button", { name: "Obrót" }));
    fireEvent.click(screen.getByRole("button", { name: /Obróć w lewo/ }));
    expect(store().selectedModuleId).toBe("module-2");
    expect(store().arrangement.modules[1].placement.rotationDeg).toBe(90);
  });

  it("resets the open module when another piece is selected (list or 3D view)", () => {
    render(<ArrangementPanel />);
    fireEvent.click(screen.getByRole("button", { name: "Położenie" }));
    fireEvent.click(within(card("module-1")).getByRole("button", { pressed: false }));
    expect(store().selectedModuleId).toBe("module-1");
    expect(within(card("module-1")).getByRole("toolbar")).toBeTruthy();
    expect(openPanels()).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Położenie" }));
    act(() => store().selectModule("module-2")); // as a click in the 3D view does
    expect(within(card("module-2")).getByRole("toolbar")).toBeTruthy();
    expect(openPanels()).toEqual([]);
  });

  it("switches the operating state of a bed", () => {
    render(<ArrangementPanel />);
    fireEvent.click(screen.getByRole("button", { name: "Stan pracy" }));
    const panel = screen.getByRole("region", { name: "Stan pracy" });
    fireEvent.click(within(panel).getByRole("button", { name: "Rozłożone" }));
    expect(store().arrangement.modules[1].state).toBe("unfolded");
  });

  it("shows the Stan pracy heading once (the choice keeps it as its accessible name)", () => {
    render(<ArrangementPanel />);
    fireEvent.click(screen.getByRole("button", { name: "Stan pracy" }));
    const panel = screen.getByRole("region", { name: "Stan pracy" });
    expect(within(panel).getAllByText("Stan pracy").filter((el) => !el.closest(".sr-only"))).toHaveLength(1);
    expect(within(panel).getByRole("group", { name: "Stan pracy" })).toBeTruthy();
  });

  it("keeps the product chosen in Dodaj obok when the module is closed and reopened, and on the added piece", () => {
    store().removeModule("module-2");
    store().replaceArrangement({ ...store().arrangement, room: { ...store().arrangement.room, width: 8000 } }); // room for a bed beside
    store().selectModule("module-1");
    store().setPlacement("module-1", { x: 1000 });
    render(<ArrangementPanel />);
    const open = () => fireEvent.click(screen.getByRole("button", { name: "Dodaj obok" }));
    const select = () => within(screen.getByRole("region", { name: "Dodaj obok" })).getByRole("combobox") as HTMLSelectElement;
    open();
    const options = [...select().options].map((o) => o.value);
    const chosen = options.find((v) => v === "type:clickbed-o")!;
    expect(chosen).toBeTruthy();
    expect(select().value).not.toBe(chosen); // not the default option: the choice is a real change
    fireEvent.change(select(), { target: { value: chosen } });
    fireEvent.click(screen.getByRole("button", { name: "Zamknij: Dodaj obok" }));
    open();
    expect(select().value).toBe(chosen);
    fireEvent.click(within(screen.getByRole("region", { name: "Dodaj obok" })).getByRole("button", { name: /W prawo/ }));
    const added = store().selectedModuleId!;
    expect(added).not.toBe("module-1");
    expect(store().arrangement.modules.find((m) => m.id === added)!.typeId).toBe("clickbed-o");
    // Repeated placement: the module stays open on the added piece, with the same product.
    expect(within(card(added)).getByRole("region", { name: "Dodaj obok" })).toBeTruthy();
    expect(select().value).toBe(chosen);
  });

  it("keeps Duplicate open on the new copy, but not after selecting another piece", () => {
    store().removeModule("module-2"); // room for the copy beside the cabinet
    store().selectModule("module-1");
    render(<ArrangementPanel />);
    fireEvent.click(screen.getByRole("button", { name: "Powiel moduł" }));
    fireEvent.click(within(screen.getByRole("region", { name: "Powiel moduł" })).getByRole("button", { name: /W prawo/ }));
    const copy = store().selectedModuleId!;
    expect(copy).not.toBe("module-1");
    expect(within(card(copy)).getByRole("region", { name: "Powiel moduł" })).toBeTruthy();
    act(() => store().selectModule("module-1"));
    act(() => store().selectModule(copy));
    expect(openPanels()).toEqual([]);
  });
});
