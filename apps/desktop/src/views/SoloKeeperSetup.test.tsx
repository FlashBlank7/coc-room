// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import * as storage from "../data/repository";
import { loadWebTrialSample } from "../lib/web-trial-sample";
import { useAppStore } from "../store/app-store";
import { SoloKeeperSetup } from "./SoloKeeperSetup";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useAppStore.setState({ modules: [], pendingRoomModule: undefined });
});

it("resolves a pinned older revision instead of substituting the latest card in the lobby", async () => {
  const repository = new storage.MemoryRepository();
  vi.spyOn(storage, "getRepository").mockResolvedValue(repository);
  const { package: older } = await loadWebTrialSample(repository);
  const newer = { ...older, revision: older.revision + 1 };
  useAppStore.setState({ modules: [newer], pendingRoomModule: { moduleId: older.moduleId, revision: older.revision, title: older.metadata.title } });
  render(<SoloKeeperSetup onBack={vi.fn()} onConnect={vi.fn()} confirmStart={() => true} />);
  await waitFor(() => expect((screen.getByLabelText("模组") as HTMLSelectElement).value).toBe(JSON.stringify([older.moduleId, older.revision])));
});

it("leaves an unavailable requested module unselected even when another playable one exists", async () => {
  const repository = new storage.MemoryRepository();
  vi.spyOn(storage, "getRepository").mockResolvedValue(repository);
  const { package: other } = await loadWebTrialSample(repository);
  useAppStore.setState({ modules: [other], pendingRoomModule: { moduleId: "missing", revision: 1, title: "Missing module" } });
  render(<SoloKeeperSetup onBack={vi.fn()} onConnect={vi.fn()} confirmStart={() => true} />);
  await screen.findByRole("option", { name: "所选版本不在本机，请重新选择" });
  expect((screen.getByLabelText("模组") as HTMLSelectElement).value).toBe("");
  expect((screen.getByRole("button", { name: "开始单人调查" }) as HTMLButtonElement).disabled).toBe(true);
});
