// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CharacterTitleV1 } from "@coc-room/protocol";
import { TitleBadge } from "./TitleBadge";
import { TitleBadgesBar } from "./TitleBadgesBar";

afterEach(cleanup);

const official: CharacterTitleV1 = {
  id: "official", label: "好奇的房东助手", sourceTitle: "死去的房客",
  sourceTier: "official", grantKind: "template", equipped: true,
};
const memorial: CharacterTitleV1 = {
  id: "memorial", label: "钟楼生还者", sourceTitle: "凌晨钟声",
  sourceTier: "module", grantKind: "settlement", equipped: false, earnedAt: "2026-12-01T23:00:00.000Z",
};
const custom: CharacterTitleV1 = {
  id: "custom", label: "旧书收藏家", sourceTitle: "",
  sourceTier: "custom", grantKind: "custom", equipped: false,
};

describe("title badges", () => {
  it("opens an official gold source tooltip by hover, tap, and keyboard focus", () => {
    render(<TitleBadge title={official} />);
    const trigger = screen.getByRole("button", { name: official.label });
    expect(trigger.getAttribute("data-source-tier")).toBe("official");
    expect(trigger.className).toContain("border-amber-400/70");
    expect(trigger.textContent).toContain("★");
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.mouseEnter(trigger);
    expect(screen.getByRole("tooltip").textContent).toContain("来源：《死去的房客》");
    expect(screen.getByRole("tooltip").textContent).toContain("★ 官方经典模组 · 预设原型");
    expect(trigger.getAttribute("aria-describedby")).toBe(screen.getByRole("tooltip").id);
    fireEvent.mouseLeave(trigger);
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.click(trigger);
    expect(screen.getByRole("tooltip").textContent).toContain("来源：《死去的房客》");
    fireEvent.click(trigger);
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.focus(trigger);
    expect(screen.getByRole("tooltip")).toBeTruthy();
    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("keeps origin tier independent of the grant kind and shows the earned date", () => {
    const officialSettlement = { ...memorial, id: "official-settlement", sourceTier: "official" as const };
    const { rerender } = render(<TitleBadge title={officialSettlement} />);
    fireEvent.click(screen.getByRole("button", { name: memorial.label }));
    expect(screen.getByRole("tooltip").textContent).toContain("★ 官方经典模组 · 结团勋章");
    expect(screen.getByText("2026-12-01 获得").getAttribute("datetime")).toBe(memorial.earnedAt);
    rerender(<TitleBadge title={memorial} />);
    expect(screen.getByRole("button", { name: memorial.label }).getAttribute("data-source-tier")).toBe("module");
    expect(screen.getByRole("tooltip").textContent).not.toContain("官方经典模组");
    expect(screen.getByRole("tooltip").textContent).toContain("结团勋章");
    rerender(<TitleBadge title={custom} />);
    expect(screen.getByRole("button", { name: custom.label }).getAttribute("data-source-tier")).toBe("custom");
    expect(screen.getByRole("tooltip").textContent).toContain("自拟称号");
  });

  it("opens sources independently of equipping and can show only the worn title", () => {
    const onEquipTitle = vi.fn();
    const character = { extensions: { "coc-room.chargen": { version: 1, titles: [official, memorial, custom] } } };
    const { rerender } = render(<TitleBadgesBar character={character} onEquipTitle={onEquipTitle} />);
    fireEvent.click(screen.getByRole("button", { name: memorial.label }));
    expect(onEquipTitle).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: `佩戴${memorial.label}` }));
    expect(onEquipTitle).toHaveBeenCalledWith(memorial.id);
    expect(screen.getByText("佩戴中")).toBeTruthy();
    rerender(<TitleBadgesBar character={character} equippedOnly onEquipTitle={onEquipTitle} />);
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    expect(screen.getByRole("button", { name: official.label })).toBeTruthy();
  });
});
