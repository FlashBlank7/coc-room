// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ModuleProgressCard } from "./ModuleProgressCard";

afterEach(() => { cleanup(); vi.useRealTimers(); });

it("shows server fraction, four stages, and completed batches", () => {
  render(<ModuleProgressCard startedAt={Date.now()} progress={{ type: "progress", stage: "world", message: "internal", fraction: 0.42, stageLabel: "正在抽取场景与要素", stageIndex: 2, batchCompleted: 2, batchTotal: 3 }} />);
  expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("42");
  expect(screen.getByRole("status").textContent).toBe("正在抽取场景与要素 · 已完成 2/3 批");
  expect(screen.getAllByRole("listitem")).toHaveLength(4);
  expect(screen.getByText("② 场景与人物抽取").getAttribute("aria-current")).toBe("step");
  expect(screen.queryByText("internal")).toBeNull();
});

it("ticks one stopwatch through heartbeats without changing the fraction", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-13T00:00:00Z"));
  const startedAt = Date.now();
  const progress = { type: "progress" as const, stage: "world", message: "waiting", fraction: 0.4, stageLabel: "正在抽取场景与要素", elapsedMs: 28_000, isHeartbeat: true };
  const view = render(<ModuleProgressCard startedAt={startedAt} progress={progress} />);
  expect(screen.getByText("已耗时 00:28")).toBeTruthy();
  act(() => vi.advanceTimersByTime(2_000));
  expect(screen.getByText("已耗时 00:30")).toBeTruthy();
  view.rerender(<ModuleProgressCard startedAt={startedAt} progress={{ ...progress, elapsedMs: 31_000 }} />);
  expect(screen.getByText("已耗时 00:31")).toBeTruthy();
  expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("40");
  expect(document.body.textContent).not.toContain("waiting");
  expect(vi.getTimerCount()).toBe(1);
  view.unmount();
  expect(vi.getTimerCount()).toBe(0);
});

it("starts at zero and reaches a stopped one hundred percent when complete", () => {
  vi.useFakeTimers();
  const startedAt = Date.now();
  const view = render(<ModuleProgressCard guide startedAt={startedAt} />);
  expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("0");
  expect(screen.getByText("④ 主持导引与消歧").getAttribute("aria-current")).toBe("step");
  act(() => vi.advanceTimersByTime(3_000));
  view.rerender(<ModuleProgressCard guide startedAt={startedAt} complete />);
  expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("100");
  expect(screen.getByRole("status").textContent).toBe("主持参考已整理完成");
  act(() => vi.advanceTimersByTime(5_000));
  expect(screen.getByText("已耗时 00:03")).toBeTruthy();
  expect(vi.getTimerCount()).toBe(0);
});
