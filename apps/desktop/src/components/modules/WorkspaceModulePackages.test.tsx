// @vitest-environment jsdom
import { Blob as NodeBlob } from "node:buffer";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkspaceModulePackages } from "./WorkspaceModulePackages";

class TestFile extends NodeBlob {
  constructor(parts: BlobPart[], readonly name: string, options?: BlobPropertyBag) {
    super(parts as ConstructorParameters<typeof NodeBlob>[0], options);
  }
}

describe("WorkspaceModulePackages", () => {
  beforeEach(() => {
    document.head.innerHTML = '<meta name="coc-room-local-ai-token" content="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa">';
    vi.stubGlobal("Blob", NodeBlob);
    vi.stubGlobal("File", TestFile);
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); document.head.innerHTML = ""; });

  it("fetches metadata only on expansion, and reads a selected package before calling the existing importer", async () => {
    const id = "a".repeat(64);
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ packages: [
      { id, name: "寒月.cocmod", format: "cocmod", byteLength: 3 },
    ] }))).mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3])));
    vi.stubGlobal("fetch", fetcher);
    const onImport = vi.fn();
    render(<WorkspaceModulePackages onImport={onImport} />);
    expect(fetcher).not.toHaveBeenCalled();
    const details = screen.getByText("本机现成模组包").closest("details")!;
    details.open = true;
    fireEvent(details, new Event("toggle"));
    await screen.findByText("寒月.cocmod");
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(onImport).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "导入 寒月.cocmod" }));
    await waitFor(() => expect(onImport).toHaveBeenCalledOnce());
    const file = onImport.mock.calls[0]![0] as File;
    expect(file.name).toBe("寒月.cocmod");
    expect(file.size).toBe(3);
    expect(Array.from(new Uint8Array(await file.arrayBuffer()))).toEqual([1, 2, 3]);
    expect(fetcher.mock.calls[1]![1]).toMatchObject({
      body: JSON.stringify({ id }), mode: "same-origin", credentials: "omit",
      headers: { "content-type": "application/json", "x-coc-room-local-ai": "a".repeat(43) },
    });
  });

  it("hides the entry when the development capability is absent", () => {
    document.head.innerHTML = "";
    render(<WorkspaceModulePackages onImport={vi.fn()} />);
    expect(screen.queryByText("本机现成模组包")).toBeNull();
  });

  it("keeps failures inside the component without importing", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("private path", { status: 403 })));
    const onImport = vi.fn();
    render(<WorkspaceModulePackages onImport={onImport} />);
    const details = screen.getByText("本机现成模组包").closest("details")!;
    details.open = true;
    fireEvent(details, new Event("toggle"));
    expect((await screen.findByRole("alert")).textContent).toContain("无法读取本机模组包");
    expect(screen.queryByText("private path")).toBeNull();
    expect(onImport).not.toHaveBeenCalled();
  });
});
