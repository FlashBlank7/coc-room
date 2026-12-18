// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ModuleRichText } from "./ModuleRichText";

afterEach(cleanup);
describe("ModuleRichText", () => {
  it.each([320, 375, 420])("contains a wide DOCX table in a %ipx sidebar", width => {
    const text = "| **技能** | 成功 | 失败 |\n|:---|---:|---|\n|侦查\\|聆听|门响<br>足迹| |\n|医学|" + "伤".repeat(150);
    const { container } = render(<aside style={{ width }}><ModuleRichText text={text} /></aside>);
    const table = screen.getByRole("table");
    expect(table.parentElement?.classList.contains("overflow-x-auto")).toBe(true);
    expect(screen.getAllByRole("columnheader")).toHaveLength(3);
    expect(screen.getAllByRole("cell")).toHaveLength(6);
    expect(screen.getByText("侦查|聆听").className).toContain("[overflow-wrap:anywhere]");
    expect(table.querySelector("strong")?.textContent).toBe("技能");
    expect(table.querySelectorAll("td br")).toHaveLength(1);
    expect(container.textContent).not.toContain("---");
  });
  it("keeps HTML inert and parses lists and paragraphs without fetching media", () => {
    const { container } = render(<ModuleRichText text={'<script>alert(1)</script>\n<img src=x onerror="alert(2)">\n\n- *斜体*\n- **强调**\n1. 路线\n\nA | B\n---|---\n<svg onload=evil()>|<br onclick=evil()>'} />);
    expect(container.querySelector("script, img, svg, br[onclick]")).toBeNull();
    expect(container.textContent).toContain("<script>alert(1)</script>");
    expect(container.textContent).toContain("<br onclick=evil()>");
    expect(container.querySelector("em")?.textContent).toBe("斜体");
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
    expect(container.querySelectorAll("p br")).toHaveLength(1);
    expect(screen.getAllByRole("cell")).toHaveLength(2);
  });
  it("leaves malformed tables readable", () => {
    const { container } = render(<ModuleRichText text={"A | B\n---|---|---\nhello"} />);
    expect(screen.queryByRole("table")).toBeNull();
    expect(container.textContent).toContain("hello");
  });
});
