import { sessionCanKeep, sessionCanUseHumanKeeperWorkbench } from "../components/room/v2/table-authority-ui";
import { RoomModuleUpgradeBanner } from "../components/room/v2/PreGameSetupTable";
import { cleanSourceMarkersForDisplay, resolveVerifiedSourceTextMap, type ModuleSourceJumpTarget } from "../lib/module-source-slicer";
import { ModuleSourceReaderPane } from "../components/module/ModuleSourceReaderPane";
import { ModuleBookshelfGrid } from "../components/module/ModuleBookshelfGrid";
import { ModuleSectionJsonEditor } from "../components/module/ModuleSectionJsonEditor";
import { ModuleProgressCard } from "../components/modules/ModuleProgressCard";
import { useModuleOriginalPdf } from "../components/modules/useModuleOriginalPdf";
import { checkedOriginalRead, ModuleRevisionConflictError, type ModuleOriginalSource } from "../data/module-source-store";
import { bindReparsedPdfSource } from "./module-pdf-reparse";
import { z } from "zod";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ChangeEvent, type SetStateAction } from "react";
import { BookOpen, Check, Code2, Download, Eye, FlaskConical, LayoutList, Loader2, Play, Save, Square, Trash2, Upload } from "lucide-react";
import {
  anyModulePackageSchema, getModuleOriginalSource,
  asModulePackageV1View, moduleEntityDisplayNames, resolveModuleDisplayText,
  deriveRoomWorldState,
  extractModuleV2Blueprint,
  modulePackageV2Schema,
  type AudienceV2,
  type KeeperGuideV1,
  type ModulePackageV1,
  type PlayerVisibleLocationV1,
  type RoomEntityV2,
} from "@coc-room/protocol";
import { invoke } from "@tauri-apps/api/core";
import { open, save } from "@tauri-apps/plugin-dialog";
import { readFile, readTextFile, writeFile } from "@tauri-apps/plugin-fs";
import { useNativeModuleSourceDrop } from "../lib/use-native-module-source-drop";
import { assertSameModuleBackup, getRepository, type StoredModule, type StoredModuleDraft } from "../data/repository";
import { ModuleDraftStorage, moduleWorkspaceKey, type ModuleWorkspaceCheckpoint, type ModuleGuideNoteDraft } from "../data/module-draft-storage";
import { describeParserFailure, describeParserProgress, getModuleParserProvenance, extractParserAdjudicationSummary, parseModule, renderPdfPages, selectModuleSource, type ParserError, type ParserProgress, type ParserResult, type PdfVisualPage } from "../lib/module-parser";
import type { RoomSession } from "../network/RoomSession";
import { RoomSessionV2 } from "../network/RoomSessionV2";
import { useAppStore } from "../store/app-store";
import { KeeperPreparationReader } from "../components/modules/KeeperPreparationReader";
import { WorkspaceModulePackages } from "../components/modules/WorkspaceModulePackages";
import { prepareKeeperGuide } from "../ai/keeper-preparation";
import { guideNotes } from "../ai/keeper-guide-context";
import { Button } from "../components/ui/Button";
import { Field, Input, Textarea } from "../components/ui/Field";
import { Panel } from "../components/ui/Panel";
import { ModuleEntityBrowser } from "../components/module/ModuleEntityBrowser";
import { ModuleSourceAssetsPanel } from "../components/module/ModuleSourceAssetsPanel";
import { StructuredModuleEditor } from "../components/module/StructuredModuleEditor";
import { downloadBytesInBrowser } from "../lib/browser-download";
import {
  exportCocmodPackage,
  parseCocmodPackage,
  parseLegacyCocmodJson,
  storedCocmodContents,
  withStoredCocmodContents,
} from "../lib/cocmod-package";
import {
  addManagedAssetReference,
  hasManagedAssetStore,
  importReceivedManagedAsset,
  readManagedAssetChunk,
} from "../lib/asset-store";
import { canExecuteLocalAi, getLocalAiRuntime } from "../lib/runtime-capabilities";
import { isWebTrialSample, loadWebTrialSample, removeWebTrialSample, WEB_TRIAL_SAMPLE_MODULE_ID, WEB_TRIAL_SAMPLE_TITLE } from "../lib/web-trial-sample";
import { SOURCE_ATTACHMENTS_NAMESPACE, moduleSourceImages } from "../lib/module-source-assets";
import {
  buildPublishedModuleArtifactV2,
  buildPublishedModuleEntityV2,
  findPublishedModuleEntityV2,
} from "../lib/module-room-publishing-v2";

function hasDraggedFiles(dataTransfer: DataTransfer | null): boolean {
  return Boolean(dataTransfer && (
    Array.from(dataTransfer.types ?? []).includes("Files")
    || dataTransfer.files?.length
    || Array.from(dataTransfer.items ?? []).some((item) => item.kind === "file")
  ));
}

type ModuleRoomSession = RoomSession | RoomSessionV2;
type PreparationStage = "source" | "parse" | "review" | "saved" | "room";
const preparationTarget = (step: PreparationStage) => `module-preparation-${step}`;
const MAX_VISUAL_PAGES = 4;

function readPdfPageSelection(value: string): number[] | undefined {
  const tokens = value.split(/[，,\s]+/u).filter(Boolean);
  if (tokens.some((token) => !/^\d+$/u.test(token))) return undefined;
  const pages = [...new Set(tokens.map(Number))];
  return pages.length <= MAX_VISUAL_PAGES && pages.every((page) => Number.isSafeInteger(page) && page > 0) ? pages : undefined;
}

function decodeBrowserModuleSource(bytes: Uint8Array): string {
  const decode = (encoding: string, offset = 0) => {
    const text = new TextDecoder(encoding, { fatal: true, ignoreBOM: true }).decode(bytes.subarray(offset));
    if (text.includes("\0")) throw new Error("Unexpected NUL in module text");
    return text;
  };
  try {
    // A BOM commits to its encoding, even if the remaining bytes are damaged.
    if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return decode("utf-8", 3);
    if (bytes[0] === 0xff && bytes[1] === 0xfe) return decode("utf-16le", 2);
    if (bytes[0] === 0xfe && bytes[1] === 0xff) return decode("utf-16be", 2);
    try { return decode("utf-8"); } catch { /* Check UTF-16 structure before trying GB18030. */ }
    if (bytes.includes(0)) {
      const candidates = bytes.length % 2 ? [] : ["utf-16le", "utf-16be"].flatMap((encoding) => {
        let text: string;
        try { text = decode(encoding); } catch { return []; }
        if (/[\x01-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\ufffd]/u.test(text)) return [];
        // Strict decoding pairs surrogates. Only BMP units can contribute
        // misleading zero low bytes (for example U+4E00 in the opposite order).
        let ascii = 0, lines = 0, structure = 0, hasZeroLowByte = false;
        for (const char of text) {
          const unit = char.charCodeAt(0);
          if (unit === 10 || unit === 13) { ascii++; lines++; }
          else if (unit === 9 || (unit >= 32 && unit <= 126)) {
            ascii++;
            if (!/[a-z]/iu.test(char)) structure++;
          }
          if (char.length === 1 && (unit & 0xff) === 0) hasZeroLowByte = true;
        }
        if (!ascii || (ascii < 2 && !lines && !structure && hasZeroLowByte)) return [];
        return [{ text, lines, structure }];
      }).sort((a, b) => b.lines - a.lines || b.structure - a.structure);
      const [best, next] = candidates;
      if (best && (!next || best.lines !== next.lines || best.structure !== next.structure)) return best.text;
      throw new Error("Ambiguous UTF-16 byte order");
    }
    return decode("gb18030");
  } catch {
    throw new Error("原文出现乱码。请另存为 UTF-8 文本后重试，或直接粘贴正文。");
  }
}

const reExtractionTargetSchema = z.object({
  moduleId: z.string().min(1), baseRevision: z.number().int().positive().safe(),
}).strict();
type ReExtractionTarget = z.infer<typeof reExtractionTargetSchema>;
type WorkflowError = { step: Exclude<PreparationStage, "saved">; message: string };
type ActiveParseTask = { id: number; controller: AbortController; stopped: boolean; hasParsedResult?: boolean };
const ACTIVE_MODULE_DRAFT_ID = "active-module-editor";
const LAST_OPENED_MODULE_SETTING = "modules.last-opened";
type ModuleWorkspaceState = {
  checkpoint: ModuleWorkspaceCheckpoint;
  workshopOpen: boolean;
  generateGuide: boolean;
  enableAiAdjudication: boolean;
  reExtractionTarget?: ReExtractionTarget;
  priorSource?: Pick<ModuleWorkspaceState, "sourceName" | "sourceText" | "sourcePath" | "sourceFile"
    | "pdfPageSelection" | "pdfVisualPages" | "reExtractionTarget">;
  autoRun?: boolean;
  sourcePdf?: ModuleOriginalSource;
  candidateGuide?: boolean;
  candidateMock?: boolean;
  sourceName: string;
  sourceText: string;
  sourcePath?: string;
  sourceFile?: File;
  sourcePending: boolean;
  pdfPageSelection: string;
  pdfVisualPages: PdfVisualPage[];
  workflowError?: WorkflowError;
  // 草稿直接持有兼容视图对象。V2 的完整蓝图由协议按对象身份关联，不能展开视图后再保存。
  draft?: ModulePackageV1;
  sectionDrafts: Record<string, string>;
  invalidLegacyJson?: string;
  pendingPdf?: ModuleOriginalSource;
  conflictRevision?: number;
  progressStartedAt?: number;
  draftSourceText: string;
  draftDirty: boolean;
  draftOrigin: "parsed" | "mock" | "stored";
  selectedModuleId?: string;
  selectedRevision?: number;
  workspaceMode: "browse" | "structured" | "json";
  progress: ParserProgress[];
  warnings: string[];
  busy: boolean;
  parsing: boolean;
  savingDraft: boolean;
  parseStopping: boolean;
  parserNotice?: string;
  guideBusy: boolean;
  guideError?: string;
  activeStep: PreparationStage;
  reparseCandidate: ModulePackageV1 | null;
  candidateSourceText?: string;
  candidateWarnings?: string[];
  guideNoteDrafts: Record<string, ModuleGuideNoteDraft>;
  storageError?: string;
  compactCheckpoint?: boolean;
};

// 视图卸载不取消解析。文件和预览图只留在内存，检查点仅保存可恢复的文本与选项。
const workspaceMemory = new Map<string, ModuleWorkspaceState>();
const workspaceTasks = new Map<ModuleWorkspaceState, ActiveParseTask>();
const workspaceListeners = new Set<() => void>();
let activeWorkspace: ModuleWorkspaceState | undefined;
const workspaceStorage = () => new ModuleDraftStorage();
function notifyWorkspace() { workspaceListeners.forEach((listener) => listener()); }
function createWorkspace(checkpoint?: ModuleWorkspaceCheckpoint): ModuleWorkspaceState {
  const now = new Date().toISOString();
  const saved: ModuleWorkspaceCheckpoint = checkpoint ?? {
    schemaVersion: 1, moduleId: null, draftId: crypto.randomUUID(), baseRevision: null, updatedAt: now,
    activeStep: "source", reviewSection: "structured", stagedSource: null, rawJsonBuffer: null,
    rawJsonRevision: 0, isJsonValid: true, lastValidPackage: null, reparseCandidate: null, guideNoteDrafts: {},
  } satisfies ModuleWorkspaceCheckpoint;
  // 旧版本有仅含 JSON 的检查点，只在恢复时解析一次。
  const original = saved.isJsonValid && saved.rawJsonBuffer !== null
    ? anyModulePackageSchema.parse(JSON.parse(saved.rawJsonBuffer)) : saved.lastValidPackage;
  const pkg = original ? asModulePackageV1View(original) : undefined;
  const target = reExtractionTargetSchema.safeParse(saved.reExtractionTarget);
  // 旧检查点可能同时含上一版草稿和待解析原文。两者不能互相替代，也不能用新版默认模式覆盖 aid。
  const staged = saved.stagedSource;
  const fileName = staged?.fileName?.trim() ? staged.fileName : staged?.selectedFileName;
  const pendingSource = saved.sourcePending === true && Boolean(saved.stagedSource?.rawText?.trim()
    || staged?.nativeSourcePath?.trim() || fileName?.trim());
  const invalidJson = saved.rawJsonBuffer !== null && !saved.isJsonValid;
  return {
    checkpoint: saved, compactCheckpoint: saved.shelfBacked, workshopOpen: pendingSource || saved.workshopOpen === true,
    generateGuide: saved.stagedSource ? saved.stagedSource.mode === "reference" : saved.generateGuide !== false,
    enableAiAdjudication: saved.enableAiAdjudication !== false,
    reExtractionTarget: target.success ? target.data : undefined,
    candidateGuide: saved.candidateGuide !== false, candidateMock: saved.candidateMock === true,
    sourceName: fileName || staged?.nativeSourcePath?.split(/[\\/]/).at(-1) || "新模组.md", sourceText: staged?.rawText ?? "",
    sourcePath: saved.stagedSource?.nativeSourcePath, sourcePending: saved.sourcePending === true,
    pdfPageSelection: saved.stagedSource?.pdfSelectedPages?.join(", ") ?? "", pdfVisualPages: [],
    draft: pkg,
    sectionDrafts: saved.sectionDrafts ?? {},
    invalidLegacyJson: invalidJson ? saved.rawJsonBuffer ?? undefined : undefined,
    draftSourceText: typeof saved.draftSourceText === "string" ? saved.draftSourceText : pendingSource ? "" : saved.stagedSource?.rawText ?? "",
    draftDirty: invalidJson || saved.draftDirty === true, draftOrigin: saved.draftOrigin === "mock" ? "mock" : saved.draftOrigin === "parsed" ? "parsed" : "stored",
    selectedModuleId: pkg?.moduleId, selectedRevision: pkg?.revision,
    workspaceMode: invalidJson || saved.reviewSection === "json" ? "json" : saved.reviewSection === "guide" || saved.lastValidPackage?.schemaVersion === 2 ? "browse" : "structured",
    progress: [], warnings: z.array(z.string()).safeParse(saved.warnings).data ?? [], busy: false, parsing: false, savingDraft: false, parseStopping: false,
    guideBusy: false, activeStep: saved.activeStep,
    reparseCandidate: saved.reparseCandidate ? asModulePackageV1View(saved.reparseCandidate) : null,
    candidateSourceText: typeof saved.candidateSourceText === "string" ? saved.candidateSourceText : undefined,
    candidateWarnings: z.array(z.string()).safeParse(saved.candidateWarnings).data,
    guideNoteDrafts: saved.guideNoteDrafts,
  };
}
function persistWorkspace(state: ModuleWorkspaceState) {
  const pkg = state.draft ? extractModuleV2Blueprint(state.draft) ?? state.draft : null;
  // 新检查点只写蓝图和未应用的小节。旧版未完成的 JSON 仍可下载，避免静默丢弃。
  const rawJsonBuffer = state.invalidLegacyJson ?? null;
  state.checkpoint = {
    ...state.checkpoint, moduleId: pkg?.moduleId ?? state.checkpoint.moduleId, updatedAt: new Date().toISOString(),
    shelfBacked: pkg ? undefined : state.checkpoint.shelfBacked,
    baseRevision: state.checkpoint.baseRevision ?? pkg?.revision ?? null, activeStep: state.activeStep,
    reviewSection: state.workspaceMode === "browse" ? "guide" : state.workspaceMode,
    workshopOpen: state.workshopOpen, generateGuide: state.generateGuide, enableAiAdjudication: state.enableAiAdjudication,
    reExtractionTarget: state.reExtractionTarget, candidateGuide: state.candidateGuide, candidateMock: state.candidateMock,
    stagedSource: { ...state.checkpoint.stagedSource, mode: state.generateGuide ? "reference" : "aid",
      rawText: state.sourceText, nativeSourcePath: state.sourcePath, fileName: state.sourceName,
      pdfSelectedPages: readPdfPageSelection(state.pdfPageSelection) ?? state.checkpoint.stagedSource?.pdfSelectedPages },
    rawJsonBuffer, rawJsonRevision: state.checkpoint.rawJsonBuffer === rawJsonBuffer ? state.checkpoint.rawJsonRevision : state.checkpoint.rawJsonRevision + 1,
    isJsonValid: rawJsonBuffer === null, sectionDrafts: state.sectionDrafts, lastValidPackage: pkg, reparseCandidate: state.reparseCandidate ? extractModuleV2Blueprint(state.reparseCandidate) ?? state.reparseCandidate : null,
    guideNoteDrafts: state.guideNoteDrafts, draftSourceText: state.draftSourceText, draftDirty: state.draftDirty,
    draftOrigin: state.draftOrigin, sourcePending: state.sourcePending, warnings: state.warnings,
    candidateSourceText: state.candidateSourceText, candidateWarnings: state.candidateWarnings,
  };
  for (const [key, item] of workspaceMemory) {
    if (item === state && key !== moduleWorkspaceKey(state.checkpoint)) workspaceMemory.delete(key);
  }
  workspaceMemory.set(moduleWorkspaceKey(state.checkpoint), state);
  const storage = workspaceStorage();
  const options = { activate: state === activeWorkspace };
  // 超大模组可能放不下第二份副本。只对未改动的正式版复用书架原件，分区输入与笔记照常保存。
  const canReference = pkg && state.checkpoint.baseRevision === pkg.revision && !state.draftDirty
    && !state.sourcePending && !state.workshopOpen && !state.reparseCandidate && rawJsonBuffer === null;
  let result = canReference && state.compactCheckpoint ? undefined : storage.trySave(state.checkpoint, options);
  if (!result || (canReference && !result.ok && result.error.reason === "storage")) {
    result = storage.trySave({ ...state.checkpoint, shelfBacked: true, lastValidPackage: null,
      draftSourceText: undefined, stagedSource: null }, options);
    state.compactCheckpoint = result.ok;
  }
  state.storageError = result.ok ? undefined : "草稿暂时没有自动保存。请先保留当前页面，完成修改后手动保存。";
}
function getActiveWorkspace() {
  let checkpoint: ModuleWorkspaceCheckpoint | undefined;
  let storageError: string | undefined;
  try { checkpoint = workspaceStorage().getActive(); }
  catch (cause) { storageError = cause instanceof Error ? cause.message : String(cause); }
  // Tests and explicit storage clearing must not revive unrelated memory state.
  if (activeWorkspace && (checkpoint && moduleWorkspaceKey(checkpoint) === moduleWorkspaceKey(activeWorkspace.checkpoint)
    || workspaceTasks.has(activeWorkspace)
    || activeWorkspace.storageError && Boolean(activeWorkspace.draft || activeWorkspace.sourceText || activeWorkspace.sourceFile || activeWorkspace.sourcePath))) return activeWorkspace;
  if (!checkpoint && workspaceTasks.size === 0) workspaceMemory.clear();
  try {
    const savedWorkspaces = workspaceStorage().list();
    for (const saved of savedWorkspaces) {
      // A newly identified parse keeps its original source checkpoint in storage.
      // Show the identified workspace rather than a duplicate source-only entry.
      if (saved.moduleId === null && savedWorkspaces.some((item) => item.draftId === saved.draftId && item.moduleId !== null)) continue;
      const key = moduleWorkspaceKey(saved);
      if (!workspaceMemory.has(key)) workspaceMemory.set(key, createWorkspace(saved));
    }
  } catch { /* Preserve unreadable storage; the active-load error is shown above. */ }
  const state = checkpoint && workspaceMemory.get(moduleWorkspaceKey(checkpoint)) || createWorkspace(checkpoint);
  state.storageError = storageError;
  workspaceMemory.set(moduleWorkspaceKey(state.checkpoint), state);
  activeWorkspace = state;
  return state;
}
function hasPendingSource(state: ModuleWorkspaceState): boolean {
  // 原生 PDF/DOCX 可能只有路径；浏览器文件重启后也应保留名称与整理模式。
  return state.sourcePending && Boolean(state.sourceText.trim() || state.sourcePath?.trim() || state.sourceName.trim() || state.sourceFile);
}
function useWorkspaceField<K extends keyof ModuleWorkspaceState>(state: ModuleWorkspaceState, field: K): [ModuleWorkspaceState[K], (value: SetStateAction<ModuleWorkspaceState[K]>) => void] {
  return [state[field], useCallback((value: SetStateAction<ModuleWorkspaceState[K]>) => {
    state[field] = typeof value === "function" ? (value as (previous: ModuleWorkspaceState[K]) => ModuleWorkspaceState[K])(state[field]) : value;
    if (!["workspaceMode", "progress", "busy", "parsing", "savingDraft", "parseStopping", "parserNotice", "workflowError", "guideBusy", "guideError", "pdfVisualPages", "sourceFile"].includes(field)) persistWorkspace(state);
    notifyWorkspace();
  }, [state, field])];
}
let workspaceVersion = 0;
function subscribeWorkspaces(listener: () => void) {
  const update = () => { workspaceVersion += 1; listener(); };
  workspaceListeners.add(update);
  return () => { workspaceListeners.delete(update); };
}

export function ModulesView({ session }: { session?: ModuleRoomSession }) {
  const isWebTrial = import.meta.env.MODE === "trial";
  const localAiRuntime = getLocalAiRuntime();
  const localAiAvailable = !isWebTrial && canExecuteLocalAi(localAiRuntime);
  const initialWorkspace = useRef<ModuleWorkspaceState>();
  if (!initialWorkspace.current) initialWorkspace.current = getActiveWorkspace();
  useSyncExternalStore(subscribeWorkspaces, () => workspaceVersion);
  const workspace = activeWorkspace ?? initialWorkspace.current;
  const modules = useAppStore((state) => state.modules);
  const setModules = useAppStore((state) => state.setModules);
  const events = useAppStore((state) => state.events);
  const parserProvider = useAppStore((state) => state.parserProvider);
  const setParserProvider = useAppStore((state) => state.setParserProvider);
  const codexModel = useAppStore((state) => state.codexModel);
  const deepseekModel = useAppStore((state) => state.deepseekModel);
  const model = parserProvider === "codex" ? codexModel : deepseekModel;
  const currentRoom = useAppStore((state) => state.currentRoom);
  const pendingRoomModule = useAppStore((state) => state.pendingRoomModule);
  const setPendingRoomModule = useAppStore((state) => state.setPendingRoomModule);
  const setActiveView = useAppStore((state) => state.setActiveView);
  const [sourceName, setSourceName] = useWorkspaceField(workspace, "sourceName");
  const [generateGuide, setGenerateGuide] = useWorkspaceField(workspace, "generateGuide");
  const [enableAiAdjudication, setEnableAiAdjudication] = useWorkspaceField(workspace, "enableAiAdjudication");
  const [sourceText, setSourceText] = useWorkspaceField(workspace, "sourceText");
  const [sourcePath, setSourcePath] = useWorkspaceField(workspace, "sourcePath");
  const [sourceFile, setSourceFile] = useWorkspaceField(workspace, "sourceFile");
  const [sourcePending, setSourcePending] = useWorkspaceField(workspace, "sourcePending");
  const navigationTarget = useAppStore(state => state.keeperPreparationTarget);
  const [verifiedDraft, setVerifiedDraft] = useState<{ session: RoomSessionV2; draft?: ModulePackageV1; source: string }>();
  const [unavailable, setUnavailable] = useState<string>();
  const [jump, setJump] = useState<{ workspace: ModuleWorkspaceState; target: ModuleSourceJumpTarget }>();
  const workbenchContainerRef = useRef<HTMLDivElement>(null);
  const [readerDrawer, setReaderDrawer] = useState(true);
  const previousWorkspace = useRef<ModuleWorkspaceState>();
  const suspendedSource = useRef<ModuleWorkspaceState>();
  const [pdfPageSelection, setPdfPageSelection] = useWorkspaceField(workspace, "pdfPageSelection");
  const [pdfVisualPages, setPdfVisualPages] = useWorkspaceField(workspace, "pdfVisualPages");
  const { draft, draftDirty, draftOrigin, selectedModuleId, selectedRevision, reparseCandidate } = workspace;
  const sectionDirty = Object.keys(workspace.sectionDrafts).length > 0 || workspace.invalidLegacyJson !== undefined;
  const updateDraft = (next: ModulePackageV1) => {
    workspace.draft = next;
    workspace.draftDirty = true;
    persistWorkspace(workspace);
    notifyWorkspace();
  };
  const sectionTimer = useRef<number>();
  useEffect(() => () => {
    if (sectionTimer.current !== undefined) {
      window.clearTimeout(sectionTimer.current);
      sectionTimer.current = undefined;
      persistWorkspace(workspace);
    }
  }, [workspace]);
  const updateSectionDrafts = useCallback((next: Record<string, string>) => {
    if (!Object.keys(workspace.sectionDrafts).length && !Object.keys(next).length) return;
    const changed = Boolean(Object.keys(workspace.sectionDrafts).length) !== Boolean(Object.keys(next).length);
    workspace.sectionDrafts = next;
    window.clearTimeout(sectionTimer.current);
    // 输入只更新当前小节。停笔或离开时再写一次检查点，避免每键重验整份蓝图。
    sectionTimer.current = window.setTimeout(() => {
      sectionTimer.current = undefined;
      persistWorkspace(workspace);
      notifyWorkspace();
    }, 500);
    if (changed) notifyWorkspace();
  }, [workspace]);
  const guideTaskRef = useRef<AbortController>();
  const [guideBusy, setGuideBusy] = useWorkspaceField(workspace, "guideBusy");
  const [guideError, setGuideError] = useWorkspaceField(workspace, "guideError");
  const { draftSourceText } = workspace;
  const [recoveryDraft, setRecoveryDraft] = useState<StoredModuleDraft>();
  const recoveryDraftRef = useRef(recoveryDraft);
  recoveryDraftRef.current = recoveryDraft;
  const [recoveryChecked, setRecoveryChecked] = useState(false);
  const [draftRecoveryNotice, setDraftRecoveryNotice] = useState<string>();
  const [moduleHistories, setModuleHistories] = useState<Record<string, StoredModule[]>>(() => Object.create(null));
  const [workspaceMode, setWorkspaceMode] = useWorkspaceField(workspace, "workspaceMode");
  const [libraryLookup, setLibraryLookup] = useState<{ moduleId: string; revision: number; entityId: string; sequence: number }>();
  const [progress, setProgress] = useWorkspaceField(workspace, "progress");
  const { warnings } = workspace;
  const [busy, setBusy] = useWorkspaceField(workspace, "busy");
  const [sampleAction, setSampleAction] = useState<"load" | "remove">();
  const sampleActionInFlight = useRef(false);
  const [parsing, setParsing] = useWorkspaceField(workspace, "parsing");
  const [savingDraft, setSavingDraft] = useWorkspaceField(workspace, "savingDraft");
  const [error, setError] = useState<string>();
  const [workflowError, setWorkflowError] = useWorkspaceField(workspace, "workflowError");
  const [parserNotice, setParserNotice] = useWorkspaceField(workspace, "parserNotice");
  const [parseStopping, setParseStopping] = useWorkspaceField(workspace, "parseStopping");
  const [sourceLoading, setSourceLoading] = useState(false);
  const [sourceDragOver, setSourceDragOver] = useState(false);
  const [sourceNotice, setSourceNotice] = useState<string>();
  const sourceLoadingRef = useRef(false);
  const sourceDropRef = useRef<HTMLDivElement>(null);
  const sourceDragDepthRef = useRef(0);
  const browserSourceRef = useRef<HTMLInputElement>(null);
  const browserImportRef = useRef<HTMLInputElement>(null);
  const packageDropRef = useRef<HTMLDivElement>(null);
  const [packageDragOver, setPackageDragOver] = useState(false);
  const workspaceRef = useRef<HTMLDivElement>(null);
  const activeParseTaskRef = {
    get current() { return workspaceTasks.get(workspace); },
    set current(task: ActiveParseTask | undefined) {
      if (task) workspaceTasks.set(workspace, task);
      else workspaceTasks.delete(workspace);
    },
  };
  const draftRecoveryGenerationRef = useRef(0);
  const draftRecoveryWriteRef = useRef<Promise<void>>(Promise.resolve());
  const sessionV2 = session instanceof RoomSessionV2 ? session : undefined;
  const sessionV1 = session && !(session instanceof RoomSessionV2) ? session : undefined;
  const canManageRoomModule = sessionV2 ? sessionCanKeep(sessionV2) : currentRoom?.localRole === "host" && session?.isHost === true;
  const roomModuleUpgrade = useAppStore(state => state.roomModuleUpgrade);
  const [switchingModule, setSwitchingModule] = useState(false);
  const hasPdfSource = Boolean(
    sourcePath?.toLowerCase().endsWith(".pdf") || sourceFile?.name.toLowerCase().endsWith(".pdf"),
  );
  const hasSource = Boolean(sourceText.trim() || sourcePath || sourceFile);
  const alternateParserProvider = parserProvider === "codex" ? "deepseek" : "codex";
  const canSwitchParserProvider = alternateParserProvider === "codex" || !hasPdfSource;
  const hasUnsavedWork = sectionDirty || draftDirty || Boolean(workspace.reparseCandidate) || parsing || guideBusy || (sourcePending && hasSource);
  const unsavedWorkRef = useRef(hasUnsavedWork);
  const draftBlueprint = draft && extractModuleV2Blueprint(draft);
  const isMockDraft = draftOrigin === "mock" || Boolean(
    draft && getModuleParserProvenance(draft)?.provider === "mock",
  );
  const isTrialSampleDraft = isWebTrial && draft && isWebTrialSample(draft);
  const roomWorld = useMemo(() => deriveRoomWorldState(events), [events]);
  const worldV2 = sessionV2?.world;
  const activeRoomModule = worldV2 ? worldV2.activeModule : roomWorld.activeModule;
  const publishedLocations = useMemo<ReadonlyMap<string, PlayerVisibleLocationV1>>(() => {
    if (!worldV2) return roomWorld.locations;
    return new Map([...worldV2.entities.values()]
      .filter((entity) => entity.kind === "location")
      .map((entity) => [entity.entityId, {
        id: entity.entityId,
        name: entity.name,
        description: entity.description,
      }]));
  }, [roomWorld.locations, worldV2]);
  const isActiveRoomModule = useCallback((modulePackage: ModulePackageV1) => (
    activeRoomModule?.moduleId === modulePackage.moduleId
      && activeRoomModule.revision === modulePackage.revision
  ), [activeRoomModule]);
  const [, setPreparationStage] = useWorkspaceField(workspace, "activeStep");
  const [guideNoteDrafts, setGuideNoteDrafts] = useWorkspaceField(workspace, "guideNoteDrafts");
  const pdfSelectedPages = readPdfPageSelection(pdfPageSelection);
  const currentPackage = draft;
  const originalPdf = useModuleOriginalPdf(currentPackage);
  // 恢复的检查点可能与房主同号同版却内容不同。仅本次会话确认过的正文和原文可直接展示。
  const active = worldV2?.activeModule;
  const needsVerification = active && sessionV2 && !sessionV2.isHost && !unavailable
    && !hasUnsavedWork && !savingDraft && !workspace.workshopOpen
    && ((active.moduleId === selectedModuleId && active.revision === selectedRevision)
      || (currentPackage && isActiveRoomModule(currentPackage)))
    && sessionCanUseHumanKeeperWorkbench(sessionV2, worldV2)
    && (verifiedDraft?.session !== sessionV2 || verifiedDraft.draft !== draft || verifiedDraft.source !== draftSourceText);
  // world 是实时生成的席位投影。无关事件重建对象时，不要取消并重发同一版的读取请求。
  const roomTarget = useMemo(() => navigationTarget ?? (needsVerification && active
    ? { moduleId: active.moduleId, revision: active.revision, title: active.title } : undefined),
  [navigationTarget, needsVerification, active?.moduleId, active?.revision, active?.title]);
  const editingJson = workspaceMode === "json" && (draftDirty || Boolean(draft));
  const editingV2 = Boolean(draftBlueprint);
  // 暂存的原文与审校缓冲独立，编辑中的空字符串不能触发首次导入页面。
  const workshop = !roomTarget && !unavailable && (workspace.workshopOpen
    || (!editingJson && !draft && !recoveryDraft && (!modules.length || sourcePending || parsing)));
  const targetPackage = currentPackage ?? workspace.checkpoint.lastValidPackage;
  const sourceTextBySourceId = useMemo(() => resolveVerifiedSourceTextMap(currentPackage, draftSourceText),
    [currentPackage, draftSourceText]);
  const reader = useMemo(() => ({
    texts: sourceTextBySourceId,
    names: new Map(currentPackage?.sourceDocuments.map(doc => [doc.id, doc.name])),
    jump: (target: ModuleSourceJumpTarget) => setJump({ workspace, target }),
    drawer: undefined,
  }), [currentPackage, sourceTextBySourceId, workspace]);
  const jumpTarget = !workshop && !unavailable && jump?.workspace === workspace && sourceTextBySourceId.has(jump.target.sourceId)
    ? jump.target : undefined;
  // PDF 只按本次打开的修订读取。核对引文时沿用原文页码与 UTF-16 区间，未选引文则从首页读。
  const [pdfWorkspace, setPdfWorkspace] = useState<ModuleWorkspaceState>();
  const readerOpen = Boolean(jumpTarget || (originalPdf && pdfWorkspace === workspace && !workshop && !unavailable));
  useLayoutEffect(() => {
    const container = workbenchContainerRef.current;
    if (!container || !readerOpen) return;
    // 侧栏会占用视口宽度。只有没有布局盒时才回退到独立阅读器的窗口断点。
    let observedWidth = 0;
    const measure = () => {
      const width = observedWidth || container.getBoundingClientRect().width || container.clientWidth;
      const fallbackBreakpoint = container.closest("main") ? 960 + 224 : 1024;
      setReaderDrawer(width > 0 ? width < 960 : window.innerWidth < fallbackBreakpoint);
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(entries => {
      observedWidth = entries[0]?.contentRect.width ?? 0;
      measure();
    });
    observer?.observe(container);
    // 零宽盒在窗口变化时可能不会再次触发观察器。
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [readerOpen, roomTarget]);
  const diagnostics = useMemo(() => currentPackage ? Array.from(new Set([
    ...moduleSourceWarnings(currentPackage, warnings, draftSourceText),
    ...extractParserAdjudicationSummary(draftBlueprint ?? currentPackage),
  ].map(readableDiagnostic).filter(Boolean))) : [], [currentPackage, draftBlueprint, warnings, draftSourceText]);

  const openWorkshop = (target?: ReExtractionTarget) => {
    if (busy || savingDraft || guideBusy) return;
    const pending = hasPendingSource(workspace) ? workspace : !target ? suspendedSource.current : undefined;
    if (pending && hasPendingSource(pending)) {
      if (pending !== workspace) previousWorkspace.current = workspace;
      persistWorkspace(workspace);
      activeWorkspace = pending;
      pending.workshopOpen = true;
      pending.activeStep = "source";
      if (target) pending.reExtractionTarget = target;
      persistWorkspace(pending);
      setJump(undefined);
      setUnavailable(undefined);
      setSourceNotice(undefined);
      notifyWorkspace();
      return;
    }
    // 新导入使用独立工作区。重提取锁定基线，只把新原文写入暂存区，不覆盖正在审阅的旧稿。
    previousWorkspace.current = workspace;
    persistWorkspace(workspace);
    const next = target && !draftDirty && !sectionDirty ? workspace : createWorkspace();
    if (target && next !== workspace) {
      // 重跑使用独立工作区，已修改或尚未应用的分区草稿仍能从原工作区继续。
      next.draft = draft;
      next.draftSourceText = draftSourceText;
      next.checkpoint.baseRevision = target.baseRevision;
      next.selectedModuleId = target.moduleId;
      next.selectedRevision = target.baseRevision;
    }
    if (target) next.priorSource = { sourceName, sourceText, sourcePath, sourceFile, pdfPageSelection, pdfVisualPages,
      reExtractionTarget: workspace.reExtractionTarget };
    Object.assign(next, {
      workshopOpen: true, reExtractionTarget: target, activeStep: "source",
      generateGuide: true, enableAiAdjudication: true, workflowError: undefined,
      sourceName: "新模组.md", sourceText: "", sourceFile: undefined, sourcePath: undefined, sourcePdf: undefined,
      sourcePending: false, pdfPageSelection: "", pdfVisualPages: [], parserNotice: undefined, progress: [],
    } satisfies Partial<ModuleWorkspaceState>);
    activeWorkspace = next;
    persistWorkspace(next);
    setUnavailable(undefined);
    setSourceNotice(undefined);
    setJump(undefined);
    notifyWorkspace();
  };

  const discardReExtraction = () => {
    // 取消重提取时恢复上一份原文和版本基线，避免把新文件附到旧稿上。
    Object.assign(workspace, workspace.priorSource ?? {
      sourceText: draftSourceText, sourceName: "新模组.md", sourceFile: undefined, sourcePath: undefined,
      pdfPageSelection: "", pdfVisualPages: [], reExtractionTarget: undefined,
    }, {
      priorSource: undefined, sourcePending: false, activeStep: "review", workflowError: undefined,
      candidateSourceText: undefined, candidateWarnings: undefined, reparseCandidate: null,
    } satisfies Partial<ModuleWorkspaceState>);
    persistWorkspace(workspace);
    notifyWorkspace();
  };

  const closeWorkshop = () => {
    workspace.workshopOpen = false;
    // 返回只切换界面。保留待解析文本、文件路径、名称和模式，不能走“放弃候选”的清理路径。
    if (hasPendingSource(workspace)) {
      if (workspace.draft || editingJson) {
        workspace.activeStep = "review";
        persistWorkspace(workspace);
        notifyWorkspace();
        return;
      }
      suspendedSource.current = workspace;
    } else if (workspace.draft || editingJson) return discardReExtraction();
    persistWorkspace(workspace);
    if (previousWorkspace.current) {
      activeWorkspace = previousWorkspace.current;
      persistWorkspace(activeWorkspace);
    } else if (modules[0]) {
      void openModule(modules[0]);
    }
    notifyWorkspace();
  };


  useEffect(() => {
    let cancelled = false;
    void getRepository()
      .then((repository) => repository.getModuleDraft(ACTIVE_MODULE_DRAFT_ID))
      .then((stored) => {
        if (!cancelled) {
          if (stored) {
            try { workspaceStorage().importLegacyDraft(stored); }
            catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
          }
          setRecoveryDraft(stored);
        }
      })
      .catch((cause) => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (!cancelled) setRecoveryChecked(true);
      });
    return () => { cancelled = true; };
  }, []);

  // Switching views suspends this workspace. Its checkpoint and in-memory job
  // are kept independently, so navigation never asks to discard the draft.
  const confirmReplaceDraft = useCallback((_nextAction: string) => !savingDraft && !guideBusy, [savingDraft, guideBusy]);

  const persistDraftRecovery = useCallback((value: StoredModuleDraft) => {
    const generation = draftRecoveryGenerationRef.current;
    const write = draftRecoveryWriteRef.current.then(async () => {
      if (generation !== draftRecoveryGenerationRef.current) return;
      const repository = await getRepository();
      if (generation !== draftRecoveryGenerationRef.current) return;
      const existing = await repository.getModuleDraft(ACTIVE_MODULE_DRAFT_ID);
      // A suspended workspace or an unrestored legacy draft still owns its
      // recovery copy. New workspaces have their own independent checkpoints.
      if (recoveryDraftRef.current || (existing && existing.package.moduleId !== value.package.moduleId)) return;
      await repository.saveModuleDraft(value);
    });
    // Keep later saves usable after a failed write, but let the caller report it.
    draftRecoveryWriteRef.current = write.catch(() => undefined);
    return write;
  }, []);

  const invalidateDraftRecovery = useCallback(async (ownerModuleId?: string) => {
    const generation = ++draftRecoveryGenerationRef.current;
    // A save already in progress must settle before deletion. Queued snapshots
    // from the previous generation are skipped, so they cannot revive a draft.
    const remove = draftRecoveryWriteRef.current.then(async () => {
      const repository = await getRepository();
      if (ownerModuleId && (await repository.getModuleDraft(ACTIVE_MODULE_DRAFT_ID))?.package.moduleId !== ownerModuleId) return;
      await repository.deleteModuleDraft(ACTIVE_MODULE_DRAFT_ID);
    });
    draftRecoveryWriteRef.current = remove.catch(() => undefined);
    await remove;
    if (generation === draftRecoveryGenerationRef.current) {
      setRecoveryDraft(undefined);
      setDraftRecoveryNotice(undefined);
    }
  }, []);

  const refreshLibrary = useCallback(async () => {
    const repository = await getRepository();
    const latest = await repository.listModules();
    setModules(latest.map((item) => item.package));
    return latest;
  }, [setModules]);

  const showStoredModule = useCallback((stored: StoredModule, exact = false) => {
    persistWorkspace(workspace);
    let restored: ModuleWorkspaceState | undefined;
    const storedDraft = stored.package;
    try {
      const candidate = workspaceStorage().getActive(stored.package.moduleId);
      // 房间再次进入同一版可复用干净副本，未保存的编辑另存保留，不能当成桌上的正式版。
      if (candidate?.baseRevision === stored.package.revision) {
        const cached = workspaceMemory.get(moduleWorkspaceKey(candidate)) ?? createWorkspace(candidate);
        // 持久化失败时，内存和磁盘可能不同。核验最终会展示的那份内容。
        if (!exact || (!cached.draftDirty && !cached.sourcePending && !cached.workshopOpen && !cached.reparseCandidate
          && !Object.keys(cached.sectionDrafts).length && cached.invalidLegacyJson === undefined)) restored = cached;
      }
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    const next = restored ?? createWorkspace();
    // 进入房间固定版本时总是重取权威对象，同号同版并不保证本机缓存相同。
    if (!restored || exact || (!restored.draftDirty && !restored.sourcePending && !restored.reparseCandidate)) {
      Object.assign(next, { draft: storedDraft, draftSourceText: stored.sourceText,
        selectedModuleId: stored.package.moduleId, selectedRevision: stored.package.revision,
        workspaceMode: Object.keys(next.sectionDrafts).length ? "json" : "browse", activeStep: "saved",
        warnings: exact ? [] : next.warnings });
      next.checkpoint.baseRevision = stored.package.revision;
    }
    next.workshopOpen = false;
    if (exact) next.workspaceMode = "browse";
    if (exact && sessionV2 && !sessionV2.isHost) {
      setVerifiedDraft({ session: sessionV2, draft: next.draft, source: next.draftSourceText });
    }
    setUnavailable(undefined);
    setJump(undefined);
    setPdfWorkspace(exact && getModuleOriginalSource(storedDraft) ? next : undefined);
    workspaceMemory.set(moduleWorkspaceKey(next.checkpoint), next);
    activeWorkspace = next;
    persistWorkspace(next);
    setLibraryLookup(undefined);
    notifyWorkspace();
    setError(undefined);
    return next;
  }, [workspace, sessionV2]);

  // 同编号、同版本也不能证明本机副本与房主相同。远端查阅本桌时只接受房主确认的那一版。
  const readActiveKeeperModule = useCallback(async (moduleId: string, revision: number) => {
    if (!sessionV2 || sessionV2.isHost) return undefined;
    const before = sessionV2.world;
    if (before.activeModule?.moduleId !== moduleId || before.activeModule.revision !== revision) return undefined;
    if (!sessionCanUseHumanKeeperWorkbench(sessionV2, before)) throw new Error("仅本桌 KP 可以查看主持资料。");
    const stored = await sessionV2.getKeeperModule();
    const after = sessionV2.world;
    if (!sessionCanUseHumanKeeperWorkbench(sessionV2, after) || after.activeModule?.moduleId !== moduleId || after.activeModule.revision !== revision
      || stored?.package.moduleId !== moduleId || stored.package.revision !== revision) {
      throw new Error("房主未提供当前版本，或本桌已切换模组。");
    }
    return stored;
  }, [sessionV2]);

  // 桌内入口不能回退至最近查看的模组。
  useEffect(() => {
    if (!roomTarget) return;
    let cancelled = false;
    const { moduleId, revision, title } = roomTarget;
    const load = async () => {
      const remote = await readActiveKeeperModule(moduleId, revision);
      const stored = remote ?? (!sessionV2 || sessionV2.isHost ? await (await getRepository()).getModule(moduleId, revision) : undefined);
      if (!stored || stored.package.moduleId !== moduleId || stored.package.revision !== revision) {
        throw new Error("本机和当前房间都未提供该版本。");
      }
      if (!cancelled) {
        if (navigationTarget) useAppStore.setState({ keeperPreparationTarget: undefined });
        showStoredModule(stored, true);
      }
    };
    void load().catch(cause => {
      if (!cancelled) setUnavailable(`《${title}》第 ${revision} 版暂不可用。${cause instanceof Error ? cause.message : String(cause)}`);
    }).finally(() => {
      if (!cancelled && useAppStore.getState().keeperPreparationTarget === roomTarget) {
        useAppStore.setState({ keeperPreparationTarget: undefined });
      }
    });
    return () => { cancelled = true; };
  }, [roomTarget, navigationTarget, sessionV2, readActiveKeeperModule, showStoredModule]);

  useEffect(() => {
    if (unavailable || roomTarget || !selectedModuleId || !selectedRevision || draftDirty) return;
    void getRepository().then((repository) => repository.setSetting(
      LAST_OPENED_MODULE_SETTING,
      JSON.stringify({ moduleId: selectedModuleId, revision: selectedRevision }),
    )).catch(() => undefined);
  }, [unavailable, roomTarget, draftDirty, selectedModuleId, selectedRevision]);

  const clearSelectedModule = () => {
    // 不让已删除修订的 lastValidPackage 在空工作区或下次启动时重新出现。
    activeWorkspace = createWorkspace();
    persistWorkspace(activeWorkspace);
    setJump(undefined);
    setLibraryLookup(undefined);
    notifyWorkspace();
  };

  const openModule = useCallback(async (modulePackage: ModulePackageV1, entityId?: string) => {
    if (!confirmReplaceDraft("打开其他备团资料")) return;
    try {
      const repository = await getRepository();
      const authoritative = await readActiveKeeperModule(modulePackage.moduleId, modulePackage.revision);
      const stored = authoritative ?? await repository.getModule(modulePackage.moduleId, modulePackage.revision)
        ?? { package: modulePackage, sourceText: "" };
      const opened = showStoredModule(stored, Boolean(authoritative));
      if (getModuleOriginalSource(stored.package)) setPdfWorkspace(opened);
      if (entityId) setLibraryLookup({ moduleId: modulePackage.moduleId, revision: modulePackage.revision, entityId, sequence: performance.now() });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [confirmReplaceDraft, readActiveKeeperModule, showStoredModule]);

  useEffect(() => {
    let cancelled = false;
    void getRepository().then(async (repository) => {
      // 一次读取书架历史，避免每张封套各查一次整库。
      const history: Record<string, StoredModule[]> = Object.create(null);
      if (modules.length) {
        for (const item of await repository.listModules({ latestOnly: false })) {
          (history[item.package.moduleId] ??= []).push(item);
        }
      }
      if (!cancelled) setModuleHistories(history);
    }).catch((cause) => {
      if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
    });
    return () => { cancelled = true; };
  }, [modules]);

  useEffect(() => { unsavedWorkRef.current = hasUnsavedWork; }, [hasUnsavedWork]);
  useEffect(() => {
    const preventAccidentalClose = (event: BeforeUnloadEvent) => {
      if (!unsavedWorkRef.current) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", preventAccidentalClose);
    return () => { window.removeEventListener("beforeunload", preventAccidentalClose); };
  }, []);
  useEffect(() => () => { guideTaskRef.current?.abort(); }, []);

  useEffect(() => {
    if (roomTarget || unavailable || workshop || editingJson || !recoveryChecked || recoveryDraft || selectedModuleId || draft || modules.length === 0) return;
    let cancelled = false;
    void getRepository().then(async (repository) => {
      let reference = pendingRoomModule;
      const { shelfBacked, moduleId, baseRevision } = workspace.checkpoint;
      if (!reference && shelfBacked && moduleId && baseRevision) {
        // 只能将小节草稿还原到它原来的版本，不能跟随书架最新版本移动。
        const stored = await repository.getModule(moduleId, baseRevision);
        if (cancelled) return;
        if (!stored) {
          setUnavailable(`找不到备团草稿使用的第 ${baseRevision} 版，请从备份恢复。草稿仍保留在本机。`);
          return;
        }
        const authoritative = await readActiveKeeperModule(moduleId, baseRevision);
        if (!cancelled) showStoredModule(authoritative ?? stored, Boolean(authoritative));
        return;
      }
      if (!reference) {
        try {
          const remembered = JSON.parse(await repository.getSetting(LAST_OPENED_MODULE_SETTING) ?? "null");
          if (remembered && typeof remembered.moduleId === "string") {
            const latest = modules.find((item) => item.moduleId === remembered.moduleId);
            if (latest) reference = { ...latest.metadata, moduleId: latest.moduleId,
              revision: Number.isInteger(remembered.revision) && remembered.revision > 0 ? remembered.revision : latest.revision };
          }
        } catch { /* An old or invalid preference must not block the library. */ }
      }
      const stored = reference
        ? await repository.getModule(reference.moduleId, reference.revision)
          ?? await repository.getModule(reference.moduleId)
        : undefined;
      const fallback = modules[0]!;
      const next = stored ?? await repository.getModule(fallback.moduleId, fallback.revision)
        ?? { package: fallback, sourceText: "" };
      if (cancelled) return;
      const authoritative = await readActiveKeeperModule(next.package.moduleId, next.package.revision);
      if (!cancelled) showStoredModule(authoritative ?? next, Boolean(authoritative));
    }).catch((cause) => {
      if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
    });
    return () => { cancelled = true; };
  }, [draft, editingJson, modules, pendingRoomModule, recoveryChecked, recoveryDraft, selectedModuleId, readActiveKeeperModule, showStoredModule, roomTarget, unavailable, workshop]);

  useEffect(() => {
    if (!recoveryChecked || !draftDirty || !draft || savingDraft || guideBusy) return;
    if (recoveryDraft) {
      // The single recovery slot still holds an unrestored draft. Overwriting
      // it here would silently destroy the keeper's only copy, so keep it and
      // say plainly that the current edits have no recovery point yet.
      setDraftRecoveryNotice("还有一份旧草稿等待处理。当前修改暂时无法单独备份，请尽快手动保存。");
      return;
    }
    const modulePackage = draft;
    const recoveryGeneration = draftRecoveryGenerationRef.current;
    const timer = globalThis.setTimeout(() => {
      if (recoveryGeneration !== draftRecoveryGenerationRef.current) return;
      void persistDraftRecovery({
          draftId: ACTIVE_MODULE_DRAFT_ID,
          package: modulePackage,
          sourceText: draftSourceText,
          sourceName,
          warnings,
          updatedAt: new Date().toISOString(),
        })
        .then(() => {
          if (recoveryGeneration === draftRecoveryGenerationRef.current) {
            setDraftRecoveryNotice("草稿已自动保存。");
          }
        })
        .catch(() => {
          if (recoveryGeneration === draftRecoveryGenerationRef.current) {
            setDraftRecoveryNotice("草稿暂时没有自动保存，请尽快手动保存。");
          }
        });
    }, 500);
    return () => globalThis.clearTimeout(timer);
  }, [draftDirty, draftSourceText, isMockDraft, draft, savingDraft, guideBusy, persistDraftRecovery, recoveryChecked, recoveryDraft, sourceName, warnings]);

  const restoreRecoveryDraft = () => {
    if (!recoveryDraft) return;
    persistWorkspace(workspace);
    const restored = workspaceStorage().importLegacyDraft(recoveryDraft);
    const next = workspaceMemory.get(moduleWorkspaceKey(restored)) ?? createWorkspace(restored);
    activeWorkspace = next;
    workspaceMemory.set(moduleWorkspaceKey(restored), next);
    // Restore into the selected workspace without touching the repository slot.
    Object.assign(next, { workshopOpen: false, draftDirty: true, draftOrigin: "parsed", activeStep: "review", workspaceMode: "browse" });
    setUnavailable(undefined);
    persistWorkspace(next);
    notifyWorkspace();
    setRecoveryDraft(undefined);
    setDraftRecoveryNotice("已恢复上次的草稿。确认保存后会加入模组书架。");
  };

  const discardRecoveryDraft = async () => {
    try {
      await invalidateDraftRecovery();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  useEffect(() => {
    if (workshop || unavailable || roomTarget || !selectedModuleId) return;
    const frame = window.requestAnimationFrame(() => {
      const workspace = workspaceRef.current;
      if (workspace && typeof workspace.scrollIntoView === "function") workspace.scrollIntoView({ block: "start" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [workshop, unavailable, roomTarget, selectedModuleId, selectedRevision]);

  // The picker and both browser/native drops share validation and only commit
  // after reading succeeds, so a rejected file never destroys existing input.
  const receiveSources = async (sources: readonly (File | string)[]) => {
    setSourceDragOver(false);
    sourceDragDepthRef.current = 0;
    if (!sources.length) return;
    if (busy || parsing || guideBusy || savingDraft || sourceLoadingRef.current) {
      setWorkflowError({ step: "source", message: "正在处理模组，请等当前操作完成后再放入原文。" });
      return;
    }
    if (sources.length !== 1) {
      setWorkflowError({ step: "source", message: "一次只能放入一个模组原文文件，请重新选择或拖入单个文件。" });
      return;
    }
    sourceLoadingRef.current = true;
    setSourceLoading(true);
    try {
      const source = sources[0]!;
      const name = typeof source === "string" ? source.split(/[\\/]/).at(-1) ?? "module" : source.name;
      if (!/\.(txt|md|markdown|docx|pdf|zip)$/i.test(name)) {
        throw new Error("仅支持 TXT、Markdown、DOCX、PDF 或安全 ZIP");
      }
      const info = typeof source === "string"
        ? await invoke<{ path: string; size: number; text?: string }>("inspect_selected_module_source", { path: source })
        : source;
      const maximum = /\.pdf$/i.test(name) ? 200 * 1024 * 1024 : 100 * 1024 * 1024;
      if (info.size < 1 || info.size > maximum) throw new Error(`请检查文件是否为空，大小不能超过 ${maximum / 1024 / 1024} MiB。`);
      if (!confirmReplaceDraft("放入新的原文")) return;
      const text = /\.(txt|md|markdown)$/i.test(name)
        ? "path" in info ? info.text ?? "" : decodeBrowserModuleSource(new Uint8Array(await info.arrayBuffer()))
        : "";
      workspace.sourcePdf = undefined;
      setPdfVisualPages([]);
      setPdfPageSelection("");
      setSourceName(name);
      setSourceText(text);
      setSourceFile(typeof source === "string" ? undefined : source);
      setSourcePath(!/\.(txt|md|markdown)$/i.test(name) && "path" in info ? info.path : undefined);
      setSourcePending(true);
      setSourceNotice(`已选择：${name}${/\.pdf$/i.test(name)
        ? "。整理成功后，原版 PDF 会随模组保存。" : "。原文件只在本次整理中使用，整理后的文字会随模组保存。"}`);
      setWorkflowError(undefined);
    } catch (cause) {
      setWorkflowError({ step: "source", message: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      sourceLoadingRef.current = false;
      setSourceLoading(false);
    }
  };

  const chooseSource = async () => {
    if (!window.__TAURI_INTERNALS__) {
      browserSourceRef.current?.click();
      return;
    }
    try {
      const path = await selectModuleSource();
      if (path) await receiveSources([path]);
    } catch (cause) {
      setWorkflowError({ step: "source", message: cause instanceof Error ? cause.message : String(cause) });
    }
  };

  const chooseBrowserSource = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = "";
    void receiveSources(files);
  };

  useNativeModuleSourceDrop(sourceDropRef, (paths) => void receiveSources(paths), setSourceDragOver, (message) => setWorkflowError({ step: "source", message }));

  useEffect(() => {
    // Dropping a file outside the input must not navigate away from the KP's work.
    const preventFileNavigation = (event: DragEvent) => {
      if (!hasDraggedFiles(event.dataTransfer)) return;
      event.preventDefault();
      if (event.type === "drop") {
        setSourceDragOver(false);
        sourceDragDepthRef.current = 0;
      }
    };
    window.addEventListener("dragover", preventFileNavigation);
    window.addEventListener("drop", preventFileNavigation);
    return () => {
      window.removeEventListener("dragover", preventFileNavigation);
      window.removeEventListener("drop", preventFileNavigation);
    };
  }, []);

  const inspectPdfPages = async () => {
    if (parserProvider !== "codex" || activeParseTaskRef.current || savingDraft) return;
    if (!localAiAvailable) {
      setWorkflowError({ step: "source", message: "当前网页无法预览 PDF 页面。请使用桌面应用，或粘贴模组正文。" });
      return;
    }
    const pdfSource = sourcePath ?? sourceFile;
    if (!pdfSource || !/\.pdf$/i.test(typeof pdfSource === "string" ? pdfSource : pdfSource.name)) return;
    const pageNumbers = pdfSelectedPages;
    if (!pageNumbers?.length) {
      return setWorkflowError({ step: "source", message: "请输入 1–4 个有效页码，用逗号分隔" });
    }
    const task: ActiveParseTask = { id: Date.now(), controller: new AbortController(), stopped: false };
    workspace.progressStartedAt = task.id;
    setProgress([]);
    activeParseTaskRef.current = task;
    setBusy(true); setParsing(true); setPreparationStage("parse"); setWorkflowError(undefined);
    try {
      const pages = await renderPdfPages(pdfSource, pageNumbers, task.controller.signal);
      if (!task.stopped) setPdfVisualPages(pages);
    }
    catch (cause) { if (!task.stopped) setWorkflowError({ step: "source", message: cause instanceof Error ? cause.message : String(cause) }); }
    finally {
      if (activeParseTaskRef.current === task) {
        activeParseTaskRef.current = undefined;
        setBusy(false); setParsing(false); setParseStopping(false);
        if (task.stopped) setParserNotice("已停止本次整理；原文、已选页和当前草稿仍保留在这里。");
      }
    }
  };

  const openParserSettings = () => {
    persistWorkspace(workspace);
    setActiveView("settings");
  };

  const switchParserProvider = async () => {
    if (!canSwitchParserProvider) return;
    try {
      const repository = await getRepository();
      await repository.setSetting("moduleParserProvider", alternateParserProvider);
      setParserProvider(alternateParserProvider);
      setWorkflowError(undefined);
      setProgress([]);
      setParserNotice(
        `已改用 ${alternateParserProvider === "codex" ? "Codex" : "DeepSeek"}；原文和已选页仍保留，请点击“开始整理模组”重试。`,
      );
    } catch (cause) {
      setWorkflowError({ step: "parse", message: cause instanceof Error ? cause.message : String(cause) });
    }
  };

  // 解析中止不建版本。提取完成先用启动时冻结的基线入库，再把可中止的主持参考作为下一次提交。
  const acceptExtraction = async (pkg: ModulePackageV1, normalizedText: string, notices: string[],
    mock: boolean, withGuide: boolean, task: ActiveParseTask, originalSource?: ModuleOriginalSource) => {
    if (task.stopped || activeParseTaskRef.current !== task) return;
    const target = workspace.reExtractionTarget;
    const base = target?.baseRevision ?? 0;
    const extracted = revisionForSave(pkg, base, target?.moduleId, workspace.draft?.metadata.createdAt);
    setShelfOpen(false);
    Object.assign(workspace, {
      workshopOpen: false, draft: extracted, draftSourceText: normalizedText, draftDirty: true,
      draftOrigin: mock ? "mock" : "parsed", selectedModuleId: extracted.moduleId, selectedRevision: extracted.revision,
      sourcePending: false, workspaceMode: "browse", activeStep: "review", guideNoteDrafts: {}, sectionDrafts: {},
      warnings: notices, reparseCandidate: null, candidateSourceText: undefined, candidateWarnings: undefined,
      parserNotice: undefined, guideError: undefined, priorSource: undefined, pendingPdf: originalSource,
      invalidLegacyJson: undefined, sourcePdf: undefined, conflictRevision: undefined,
    } satisfies Partial<ModuleWorkspaceState>);
    workspace.checkpoint.baseRevision = base;
    task.hasParsedResult = true;
    const saved = await saveDraft(base);
    if (!saved || task.stopped || task.controller.signal.aborted) return;
    if (withGuide && !mock) await generateKeeperReference(saved, normalizedText, notices, task.controller);
  };

  // 书架按钮读取卡片对应的确切修订，旧稿和其他模组的待解析文件都不参与本次重跑。
  const rerunStored = async (pkg: ModulePackageV1) => {
    if (workspace.busy || workspace.savingDraft || workspace.guideBusy || sourceLoadingRef.current) return;
    sourceLoadingRef.current = true;
    setSourceLoading(true);
    try {
      const repository = await getRepository();
      const stored = await repository.getModule(pkg.moduleId, pkg.revision);
      if (!stored) throw new Error("书架上找不到这一版，请重新打开模组。");
      const declaredPdf = getModuleOriginalSource(stored.package);
      const loadedPdf = declaredPdf ? await repository.loadModuleOriginalSource(pkg.moduleId, pkg.revision) : undefined;
      if (declaredPdf && !loadedPdf) throw new Error("找不到这一版绑定的 PDF 原件。");
      // 先核对实际字节与这一版声明的摘要、长度，损坏原件不能进入新版本。
      const pdf = declaredPdf && loadedPdf ? await checkedOriginalRead(declaredPdf, loadedPdf.bytes) : undefined;
      if (!pdf && !stored.sourceText.trim()) throw new Error("这版没有可用的原文，请选择原文件。");
      if (activeWorkspace !== workspace) return;
      persistWorkspace(workspace);
      previousWorkspace.current = workspace;
      const next = createWorkspace();
      next.checkpoint.baseRevision = pkg.revision;
      // 网页桥接受 File。原生解析只接受已授权的路径或文本，直接复用本版规范原文并保留 PDF 原件。
      const useFile = pdf && !window.__TAURI_INTERNALS__ && parserProvider === "codex";
      const text = pdf && !useFile && !stored.sourceText.trim() ? await textFromShelfPdf(pdf.bytes) : stored.sourceText;
      if (activeWorkspace !== workspace) return;
      Object.assign(next, {
        draft: stored.package, draftSourceText: stored.sourceText, workshopOpen: true, sourcePending: true,
        selectedModuleId: pkg.moduleId, selectedRevision: pkg.revision, autoRun: true,
        reExtractionTarget: { moduleId: pkg.moduleId, baseRevision: pkg.revision },
        sourceName: pdf?.fileName ?? pkg.sourceDocuments[0]?.name ?? `${pkg.metadata.title}.md`,
        sourceFile: useFile ? new File([new Uint8Array(pdf.bytes)], pdf.fileName, { type: pdf.mimeType }) : undefined,
        sourcePdf: pdf, sourceText: useFile ? "" : text,
      } satisfies Partial<ModuleWorkspaceState>);
      activeWorkspace = next;
      setJump(undefined);
      setSourceNotice(undefined);
      setUnavailable(undefined);
      persistWorkspace(next);
      notifyWorkspace();
    } catch {
      setError("没能读取这一版的原文。请检查书架中的备份，或重新选择原文件。");
    } finally {
      sourceLoadingRef.current = false;
      setSourceLoading(false);
    }
  };

  const adoptCandidate = async () => {
    if (!reparseCandidate || activeParseTaskRef.current || savingDraft || guideBusy) return;
    const task = { id: Date.now(), controller: new AbortController(), stopped: false };
    activeParseTaskRef.current = task;
    setBusy(true);
    try {
      await acceptExtraction(reparseCandidate, workspace.candidateSourceText ?? sourceText, workspace.candidateWarnings ?? [],
        workspace.candidateMock === true, workspace.candidateGuide !== false, task);
    } finally {
      if (activeParseTaskRef.current === task) {
        activeParseTaskRef.current = undefined;
        setBusy(false);
        setParseStopping(false);
      }
    }
  };

  const runParser = async (mock = false) => {
    if (activeParseTaskRef.current || guideTaskRef.current || sourceLoadingRef.current) return;
    if (!mock && !localAiAvailable) {
      return setWorkflowError({ step: "parse", message: "当前网页不能用 AI 整理原文。可以导入已整理的模组包，或使用桌面应用。" });
    }
    if (!sourceText.trim() && !sourcePath && !sourceFile) {
      return setWorkflowError({ step: "source", message: "请粘贴文字或选择模组文件" });
    }
    const usePdfVisualPages = !mock && hasPdfSource && parserProvider === "codex";
    if (usePdfVisualPages && !pdfSelectedPages) {
      return setWorkflowError({ step: "source", message: "请输入 1–4 个有效页码，用逗号分隔；留空则自动识别。" });
    }
    if (savingDraft) return;
    // 解析启动时冻结选项及目标。即使之后切换工作区，候选仍属于这一版。
    const options = { generateGuide, enableAiAdjudication };
    const task: ActiveParseTask = {
      id: Date.now(),
      controller: new AbortController(),
      stopped: false,
    };
    workspace.progressStartedAt = task.id;
    activeParseTaskRef.current = task;
    setBusy(true); setParsing(true); setParseStopping(false); setParserNotice(undefined); setWorkflowError(undefined); setProgress([]); setGuideError(undefined);
    setPreparationStage("parse");
    try {
      // 只在内存暂存 PDF。保存接口验证摘要并绑定修订，二进制不写入 JSON 草稿或房间。
      const originalSource = workspace.sourcePdf ?? (hasPdfSource ? {
        fileName: sourceFile?.name ?? sourcePath!.split(/[\\/]/).at(-1)!,
        mimeType: "application/pdf" as const,
        bytes: sourceFile ? new Uint8Array(await sourceFile.arrayBuffer()) : await readSelectedPdf(sourcePath!),
      } : undefined);
      if (task.stopped || activeParseTaskRef.current !== task) return;
      const messages = await parseModule(
        {
          // The browser bridge accepts exactly one source. Use the original
          // bytes unless the keeper edited the preview or requested a mock.
          sourceText: !mock && sourceFile ? undefined : sourceText || undefined,
          sourcePath,
          sourceFile,
          sourceName,
          provider: parserProvider,
          model,
          pdfVisualPageNumbers: usePdfVisualPages && pdfSelectedPages?.length ? pdfSelectedPages : undefined,
          enableAiAdjudication: options.enableAiAdjudication,
          mock,
        },
        (update) => {
          if (activeParseTaskRef.current === task && !task.stopped) {
            setProgress((current) => mergeProgress(current, update));
          }
        },
        task.controller.signal,
      );
      if (activeParseTaskRef.current !== task) return;
      if (task.stopped || task.controller.signal.aborted) {
        setProgress([]);
        setParserNotice("已停止本次整理；没有生成或保存新草稿，已选择的原文仍保留在这里。");
        return;
      }
      const updates = messages.filter((message): message is ParserProgress => message.type === "progress");
      const failure = messages.find((message): message is ParserError => message.type === "error");
      const result = messages.find((message): message is ParserResult => message.type === "result");
      setProgress(current => current.length ? current : updates.reduce(mergeProgress, [] as ParserProgress[]));
      if (failure) throw new Error(describeParserFailure(failure));
      if (!result) throw new Error("没有生成可用的备团资料。");
      const sourceAttachments = (result.sourceAttachments ?? []).filter((attachment) => (
        attachment.kind === "image"
          && /^[a-f0-9]{64}$/iu.test(attachment.sha256)
          && Number.isInteger(attachment.byteLength) && attachment.byteLength > 0
          && Number.isInteger(attachment.width) && attachment.width > 0
          && Number.isInteger(attachment.height) && attachment.height > 0
          && /^image\/(?:png|jpeg|webp|gif)$/u.test(attachment.mediaType)
      ));
      let moduleWithVisualSelection = asModulePackageV1View({
        ...(extractModuleV2Blueprint(result.module) ?? result.module),
        extensions: {
          ...result.module.extensions,
          ...(result.visualPages?.length ? { "org.coc-room.pdf-visual-selection.v1": {
            status: "visually_parsed",
            pages: result.visualPages.map(({ pageNumber, sha256, byteLength, width, height }) => ({ pageNumber, sha256, byteLength, width, height })),
          } } : {}),
          ...(sourceAttachments.length ? { [SOURCE_ATTACHMENTS_NAMESPACE]: {
            status: "detected_not_imported",
            items: sourceAttachments,
          } } : {}),
        },
      });
      const normalizedText = result.normalizedText ?? sourceText;
      if (!mock && workspace.sourcePdf && !sourceFile && !sourcePath) {
        moduleWithVisualSelection = await bindReparsedPdfSource(moduleWithVisualSelection, normalizedText, workspace.sourcePdf);
      }
      await acceptExtraction(moduleWithVisualSelection, normalizedText, result.warnings ?? [], mock, options.generateGuide, task, originalSource);
    } catch (cause) {
      if (activeParseTaskRef.current !== task) return;
      if (task.stopped || task.controller.signal.aborted) {
        setProgress([]);
        setWorkflowError(undefined);
        setParserNotice(task.hasParsedResult
          ? "已停止主持引导；提取完成的资料和原文仍保留在这里。"
          : "已停止本次整理；没有生成或保存新草稿，已选择的原文仍保留在这里。");
      } else {
        setWorkflowError({ step: "parse", message: cause instanceof Error ? cause.message : String(cause) });
      }
    } finally {
      if (activeParseTaskRef.current === task) {
        if (task.stopped && task.hasParsedResult) setParserNotice("已停止主持引导；提取完成的资料和原文仍保留在这里。");
        activeParseTaskRef.current = undefined;
        setBusy(false);
        setParsing(false);
        setParseStopping(false);
      }
    }
  };
  useEffect(() => {
    if (!workspace.autoRun || !localAiAvailable) return;
    workspace.autoRun = false;
    void runParser();
  }, [workspace, localAiAvailable]);

  const generateKeeperReference = async (modulePackage: ModulePackageV1, text: string, notices: string[], automatic?: AbortController) => {
    const controller = automatic ?? new AbortController();
    if (!automatic) guideTaskRef.current = controller;
    const commitOnComplete = !workspace.draftDirty && !Object.keys(workspace.sectionDrafts).length;
    workspace.progressStartedAt = Date.now();
    setProgress([]);
    setGuideBusy(true);
    setGuideError(undefined);
    let expectedDraft = workspace.draft;
    const saveRecovery = (pkg: ModulePackageV1) => persistDraftRecovery({
      draftId: ACTIVE_MODULE_DRAFT_ID, package: pkg, sourceText: text, sourceName,
      warnings: notices, updatedAt: new Date().toISOString(),
    });
    try {
      if (controller.signal.aborted) throw new Error("主持引导已停止");
      const guide = await prepareKeeperGuide({ modulePackage, sourceText: text, provider: parserProvider, model, signal: controller.signal,
        onProgress: progress => {
          if (controller.signal.aborted) return;
          const update: ParserProgress = { ...progress, type: "progress", stage: "guide", message: progress.stageLabel };
          setProgress(current => mergeProgress(current, update));
        },
        onPartial: async (keeperGuide) => {
          if (controller.signal.aborted) throw new Error("主持引导已停止");
          // 启动标记没有可恢复的内容，中止时仍可直接使用书架上的正式版。
          if (keeperGuide.workflow?.stage === "extract" && !keeperGuide.workflow.evidence) return;
          if (workspace.draft !== expectedDraft) throw new Error("资料在生成期间已改变，请基于当前内容继续整理；你的修改没有被覆盖。");
          const prepared = withModuleDraftKeeperGuide(modulePackage, keeperGuide);
          expectedDraft = prepared;
          updateDraft(prepared);
          await saveRecovery(prepared);
        },
      });
      if (controller.signal.aborted || workspace.draft !== expectedDraft) throw new Error();
      if (expectedDraft?.keeperGuide !== guide) updateDraft(withModuleDraftKeeperGuide(modulePackage, guide));
      if (commitOnComplete) await saveDraft(modulePackage.revision);
    } catch {
      setGuideError(controller.signal.aborted
        ? "主持参考已停止。已完成的资料仍保留，可以稍后继续。"
        : "主持参考尚未完成。已整理的资料仍可保存使用，也可以先查看场景、人物和线索。");
    } finally {
      if (guideTaskRef.current === controller) guideTaskRef.current = undefined;
      setGuideBusy(false);
    }
  };

  const stopParser = () => {
    const task = activeParseTaskRef.current;
    if (!task || task.stopped) return;
    task.stopped = true;
    setParseStopping(true);
    setWorkflowError(undefined);
    setParserNotice("正在停止整理……");
    task.controller.abort();
    // On desktop the parse runs in a native sidecar that ignores the fetch
    // signal; ask the backend to terminate it. Even if that request fails,
    // this task is already marked stopped, so its late result is discarded.
    if (!task.hasParsedResult && window.__TAURI_INTERNALS__) void invoke("cancel_module_parse").catch(() => undefined);
  };

  // 正式保存和导入备份共用升级提示。只绑定保存开始时的桌面版本，不自动覆盖桌上的新决定。
  const offerRoomUpgrade = (pkg: ModulePackageV1, base: typeof activeRoomModule) => {
    const state = useAppStore.getState();
    const mounted = sessionV2?.world.activeModule;
    if (sessionCanUseHumanKeeperWorkbench(sessionV2) && state.connectionPhase === "live" && currentRoom
      && state.currentRoom?.id === currentRoom.id && mounted?.moduleId === pkg.moduleId
      && base?.moduleId === mounted.moduleId && base.revision === mounted.revision && pkg.revision > mounted.revision) {
      state.setRoomModuleUpgrade({ roomId: currentRoom.id, baseRevision: mounted.revision,
        selection: { moduleId: pkg.moduleId, revision: pkg.revision, title: pkg.metadata.title } });
    }
  };

  const clearDeletedSelection = (moduleId: string, revision?: number) => {
    const state = useAppStore.getState();
    const matches = (selection?: { moduleId: string; revision: number }) =>
      selection?.moduleId === moduleId && (revision === undefined || selection.revision === revision);
    if (matches(previousWorkspace.current?.checkpoint.lastValidPackage ?? undefined)) previousWorkspace.current = undefined;
    if (matches(state.pendingRoomModule)) state.setPendingRoomModule(undefined);
    if (matches(state.roomModuleUpgrade?.selection)) state.setRoomModuleUpgrade(undefined);
  };

  const saveDraft = async (base = workspace.checkpoint.baseRevision ?? 0): Promise<ModulePackageV1 | undefined> => {
    const candidate = workspace.draft;
    if (!candidate || workspace.savingDraft || Object.keys(workspace.sectionDrafts).length || workspace.invalidLegacyJson !== undefined) return;
    const source = workspace.draftSourceText;
    const active = sessionV2?.world.activeModule ?? activeRoomModule;
    const originalSource = workspace.pendingPdf;
    setSavingDraft(true);
    setWorkflowError(undefined);
    try {
      const repository = await getRepository();
      const pkg = revisionForSave(candidate, base);
      await repository.saveModule({ package: pkg, sourceText: source }, { expectedBaseRevision: base, originalSource });
      // CAS 成功即推进基线。刷新列表或补记附件失败不能再提交同一份内容。
      workspace.checkpoint.baseRevision = pkg.revision;
      workspace.reExtractionTarget = undefined;
      workspace.conflictRevision = undefined;
      workspace.pendingPdf = undefined;
      const saved = originalSource ? (await repository.getModule(pkg.moduleId, pkg.revision).catch(() => undefined))?.package ?? pkg : pkg;
      const unchanged = workspace.draft === candidate;
      Object.assign(workspace, {
        selectedModuleId: saved.moduleId, selectedRevision: saved.revision,
        ...(unchanged ? { draft: saved, draftDirty: false, activeStep: "saved", workspaceMode: "browse",
          draftOrigin: workspace.draftOrigin === "mock" ? "mock" : "stored" } as const : {}),
      } satisfies Partial<ModuleWorkspaceState>);
      persistWorkspace(workspace);
      notifyWorkspace();
      offerRoomUpgrade(saved, active);
      try {
        if (unchanged && !recoveryDraftRef.current) await invalidateDraftRecovery(saved.moduleId);
        if (hasManagedAssetStore()) {
          for (const item of moduleSourceImages(saved).items) {
            if (item.importedAsset) await addManagedAssetReference({
              assetId: item.importedAsset.assetId, ownerType: "module", ownerId: saved.moduleId,
              ownerRevision: saved.revision, slot: `source-image:${item.sha256}`,
            });
          }
        }
      } catch { setError("模组已保存。请核对书架中的附件和上次的草稿。"); }
      await refreshLibrary().catch(() => setError("模组已保存，书架暂时没有刷新。请重新打开备团页。"));
      return unchanged ? saved : undefined;
    } catch (cause) {
      // 冲突时绝不偷偷改用最新基线重试，保留用户草稿，由 KP 核对后明确决定是否另存下一版。
      if (cause instanceof ModuleRevisionConflictError || /MODULE_REVISION_CONFLICT/.test(String(cause))) {
        const latest = await refreshLibrary().catch(() => []);
        workspace.conflictRevision = cause instanceof ModuleRevisionConflictError ? cause.actualRevision
          : latest.find(item => item.package.moduleId === candidate.moduleId)?.package.revision;
        setWorkflowError({ step: "review", message: "书架版本已变化。你的修改仍在草稿里，没有覆盖其他版本。请先核对书架中的最新版本。" });
      } else {
        setWorkflowError({ step: "review", message: "没有保存成功。请保留当前草稿，检查原件和可用空间后重试。" });
      }
      persistWorkspace(workspace);
    } finally {
      setSavingDraft(false);
    }
  };

  const selectAfterDeletion = async (next: StoredModule | undefined) => {
    if (!next) return clearSelectedModule();
    const authoritative = await readActiveKeeperModule(next.package.moduleId, next.package.revision);
    showStoredModule(authoritative ?? next, Boolean(authoritative));
  };

  const removeModule = async (moduleId: string) => {
    if (savingDraft) return;
    const modulePackage = modules.find((item) => item.moduleId === moduleId);
    const revisionCount = moduleHistories[moduleId]?.length ?? 1;
    if (!window.confirm(`确认删除本机的“${modulePackage?.metadata.title ?? moduleId}”以及全部 ${revisionCount} 个历史版本？已经发给玩家的内容和跑团记录不会消失，但以后无法再从本机打开这份备团资料。`)) return;
    try {
      const repository = await getRepository();
      await repository.deleteModule(moduleId);
      clearDeletedSelection(moduleId);
      const storedRemaining = await refreshLibrary();
      if (selectedModuleId === moduleId) await selectAfterDeletion(storedRemaining[0]);
      setError(undefined);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const removeRevision = async (modulePackage: ModulePackageV1) => {
    if (savingDraft) return;
    if (!window.confirm(`确认只删除“${modulePackage.metadata.title}”的第 ${modulePackage.revision} 版？其他历史版本和跑团记录都会保留。`)) return;
    try {
      const repository = await getRepository();
      await repository.deleteModuleRevision(modulePackage.moduleId, modulePackage.revision);
      clearDeletedSelection(modulePackage.moduleId, modulePackage.revision);
      const storedRemaining = await refreshLibrary();
      if (selectedModuleId === modulePackage.moduleId && selectedRevision === modulePackage.revision) {
        const next = await repository.getModule(modulePackage.moduleId) ?? storedRemaining[0];
        await selectAfterDeletion(next);
      }
      setError(undefined);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const manageTrialSample = async (action: "load" | "remove") => {
    if (hasUnsavedWork || sampleActionInFlight.current) return;
    if (action === "remove" && (currentRoom || !window.confirm(`移除本机的《${WEB_TRIAL_SAMPLE_TITLE}》备团资料和两张预置卡？这也会移除你保存过的样例修改。`))) return;
    sampleActionInFlight.current = true;
    setSampleAction(action);
    setError(undefined);
    try {
      const repository = await getRepository();
      if (action === "load") {
        const stored = await loadWebTrialSample(repository);
        await refreshLibrary();
        if (!unsavedWorkRef.current) showStoredModule(stored);
      } else {
        await removeWebTrialSample(repository);
        clearDeletedSelection(WEB_TRIAL_SAMPLE_MODULE_ID);
        await refreshLibrary();
        if (isTrialSampleDraft && !unsavedWorkRef.current) clearSelectedModule();
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      sampleActionInFlight.current = false;
      setSampleAction(undefined);
    }
  };

  const saveImportedModule = async (
    candidate: ModulePackageV1,
    options: {
      backupSource?: string;
      originalSource?: ModuleOriginalSource;
      storeAssetBytes?: () => Promise<void>;
      linkAssets?: (stored: ModulePackageV1) => Promise<void>;
    } = {},
  ) => {
    const { backupSource } = options;
    const base = sessionV2?.world.activeModule;
    const repository = await getRepository();
    const existing = await repository.getModule(candidate.moduleId);
    const exact = existing?.package.revision === candidate.revision
      ? existing
      : existing ? await repository.getModule(candidate.moduleId, candidate.revision) : undefined;
    const restoring = backupSource !== undefined;
    if (backupSource !== undefined) {
      if (exact) assertSameModuleBackup(exact, { package: candidate, sourceText: backupSource });
    }
    const modulePackage = restoring ? candidate : nextModuleRevision(candidate, existing ? [existing.package] : []);
    // A shared module ID does not establish that another revision has the same
    // original. Source-less imports may reuse only the incoming exact revision.
    const sourceText = backupSource ?? exact?.sourceText ?? "";
    await options.storeAssetBytes?.();
    await repository.saveModule({ package: modulePackage, sourceText, originalSource: options.originalSource },
      restoring ? "restore" : undefined);
    await options.linkAssets?.(modulePackage);
    offerRoomUpgrade(modulePackage, base);
    await refreshLibrary();
    // 导入时仓库可能补上原件摘要，重新读取同一版后再交给阅读器。
    showStoredModule(await repository.getModule(modulePackage.moduleId, modulePackage.revision) ?? { package: modulePackage, sourceText });
    setWorkflowError(undefined);
    return modulePackage;
  };

  const importLegacyPackageContent = async (content: string) => {
    try {
      if (new TextEncoder().encode(content).byteLength > 16 * 1024 * 1024) {
        throw new Error("文件太大。JSON 文件最多 16 MiB。");
      }
      const raw = JSON.parse(content);
      const candidate = raw?.schemaVersion === 2
        ? asModulePackageV1View(modulePackageV2Schema.parse(raw))
        : parseLegacyCocmodJson(content);
      await saveImportedModule(candidate);
      setError(undefined);
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };

  const importCocmodBytes = async (bytes: Uint8Array) => {
    try {
      const imported = await parseCocmodPackage(bytes);
      const hasPackagedContents = imported.boards.length > 0 || imported.assets.length > 0 || imported.vectors !== undefined;
      if (imported.sourceText !== undefined) {
        const savedContents = storedCocmodContents(imported.module);
        if (savedContents.boards.some(saved => !imported.boards.some(board => board.id === saved.id)) ||
            savedContents.assets.some(saved => !imported.assets.some(asset => asset.assetId === saved.assetId))) {
          throw new Error("这份备份缺少部分画面或附件。请从原设备重新导出完整备份。");
        }
      }
      const enriched = imported.sourceText === undefined || hasPackagedContents ? withStoredCocmodContents(imported.module, {
        boards: imported.boards,
        assets: imported.assets.map(({ bytes: _bytes, ...asset }) => asset),
        vectors: imported.vectors,
      }) : imported.module;
      await saveImportedModule(enriched, {
        backupSource: imported.sourceText, originalSource: imported.originalSource,
        storeAssetBytes: async () => {
          if (imported.assets.length && !hasManagedAssetStore()) throw new Error("此环境无法保存附件，模组未导入。请在可使用本地存储的浏览器或桌面端重试。");
          for (const { bytes, extension: _extension, ...descriptor } of imported.assets) {
            await importReceivedManagedAsset(descriptor, [bytes]);
          }
        },
        linkAssets: async (storedModule) => {
          for (const [index, asset] of imported.assets.entries()) {
            await addManagedAssetReference({
              assetId: asset.assetId,
              ownerType: "module",
              ownerId: storedModule.moduleId,
              ownerRevision: storedModule.revision,
              slot: `package:${index}`,
            });
          }
        },
      });
      setError(undefined);
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };

  const importPackage = async () => {
    if (!window.__TAURI_INTERNALS__) {
      browserImportRef.current?.click();
      return;
    }
    if (!confirmReplaceDraft("导入另一份备团资料")) return;
    try {
      const path = await open({ multiple: false, filters: [{ name: "CoC module", extensions: ["cocmod", "json"] }] });
      if (typeof path !== "string") return;
      if (/\.cocmod$/i.test(path)) await importCocmodBytes(await readFile(path));
      else await importLegacyPackageContent(await readTextFile(path));
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };

  const receivePackages = async (files: readonly (string | File)[]) => {
    setPackageDragOver(false);
    if (files.length !== 1) { setError("请一次拖入一份已整理的模组包。"); return; }
    const file = files[0]!;
    const name = typeof file === "string" ? file : file.name;
    if (!/\.(cocmod|json)$/i.test(name)) { setError("这里接收 .cocmod 或 JSON 模组包；PDF 等原文请放入原文区。"); return; }
    if (typeof file !== "string") return importPackageFile(file);
    if (!confirmReplaceDraft("导入另一份备团资料")) return;
    try {
      if (/\.cocmod$/i.test(name)) await importCocmodBytes(await readFile(file));
      else await importLegacyPackageContent(await readTextFile(file));
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };
  useNativeModuleSourceDrop(packageDropRef, (paths) => void receivePackages(paths), setPackageDragOver, setError);

  const importPackageFile = async (file: File) => {
    if (!confirmReplaceDraft("导入另一份备团资料")) return;
    const binaryPackage = /\.cocmod$/i.test(file.name);
    const maximumBytes = binaryPackage ? 512 * 1024 * 1024 : 16 * 1024 * 1024;
    if (file.size > maximumBytes) {
      setError("文件太大。模组包最多 512 MiB，JSON 文件最多 16 MiB。");
      return;
    }
    try {
      if (binaryPackage) await importCocmodBytes(new Uint8Array(await file.arrayBuffer()));
      else await importLegacyPackageContent(await file.text());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const importBrowserPackage = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file) await importPackageFile(file);
  };

  const exportPackage = async (modulePackage: ModulePackageV1, includeSource = false) => {
    try {
      const repository = await getRepository();
      const hasPdf = Boolean(getModuleOriginalSource(modulePackage));
      const saved = includeSource || hasPdf ? await repository.getModule(modulePackage.moduleId, modulePackage.revision) : undefined;
      if ((includeSource || hasPdf) && !saved) throw new Error("这份模组版本已不存在，请刷新书架。");
      const originalSource = hasPdf ? await repository.loadModuleOriginalSource(modulePackage.moduleId, modulePackage.revision) : undefined;
      if (hasPdf && !originalSource) throw new Error("这版的 PDF 原件暂时打不开，请检查原件后再导出。");
      const stored = storedCocmodContents(modulePackage);
      if (stored.assets.length > 0 && !hasManagedAssetStore()) {
        throw new Error("无法读取本机附件，请在保存这份附件的浏览器或桌面端导出。");
      }
      const assets = await Promise.all(stored.assets.map(async (asset) => ({
        ...asset,
        bytes: await readCompleteManagedAsset(asset.assetId, asset.byteLength),
      })));
      const content = await exportCocmodPackage(modulePackage, {
        boards: stored.boards, assets, originalSource, sourceText: saved?.sourceText || (includeSource && !hasPdf ? "" : undefined), vectors: stored.vectors,
      });
      const fileName = `${safeName(modulePackage.metadata.title)}-v${modulePackage.revision}${includeSource ? "-备份" : ""}.cocmod`;
      if (window.__TAURI_INTERNALS__) {
        const path = await save({ defaultPath: fileName, filters: [{ name: "CoC module", extensions: ["cocmod"] }] });
        if (path) await writeFile(path, content);
      } else downloadBytesInBrowser(fileName, content, "application/vnd.coc-room.module+zip");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const startNewRoomWithModule = (modulePackage: ModulePackageV1) => {
    // 封套只传书架的正式修订，允许在保留未完成草稿时用旧版开团。
    if (currentRoom || savingDraft || (hasUnsavedWork && !modules.includes(modulePackage))) return;
    setPreparationStage("room");
    setPendingRoomModule({
      moduleId: modulePackage.moduleId,
      revision: modulePackage.revision,
      title: modulePackage.metadata.title,
      initialGameRole: "keeper",
    });
    setActiveView("lobby");
  };

  const switchModule = async (pkg: ModulePackageV1) => {
    if (!session || !canManageRoomModule || savingDraft || switchingModule || roomModuleUpgrade?.applying) return;
    const selection = { moduleId: pkg.moduleId, revision: pkg.revision, title: pkg.metadata.title };
    const expectedActiveRevision = activeRoomModule?.moduleId === pkg.moduleId && pkg.revision > activeRoomModule.revision
      ? activeRoomModule.revision : undefined;
    setSwitchingModule(true);
    try {
      if (sessionV2) {
        const stillCurrent = () => {
          const active = sessionV2.world.activeModule;
          return currentRoom?.id === useAppStore.getState().currentRoom?.id && sessionCanKeep(sessionV2)
            && active?.moduleId === activeRoomModule?.moduleId && active?.revision === activeRoomModule?.revision;
        };
        if (!sessionV2.isHost) {
          const stored = await (await getRepository()).getModule(pkg.moduleId, pkg.revision);
          if (stored?.package.moduleId !== pkg.moduleId || stored.package.revision !== pkg.revision) throw new Error("本机找不到要提供给房主的模组版本。");
          if (!stillCurrent()) throw new Error("本桌已变更，请重新查看备团资料。");
          await sessionV2.provideKeeperModule(stored);
        }
        if (!stillCurrent()) throw new Error("本桌已变更，请重新查看备团资料。");
        // 从历史列表打开较新版也属于升级，须让房主在提交时复查原修订。
        if (expectedActiveRevision !== undefined) await sessionV2.switchModule(selection, expectedActiveRevision);
        else await sessionV2.switchModule(selection);
      } else if (sessionV1) {
        await sessionV1.submit("module.switch", selection);
      }
      if (currentRoom?.id !== useAppStore.getState().currentRoom?.id || workspace !== activeWorkspace) return;
      setPreparationStage("room");
      if (sessionV2) setActiveView("room");
      setError(undefined);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSwitchingModule(false);
    }
  };

  const revealContent = async (
    modulePackage: ModulePackageV1,
    content: {
      id: string;
      title: string;
      body: string;
      type: "clue" | "handout";
      locationId?: string;
    },
  ) => {
    if (!session || !canManageRoomModule) return;
    if (!content.body.trim()) {
      setError("请先到「检查并修正」填写给玩家看的内容。");
      return;
    }
    if (!window.confirm(`要向全桌公开「${content.title}」吗？发送后无法收回。\n\n${content.body}`)) return;
    try {
      if (sessionV2) {
        const audience = { kind: "room" as const };
        const artifact = buildPublishedModuleArtifactV2(
          sessionV2.world.artifacts,
          modulePackage,
          {
            sourceId: content.id,
            kind: content.type,
            title: content.title,
            body: content.body,
            audience,
          },
          () => crypto.randomUUID(),
        );
        await sessionV2.submit({
          type: "artifact.upserted",
          audience,
          payload: { artifact },
        });
      } else if (sessionV1) {
        await sessionV1.submit("content.reveal", {
          moduleId: modulePackage.moduleId,
          revision: modulePackage.revision,
          contentId: content.id,
          contentType: content.type,
          title: content.title,
          body: content.body,
          ...(content.locationId === undefined ? {} : { locationId: content.locationId }),
        });
      }
      setError(undefined);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const publishEntityV2 = async (
    modulePackage: ModulePackageV1,
    input: { sourceId: string; kind: "location" | "npc"; name: string; playerDescription?: string },
    audience: AudienceV2 = { kind: "room" },
  ) => {
    if (!sessionCanKeep(sessionV2)) return;
    const description = input.playerDescription?.trim();
    if (!description) {
      setError(`「${input.name}」还没有玩家版介绍。请先补充，再公开。`);
      return;
    }
    if (!window.confirm(`要向全桌公开「${input.name}」和以下介绍吗？发送后无法收回。\n\n${description}`)) return;
    const entity = buildPublishedModuleEntityV2(
      sessionV2.world.entities,
      modulePackage,
      { ...input, description, audience },
      () => crypto.randomUUID(),
    );
    try {
      await sessionV2.submit({ type: "entity.upserted", audience, payload: { entity } });
      setError(undefined);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const suspendedWorkspaces = [...workspaceMemory.values()].filter(item => item !== workspace
    && (item.draftDirty || item.sourcePending || item.parsing || item.reparseCandidate || Object.keys(item.sectionDrafts).length));
  const showSavedHandoff = !workshop && !unavailable && !hasUnsavedWork && !sourcePending && draft;
  const pendingUpgrade = roomModuleUpgrade && roomModuleUpgrade.roomId === currentRoom?.id
    && roomModuleUpgrade.selection.moduleId === currentPackage?.moduleId
    && roomModuleUpgrade.selection.revision === currentPackage.revision;
  const roomHandoff = showSavedHandoff && draft && (
    <section aria-label="模组已保存" className="flex flex-wrap items-center gap-3 text-xs text-emerald-200">
      <Check className="h-4 w-4" />已存入书架 · 正式第 {draft.revision} 版
      {canManageRoomModule && (isActiveRoomModule(draft)
        ? <Button onClick={() => setActiveView("room")}><Play className="mr-2 h-4 w-4" />回到现场</Button>
        : pendingUpgrade && sessionV2
          ? <RoomModuleUpgradeBanner session={sessionV2} disabled={switchingModule} />
          : <Button disabled={savingDraft || switchingModule || roomModuleUpgrade?.applying}
              aria-label={`${sessionV2 ? "用于本次跑团并回到现场" : "用于本次跑团"}：${draft.metadata.title}`}
              onClick={() => void switchModule(draft)}>
              <Play className="mr-2 h-4 w-4" />{sessionV2 ? "用于本次跑团并回到现场" : "用于本次跑团"}
            </Button>)}
    </section>
  );

  const [shelfOpen, setShelfOpen] = useState(!navigationTarget);
  const [emptyIntro, setEmptyIntro] = useState(true);
  const openFromShelf = (pkg: ModulePackageV1, entityId?: string) => {
    setShelfOpen(false);
    void openModule(pkg, entityId);
  };
  const progressCard = (parsing || guideBusy) && <ModuleProgressCard progress={progress.at(-1)}
    startedAt={workspace.progressStartedAt ?? Date.now()} guide={guideBusy}
    complete={savingDraft && (guideBusy || activeParseTaskRef.current?.hasParsedResult === true)} />;
  if (roomTarget) return <p role="status" className="p-6">正在读取《{roomTarget.title}》第 {roomTarget.revision} 版…</p>;
  return (
    <div ref={workbenchContainerRef} className={readerOpen && !readerDrawer ? "grid h-full min-h-0 w-full min-w-0 grid-cols-[minmax(0,1fr)_clamp(380px,42%,460px)] items-start gap-4" : "h-full w-full min-w-0"}>
      <div className="h-full min-h-0 w-full min-w-0 overflow-y-auto overscroll-contain p-4 lg:p-6">
      <div className="grid w-full min-w-0 grid-cols-1 gap-4">
        <header ref={workspaceRef} className="flex scroll-mt-4 flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <h1 className="font-serif text-2xl text-ink">{workshop ? "整理新模组" : "KP 备团台"}</h1>
            {!unavailable && targetPackage && <p className="mt-1 break-words text-sm text-brass">
              《{targetPackage.metadata.title}》{draftDirty || sectionDirty ? " · 未保存修改" : ` · 第 ${targetPackage.revision} 版`}
            </p>}
          </div>
          {workshop ? (draft || editingJson || modules.length > 0 || previousWorkspace.current) &&
            <Button disabled={busy || sourceLoading} variant="secondary" onClick={closeWorkshop}>返回备团台</Button>
            : <div className="flex flex-wrap gap-2">
              {!unavailable && currentPackage && !currentRoom &&
                <Button disabled={hasUnsavedWork || savingDraft} onClick={() => startNewRoomWithModule(currentPackage)}>🚀 带着这份模组创建房间</Button>}
              {!unavailable && currentPackage && !draftDirty && isActiveRoomModule(currentPackage) &&
                <span className="self-center text-sm text-emerald-200">本桌正在使用</span>}
              <Button variant="secondary" disabled={busy || guideBusy || savingDraft} onClick={() => openWorkshop()}>+ 整理新模组</Button>
              {modules.length > 0 && <Button variant="ghost" onClick={() => setShelfOpen(!shelfOpen)}>{shelfOpen ? "收起书架" : "打开书架"}</Button>}
              {originalPdf && !unavailable && <Button variant="secondary" onClick={() => setPdfWorkspace(workspace)}>打开原版 PDF</Button>}
              {!isWebTrial && !unavailable && targetPackage &&
                <Button variant="secondary" disabled={busy || guideBusy || savingDraft || Boolean(reparseCandidate)}
                  onClick={() => openWorkshop({ moduleId: targetPackage.moduleId, baseRevision: targetPackage.revision })}>
                  🔄 重新整理原文，生成新版
                </Button>}
            </div>}
        </header>
        {unavailable && <p role="alert" className="rounded-lg bg-amber-950/50 p-3 text-amber-200">{unavailable}</p>}
        {roomHandoff}
        {workshop && isWebTrial && <Panel aria-label="浏览器试玩样例" className="flex flex-wrap items-center justify-between gap-4 border-brass/40 bg-brass/5">
          <div>
            <h2 className="font-serif text-xl text-ink">{WEB_TRIAL_SAMPLE_TITLE}</h2>
            <p className="mt-2 text-sm text-zinc-300">一幕调查、一条线索和两张预置角色卡。资料已事先编写，载入无需 AI 或密钥。</p>
            {hasUnsavedWork && <p className="mt-2 text-xs text-amber-200">请先处理手头的备团草稿，再载入样例。</p>}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button disabled={Boolean(sampleAction) || hasUnsavedWork} onClick={() => void manageTrialSample("load")}><BookOpen className="mr-2 h-4 w-4" />{sampleAction === "load" ? "正在载入…" : "载入试玩样例"}</Button>
            {!currentRoom && <Button variant="ghost" disabled={Boolean(sampleAction) || hasUnsavedWork} onClick={() => void manageTrialSample("remove")}>{sampleAction === "remove" ? "正在移除…" : "移除本机样例"}</Button>}
          </div>
        </Panel>}
        {recoveryDraft && !draftDirty && (
          <section aria-label="可恢复的模组草稿" className="rounded-xl border border-amber-700/60 bg-amber-950/20 p-4">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="min-w-0">
                <p className="text-xs font-semibold uppercase tracking-[.18em] text-amber-300">发现未保存的备团草稿</p>
                <h2 className="mt-1 font-semibold text-ink">{recoveryDraft.package.metadata.title}</h2>
                <p className="mt-2 text-sm leading-6 text-zinc-400">
                  上次整理停在确认前（{new Date(recoveryDraft.updatedAt).toLocaleString("zh-CN", { hour12: false })}）。恢复只会重新打开草稿，不会把它自动用于房间。
                </p>
                <p className="mt-1 text-xs text-zinc-500">
                  {recoveryDraft.package.scenes.length} 场景 · {recoveryDraft.package.locations.length} 地点 · {recoveryDraft.package.npcs.length} NPC · {recoveryDraft.package.clues.length} 线索
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button onClick={restoreRecoveryDraft}><BookOpen className="mr-2 h-4 w-4" />恢复并继续检查</Button>
                <Button variant="ghost" onClick={() => void discardRecoveryDraft()}>放弃这份草稿</Button>
              </div>
            </div>
          </section>
        )}
        {workspace.storageError && <p role="alert" className="text-sm text-amber-200">{workspace.storageError}</p>}
        {suspendedWorkspaces.length > 0 && <section aria-label="上次未完成的备团" className="flex flex-wrap gap-2">
          {suspendedWorkspaces.map((item) => <Button key={moduleWorkspaceKey(item.checkpoint)} variant="secondary" disabled={savingDraft} onClick={() => {
            setUnavailable(undefined); setJump(undefined); persistWorkspace(workspace); activeWorkspace = item; persistWorkspace(item); notifyWorkspace();
          }}>继续草稿：{item.checkpoint.lastValidPackage?.metadata.title ?? item.sourceName}{item.parsing ? "（解析中）" : ""}</Button>)}
        </section>}
        <div className="grid w-full min-w-0 grid-cols-1 gap-4">
          {!readerOpen && <div className="grid min-w-0 content-start gap-5">
            {workshop && !workspace.reExtractionTarget && <Panel aria-label="导入已整理模组" className="grid gap-3">
              <input
                ref={browserImportRef}
                type="file"
                aria-label="导入模组包文件"
                accept=".cocmod,.json,.cocmod.json,application/json,application/zip"
                className="hidden"
                onChange={(event) => void importBrowserPackage(event)}
              />
              <div ref={packageDropRef} aria-label="拖入已整理模组包"
                className={`rounded-lg border border-dashed p-3 ${packageDragOver ? "border-brass bg-brass/10" : "border-zinc-700"}`}
                onDragOver={(event) => {
                  if (!hasDraggedFiles(event.dataTransfer)) return;
                  event.preventDefault(); event.dataTransfer.dropEffect = "copy"; setPackageDragOver(true);
                }}
                onDragLeave={() => setPackageDragOver(false)}
                onDrop={(event) => {
                  if (!hasDraggedFiles(event.dataTransfer)) return;
                  event.preventDefault(); event.stopPropagation();
                  if (!window.__TAURI_INTERNALS__) void receivePackages(Array.from(event.dataTransfer.files));
                }}
              >
              <div className="flex items-center justify-between gap-3">
                <h2 className="font-semibold">已有模组包</h2>
                <Button variant="secondary" className="h-8 px-2 text-xs" onClick={() => void importPackage()}>
                  <Upload className="mr-1.5 h-3.5 w-3.5" />导入已整理的模组包
                </Button>
              </div>
              <p className="mt-2 text-xs text-zinc-400">拖入模组包或迁移备份即可在本机打开，无需配置 AI。</p>
              </div>
              {!isWebTrial && localAiRuntime === "web-bridge" && <WorkspaceModulePackages onImport={importPackageFile} disabled={busy || parsing || guideBusy || savingDraft || sourceLoading} />}
            </Panel>}
            {((!workshop && shelfOpen) || (!modules.length && emptyIntro && !hasSource && !workspace.reExtractionTarget && !isWebTrial && !recoveryDraft)) &&
              <div id={preparationTarget("saved")} tabIndex={-1} role="region" aria-label="我的备团资料"
                className={workshop ? "order-first" : "min-w-0"}>
              <ModuleBookshelfGrid modules={modules} selectedModuleId={selectedModuleId}
                disabled={busy || savingDraft || guideBusy || sourceLoading}
                onImport={() => { setEmptyIntro(false); if (!workshop) openWorkshop(); }}
                onOpen={pkg => openFromShelf(pkg)}
                onStart={currentRoom ? undefined : startNewRoomWithModule}
                onRerun={localAiAvailable ? pkg => void rerunStored(pkg) : undefined}
                canRerun={pkg => Boolean(getModuleOriginalSource(pkg) || moduleHistories[pkg.moduleId]?.some(
                  item => item.package.revision === pkg.revision && item.sourceText.trim()))}
                renderDetails={modulePackage => {
                  const history = moduleHistories[modulePackage.moduleId] ?? [{ package: modulePackage, sourceText: "" }];
                  return <fieldset disabled={busy || savingDraft || guideBusy || sourceLoading} className="mt-2 grid min-w-0 gap-1.5">
                    <ModuleLibraryEntityDirectory modulePackage={modulePackage} onLookup={id => openFromShelf(modulePackage, id)} />
                        {history.map((stored) => {
                          const revision = stored.package.revision;
                          const selected = selectedModuleId === modulePackage.moduleId && selectedRevision === revision;
                          const active = isActiveRoomModule(stored.package);
                          return (
                            <div key={revision} className={`flex flex-wrap items-center gap-1 rounded border px-2 py-1.5 ${selected ? "border-brass/40 bg-brass/5" : "border-zinc-800 bg-zinc-950"}`}>
                              <div className="min-w-0 flex-1">
                                <div className="text-xs text-zinc-300">第 {revision} 版{revision === modulePackage.revision ? " · 最新" : ""}{active ? " · 房间使用中" : ""}</div>
                                <div className="truncate text-[10px] text-zinc-600">{new Date(stored.package.metadata.updatedAt).toLocaleString("zh-CN", { hour12: false })}</div>
                              </div>
                              <Button aria-label={`打开${stored.package.metadata.title} v${revision}`} title="打开这一版" variant="ghost" className="h-7 px-1.5" onClick={() => openFromShelf(stored.package)}><BookOpen className="h-3.5 w-3.5" /></Button>
                              <Button aria-label={`导出${stored.package.metadata.title} v${revision}`} title={getModuleOriginalSource(stored.package) ? "导出这一版（含原版 PDF 和原文）" : "导出这一版"} variant="ghost" className="h-7 px-1.5" onClick={() => void exportPackage(stored.package)}><Download className="h-3.5 w-3.5" /></Button>
                              <Button aria-label={`备份${stored.package.metadata.title} v${revision}（含已保存原文）`} title="将这一版已保存的原文、备团资料和附件带到另一台设备，在模组库导入即可恢复" variant="ghost" className="h-7 px-1.5" onClick={() => void exportPackage(stored.package, true)}>迁移备份</Button>
                              <Button aria-label={`删除${stored.package.metadata.title} v${revision}`} title="删除这一版" variant="ghost" className="h-7 px-1.5 text-red-400" onClick={() => void removeRevision(stored.package)}><Trash2 className="h-3.5 w-3.5" /></Button>
                            </div>
                          );
                        })}
                        <Button aria-label={`删除整个模组：${modulePackage.metadata.title}`} variant="ghost" className="mt-1 justify-start text-xs text-red-400" onClick={() => void removeModule(modulePackage.moduleId)}><Trash2 className="mr-1.5 h-3.5 w-3.5" />删除这份模组及全部历史版本</Button>
                  </fieldset>;
                }} />
              </div>}
            {workshop && !isWebTrial &&
              <Panel aria-label="模组解析步骤" className="grid gap-4 border-0">
              {workspace.reExtractionTarget && <p className="text-sm text-brass">正在为《{targetPackage?.metadata.title}》提取新版本。完成后会存为新版，旧版仍可查阅。</p>}
              <details className="rounded-lg border border-zinc-800 p-3">
                <summary className="cursor-pointer text-sm text-brass">高级选项</summary>
                <fieldset disabled={busy || parsing || guideBusy || savingDraft} className="mt-3 grid gap-3 text-sm text-zinc-300">
                  <label><input type="checkbox" checked={generateGuide} onChange={event => setGenerateGuide(event.target.checked)} />
                    同时生成主持参考，包括开场、人物扮演和逐幕建议（选填）</label>
                  <label><input type="checkbox" checked={enableAiAdjudication} onChange={event => setEnableAiAdjudication(event.target.checked)} />
                    让 AI 协助辨认不同章节中的同名人物和地点</label>
                </fieldset>
              </details>
              <div
                ref={sourceDropRef}
                role="region"
                aria-label="模组原文拖入区"
                aria-busy={sourceLoading}
                className={`grid gap-4 rounded-lg border-2 border-dashed p-3 transition-colors ${sourceDragOver ? "border-brass bg-brass/10" : "border-zinc-700 bg-zinc-950/20"}`}
                onDragEnter={(event) => {
                  if (!hasDraggedFiles(event.dataTransfer)) return;
                  event.preventDefault();
                  sourceDragDepthRef.current += 1;
                  setSourceDragOver(true);
                }}
                onDragOver={(event) => {
                  if (!hasDraggedFiles(event.dataTransfer)) return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = busy || parsing || guideBusy || savingDraft || sourceLoading ? "none" : "copy";
                }}
                onDragLeave={(event) => {
                  if (!hasDraggedFiles(event.dataTransfer)) return;
                  sourceDragDepthRef.current = Math.max(0, sourceDragDepthRef.current - 1);
                  if (!sourceDragDepthRef.current) setSourceDragOver(false);
                }}
                onDrop={(event) => {
                  if (!hasDraggedFiles(event.dataTransfer)) return;
                  event.preventDefault();
                  event.stopPropagation();
                  const items = Array.from(event.dataTransfer.items ?? []);
                  if (items.some((item) => item.webkitGetAsEntry?.()?.isDirectory)) {
                    setSourceDragOver(false);
                    sourceDragDepthRef.current = 0;
                    setWorkflowError({ step: "source", message: "请放入单个文件，不能放入文件夹。ZIP 资料请先打包后放入。" });
                    return;
                  }
                  void receiveSources(Array.from(event.dataTransfer.files));
                }}
              >
              <input
                ref={browserSourceRef}
                type="file"
                aria-label="选择原始模组文本"
                accept=".txt,.md,.markdown,.docx,.pdf,.zip,text/plain,text/markdown,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/pdf,application/zip"
                className="hidden"
                disabled={busy || parsing || guideBusy || savingDraft || sourceLoading}
                onChange={(event) => void chooseBrowserSource(event)}
              />
              <div>
                <div className="flex items-center gap-2"><span className="grid h-7 w-7 place-items-center rounded-full bg-brass text-sm font-bold text-zinc-950">1</span><div><h2 className="font-semibold">放入模组原文</h2><p className="text-xs text-zinc-400">将一个文件拖到这里，或选择文件、粘贴正文。</p></div></div>
                <p className="mt-2 text-xs leading-5 text-zinc-500">TXT、Markdown、DOCX、PDF、ZIP。{window.__TAURI_INTERNALS__ ? "" : "PDF 最大 200 MiB，其他文件最大 100 MiB。"}</p>
              </div>
              {sourceDragOver && <p className="text-sm text-brass">{busy || parsing || guideBusy || savingDraft || sourceLoading ? "正在处理模组，请稍后再放入" : "松开即可放入模组原文"}</p>}
              <Button variant="secondary" disabled={busy || parsing || guideBusy || savingDraft || sourceLoading} onClick={() => void chooseSource()}>
                <Upload className="mr-2 h-4 w-4" />导入模组原文
              </Button>
              <Field label="或直接粘贴文字 / Markdown">
                <Textarea
                  aria-label="粘贴原始模组文本"
                  value={sourceText}
                  disabled={busy || parsing || guideBusy || savingDraft || sourceLoading}
                  onChange={(event) => {
                    workspace.sourcePdf = undefined;
                    setSourceNotice(undefined);
                    setSourceText(event.target.value);
                    setSourcePath(undefined);
                    setSourceFile(undefined);
                    setPdfVisualPages([]);
                    setPdfPageSelection("");
                    setSourcePending(Boolean(event.target.value.trim()));
                    setWorkflowError(undefined);
                  }}
                  className="min-h-40"
                  placeholder="把模组正文粘贴到这里……"
                />
              </Field>
              {!sourceNotice && sourcePath && <p className="break-all text-xs text-zinc-500">已选择：{sourceName}</p>}
              {!sourceNotice && sourceFile && <p className="break-all text-xs text-zinc-500">已选择：{sourceFile.name}</p>}
              {!sourceNotice && sourcePending && !hasSource && sourceName.trim() && (
                <p className="break-all text-xs text-brass">已保留文件名「{sourceName}」，请重新选择文件以读取原文。</p>
              )}
              {sourceText.trim() && !sourcePath && !sourceFile && !sourceNotice && (
                <p className="rounded-md border border-emerald-900/40 bg-emerald-950/15 px-3 py-2 text-xs text-emerald-200">已准备 {sourceText.trim().length.toLocaleString()} 个字符，可以开始整理。</p>
              )}
              {workflowError?.step === "source" && <WorkflowErrorNotice message={workflowError.message} step="source" />}
              {sourceLoading && <p role="status" className="text-xs text-zinc-400">正在读取模组原文……</p>}
              {!sourceLoading && sourceNotice && <p role="status" aria-label="原文已放入" className="break-all text-xs text-emerald-200">{sourceNotice}</p>}
              </div>

              <section id={preparationTarget("parse")} tabIndex={-1} aria-label="整理备团资料" className="mt-1 grid scroll-mt-4 gap-3 border-t border-zinc-800 pt-4">
                <div className="flex items-center gap-2"><span className="grid h-7 w-7 place-items-center rounded-full bg-zinc-800 text-sm font-bold text-zinc-300">2</span><div><h2 className="font-semibold">让 AI 整理备团资料</h2><p className="text-xs text-zinc-500">整理完成后自动存入书架。主持参考可随时停止，已保存的模组仍可开团。</p></div></div>
                {!localAiAvailable && <div role="status" aria-label="当前页面不能整理原文" className="rounded-md border border-sky-900/70 bg-sky-950/20 px-3 py-2 text-xs leading-5 text-sky-100/80">
                  此页面暂时不能整理原文。可以导入已有模组包，或改用桌面应用。
                </div>}
                {localAiAvailable && <div role="note" aria-label="本次模组整理使用的 AI" className="rounded-md border border-zinc-800 bg-zinc-950/60 px-3 py-2 text-xs leading-5 text-zinc-400">
                  点击后，整理所需的模组内容会发送给 <span className="font-medium text-zinc-200">{parserProvider === "codex" ? "OpenAI（Codex）" : "DeepSeek"}</span>。保存到书架后，你仍可修改内容。
                </div>}
                <Button onClick={() => void runParser(false)} disabled={busy || savingDraft || sourceLoading || !hasSource || !localAiAvailable}>
                  {parsing ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Play className="mr-2 h-4 w-4" />}
                  {parsing ? "正在整理，请稍候" : localAiAvailable ? draft ? "重新解析" : "开始整理模组" : "当前页面不能整理原文"}
                </Button>
                <div aria-live="polite">
                  {parsing && (
                    <div className="rounded-md border border-brass/30 bg-brass/5 px-3 py-2 text-xs text-zinc-300">
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0 flex-1">{progressCard}
                          {parseStopping && <p>正在停止整理……</p>}
                        </div>
                        <Button type="button" variant="secondary" className="h-8 shrink-0 px-2 text-xs" disabled={parseStopping} onClick={stopParser}>
                          <Square className="mr-1.5 h-3.5 w-3.5" />{parseStopping ? "正在停止…" : "停止解析"}
                        </Button>
                      </div>
                    </div>
                  )}
                  {!parsing && parserNotice && <p role="status" className="rounded-md border border-zinc-700 bg-zinc-900/70 px-3 py-2 text-xs leading-5 text-zinc-300">{parserNotice}</p>}
                </div>
                {workflowError?.step === "parse" && <WorkflowErrorNotice
                  message={workflowError.message}
                  onRetry={() => void runParser(false)}
                  onOpenSettings={openParserSettings}
                  onSwitchProvider={canSwitchParserProvider ? () => void switchParserProvider() : undefined}
                  switchProviderLabel={`改用 ${alternateParserProvider === "codex" ? "Codex" : "DeepSeek"}`}
                />}
                {progress.length > 0 && (
                  <details className="text-xs text-zinc-500">
                    <summary className="cursor-pointer hover:text-zinc-300">查看处理过程（{progress.length} 步）</summary>
                    <div className="mt-2 grid gap-1 border-l border-zinc-800 pl-3">
                      {progress.map((item, index) => <div key={`${item.stage}-${index}`}>{describeParserProgress(item)}</div>)}
                    </div>
                  </details>
                )}
              </section>

              <details className="rounded-md border border-zinc-800 bg-zinc-950/40 p-3 text-xs text-zinc-500">
                <summary className="cursor-pointer font-medium text-zinc-400 hover:text-zinc-200">更多整理选项</summary>
                <div className="mt-3 grid gap-3">
                  <Field label="来源名称"><Input disabled={busy || savingDraft} value={sourceName} onChange={(event) => setSourceName(event.target.value)} /></Field>
                  {hasPdfSource && <div className="grid gap-2 rounded-md border border-zinc-800 p-3">
                    <Field label="选择需要识别图片的 PDF 页面（最多 4 页）">
                      <Input aria-label="需要识别图片的页码" disabled={busy || savingDraft || parserProvider === "deepseek"} value={pdfPageSelection} onChange={(event) => setPdfPageSelection(event.target.value)} placeholder="例如 1, 3, 8" />
                    </Field>
                    <Button variant="secondary" disabled={busy || savingDraft || parserProvider === "deepseek" || !localAiAvailable} onClick={() => void inspectPdfPages()}>
                      <Eye className="mr-2 h-4 w-4" />预览并选中
                    </Button>
                    {parserProvider === "deepseek" && <p className="text-xs text-amber-300">DeepSeek 在此处只处理文字。需要识别图片时，请选择 Codex。</p>}
                    {pdfVisualPages.length > 0 && <div className="grid grid-cols-2 gap-2">
                      {pdfVisualPages.map((page) => {
                        const checked = pdfSelectedPages?.includes(page.pageNumber) ?? false;
                        return <figure key={page.pageNumber} className="rounded border border-zinc-800 bg-zinc-950 p-1">
                          <img src={`data:${page.mediaType};base64,${page.dataBase64}`} alt={`PDF 第 ${page.pageNumber} 页`} className="aspect-[3/4] w-full object-contain" />
                          <figcaption>
                            <label className="flex items-center justify-center gap-1 text-[11px] text-zinc-400">
                              <input type="checkbox" aria-label={`选择第 ${page.pageNumber} 页识别图片`} checked={checked}
                                disabled={parserProvider === "deepseek" || busy || savingDraft || !pdfSelectedPages || (!checked && pdfSelectedPages.length >= MAX_VISUAL_PAGES)}
                                onChange={(event) => {
                                  if (!pdfSelectedPages) return;
                                  const next = event.target.checked ? [...pdfSelectedPages, page.pageNumber] : pdfSelectedPages.filter((value) => value !== page.pageNumber);
                                  setPdfPageSelection(next.join(", "));
                                }} />
                              第 {page.pageNumber} 页
                            </label>
                          </figcaption>
                        </figure>;
                      })}
                    </div>}
                  </div>}
                  <div className="rounded-md border border-zinc-800 bg-zinc-950/60 px-3 py-2 text-xs text-zinc-400">
                    {localAiAvailable ? "将由本机应用连接所选 AI 服务。" : "当前页面暂时无法使用 AI 整理原文。"}
                    {hasPdfSource && <p className="mt-1 text-amber-300">{parserProvider === "deepseek"
                      ? "网页整理 PDF 需要 Codex。也可以粘贴文字交给 DeepSeek。"
                      : !pdfSelectedPages ? "请检查输入的页码。" : pdfSelectedPages.length
                        ? "已手选页面，只识别所选页的图片。" : "图片较多或文字较少的页面可由 Codex 识别。"}</p>}
                  </div>
                  <p>示例资料仅供体验备团流程，内容并非根据你的原文生成。示例也会保存到书架。</p>
                  <Button variant="ghost" onClick={() => void runParser(true)} disabled={busy || savingDraft || sourceLoading || !hasSource}><FlaskConical className="mr-2 h-4 w-4" />用示例资料体验整理流程</Button>
                </div>
              </details>
              </Panel>}
          </div>}
          {!workshop && !unavailable && draft && <Panel id={preparationTarget("review")} tabIndex={-1} className="flex min-h-[640px] min-w-0 flex-col gap-4 xl:h-[calc(100dvh-10rem)]">
            <fieldset disabled={savingDraft} className="contents">
            {progressCard}
            {isMockDraft && <p role="note" className="text-sm text-brass">示例资料，仅供体验备团流程。内容并非根据你的原文生成。</p>}
            {reparseCandidate && <section aria-label="新整理的草稿" className="grid gap-3 rounded-lg border border-brass/40 p-4">
              <p>新整理的草稿：{reparseCandidate.metadata.title}。采用后会保存为新版本。</p>
              <div className="flex flex-wrap gap-2">
                <Button disabled={savingDraft || parsing} onClick={() => void adoptCandidate()}>用新版替换当前草稿</Button>
                <Button variant="secondary" disabled={savingDraft} onClick={discardReExtraction}>保留当前草稿</Button>
              </div>
            </section>}
            {isTrialSampleDraft && <p className="rounded-lg border border-brass/30 bg-brass/5 px-3 py-2 text-sm text-zinc-300">预写样例。进房后点自己的座位，选择「我来当调查员」，再从角色库带入预置卡。</p>}
            {guideBusy && Boolean(workspace.checkpoint.baseRevision) && <p className="text-xs text-emerald-200">
              正式第 {workspace.checkpoint.baseRevision} 版已存入书架。停止整理主持参考也能使用这一版。
            </p>}
            {(draftDirty || sectionDirty) && <section aria-label="未保存的模组修改"
              className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-700/50 bg-amber-950/20 p-4">
              <div className="min-w-0">
                <h2 className="font-semibold text-amber-100">未保存修改</h2>
                <p className="mt-1 text-sm text-zinc-300">{sectionDirty
                  ? "请先应用或放弃正在编辑的分区，再保存版本。"
                  : "请先检查开场、人物和关键线索。保存新版会保留书架上的旧版。"}</p>
                {draftRecoveryNotice && <p role="status" className="mt-2 text-xs text-emerald-300">{draftRecoveryNotice}</p>}
              </div>
              <Button onClick={() => void saveDraft()} disabled={sectionDirty || savingDraft || guideBusy || Boolean(reparseCandidate)}>
                {savingDraft ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Save className="mr-2 h-4 w-4" />}
                {savingDraft ? "正在保存" : "保存为新版本"}
              </Button>
            </section>}
            {workflowError?.step === "review" && <div role="alert" className="grid gap-2 rounded-lg bg-amber-950/30 p-3 text-sm text-amber-200">
              <p>{workflowError.message}</p>
              {workspace.conflictRevision !== undefined && <div className="flex flex-wrap gap-2">
                <Button variant="secondary" onClick={() => setShelfOpen(true)}>查看书架版本</Button>
                <Button disabled={sectionDirty || savingDraft || guideBusy} onClick={() => {
                  const revision = workspace.conflictRevision;
                  if (revision !== undefined && window.confirm(`保留历史版本，将当前草稿另存为第 ${revision + 1} 版？不会自动合并其他人的修改。`)) void saveDraft(revision);
                }}>将草稿另存为第 {workspace.conflictRevision + 1} 版</Button>
              </div>}
            </div>}
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-800 pb-3">
              <div>
                <h2 className="font-semibold">检查整理结果</h2>
                <p className="text-xs text-zinc-500">
                  {draftDirty || sectionDirty ? "修改只留在草稿里，保存后才会加入书架。" : "可直接开团。修改后另存为新版本，原版仍可查阅。"}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <div className="flex rounded-md border border-zinc-800 bg-zinc-950 p-1" role="tablist" aria-label="模组工作台模式">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={workspaceMode === "browse"}
                    disabled={sectionDirty || guideBusy}
                    onClick={() => setWorkspaceMode("browse")}
                    className={`flex h-8 items-center gap-1.5 rounded px-2.5 text-xs transition disabled:opacity-30 ${workspaceMode === "browse" ? "bg-zinc-800 text-brass" : "text-zinc-500 hover:text-zinc-200"}`}
                  >
                    <LayoutList className="h-3.5 w-3.5" />阅读备团资料
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={workspaceMode === (editingV2 ? "json" : "structured")}
                    disabled={guideBusy || (sectionDirty && !editingV2)}
                    onClick={() => setWorkspaceMode(editingV2 ? "json" : "structured")}
                    className={`flex h-8 items-center gap-1.5 rounded px-2.5 text-xs transition disabled:opacity-30 ${workspaceMode === (editingV2 ? "json" : "structured") ? "bg-zinc-800 text-brass" : "text-zinc-500 hover:text-zinc-200"}`}
                  >
                    {editingV2 ? <Code2 className="h-3.5 w-3.5" /> : <LayoutList className="h-3.5 w-3.5" />}
                    {editingV2 ? "编辑 V2 JSON" : "检查并修正"}
                  </button>
                </div>
                <details className="relative rounded-md border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-500">
                  <summary className="cursor-pointer select-none hover:text-zinc-200">高级工具</summary>
                  <button
                    type="button"
                    disabled={guideBusy} aria-pressed={workspaceMode === "json"}
                    onClick={() => setWorkspaceMode("json")}
                    className={`mt-2 flex h-8 items-center gap-1.5 rounded px-2.5 text-xs transition ${workspaceMode === "json" ? "bg-zinc-800 text-brass" : "text-zinc-500 hover:text-zinc-200"}`}
                  >
                    <Code2 className="h-3.5 w-3.5" />编辑模组文件（JSON）
                  </button>
                </details>
              </div>
            </div>

            {workspaceMode === "browse" && (
              <div className="min-h-0 flex-1 overflow-y-auto pr-1">
                <KeeperPreparationReader reader={reader}
                  key={`${draft.moduleId}:${draft.revision}`}
                  modulePackage={draft} originalPdf={originalPdf} sourceText={draftSourceText} busy={guideBusy} disabled={savingDraft} error={guideError}
                  noteDrafts={guideNoteDrafts}
                  onNoteDraftChange={(key, next) => {
                    if (savingDraft) return;
                    setGuideNoteDrafts((current) => {
                      const updated = { ...current };
                      if (next) updated[key] = next;
                      else delete updated[key];
                      return updated;
                    });
                  }}
                  onGenerate={isMockDraft || !localAiAvailable ? undefined : () => void generateKeeperReference(draft, draftSourceText, warnings)}
                  onStop={() => {
                    if (guideTaskRef.current) {
                      guideTaskRef.current.abort();
                      setGuideError("已停止整理，已完成的参考仍保留。");
                    } else stopParser();
                  }}
                  onChangeNote={(original, next) => {
                    const currentGuide = draft.keeperGuide;
                    if (!currentGuide) return;
                    const index = guideNotes(currentGuide).indexOf(original);
                    const keeperGuide = structuredClone(currentGuide);
                    const target = guideNotes(keeperGuide)[index];
                    if (!target) return;
                    Object.assign(target, next);
                    if (original === currentGuide.preparation?.truth) keeperGuide.truth = next.text;
                    if (original === currentGuide.preparation?.hook) keeperGuide.hook = next.text;
                    updateDraft(withModuleDraftKeeperGuide(draft, keeperGuide));
                  }}
                  onApplyOpening={(sceneId, text) => {
                    const pkg = draftBlueprint ?? draft;
                    const scenes = pkg.scenes.map((scene) => scene.id === sceneId ? { ...scene, playerDescription: text } : scene);
                    updateDraft(asModulePackageV1View({ ...pkg, scenes }));
                  }}
                  onApplyClue={(clueId, text) => {
                    const pkg = draft;
                    const updated = draftBlueprint
                      ? asModulePackageV1View({
                          ...draftBlueprint,
                          clues: draftBlueprint.clues.map((clue) => clue.id === clueId
                            ? { ...clue, publicDraft: text, draftOrigin: "safe_paraphrase" as const }
                            : clue),
                        })
                      : { ...pkg, clues: pkg.clues.map((clue) => clue.id === clueId ? { ...clue, revealText: text } : clue) };
                    updateDraft(updated);
                  }}
                />
                <ModuleSourceAssetsPanel
                  modulePackage={draft}
                  sourceFile={reparseCandidate ? workspace.priorSource?.sourceFile : sourceFile}
                  onChange={updateDraft}
                />
                <ModuleEntityBrowser reader={reader} key={`${draft.moduleId}-${draft.revision}-${libraryLookup?.sequence ?? 0}`} modulePackage={draft}
                  onChange={updateDraft} mergeDisabled={busy || sectionDirty || savingDraft || guideBusy || Boolean(reparseCandidate)}
                  initialLookupId={libraryLookup?.moduleId === draft.moduleId && libraryLookup.revision === draft.revision ? libraryLookup.entityId : undefined} />
                {!draftDirty && sessionCanKeep(sessionV2) && isActiveRoomModule(draft) && (
                  <RoomEntityPublishingV2
                    modulePackage={draft}
                    publishedEntities={sessionV2.world.entities}
                    onPublish={publishEntityV2}
                  />
                )}
                {canManageRoomModule && (draft.clues.length > 0 || draft.handouts.length > 0) && (
                  !draftDirty && isActiveRoomModule(draft) ? (
                    <RoomContentPublishing
                      modulePackage={draft}
                      publishedLocations={publishedLocations}
                      allowLocationAssociation={Boolean(sessionV1)}
                      onReveal={revealContent}
                    />
                  ) : (
                    <div className="mt-4 rounded-lg border border-amber-900/50 bg-amber-950/20 p-3 text-xs text-amber-200">
                      先保存修改，再将这份模组用于本桌，之后就可以公开线索和手记。
                    </div>
                  )
                )}
                {diagnostics.length > 0 && <details className="mt-4 rounded-lg border border-zinc-800 p-3 text-sm text-zinc-400">
                  <summary className="cursor-pointer text-brass">解析自检备注 · 不影响直接开团</summary>
                  {diagnostics.map(line => <p key={line} className="mt-2">{line}</p>)}
                </details>}
              </div>
            )}

            {workspaceMode === "structured" && !draftBlueprint && (
              <div className="min-h-0 flex-1 overflow-y-auto pr-1">
                <StructuredModuleEditor
                  modulePackage={draft}
                  onChange={(next) => {
                    updateDraft(next);
                  }}
                />
              </div>
            )}

            {editingJson && workspace.invalidLegacyJson !== undefined && <div role="alert" className="grid gap-2 text-sm text-amber-200">
              旧版编辑器留有未完成的 JSON。可以下载备份，再从上次有效内容继续。
              <Button onClick={() => downloadBytesInBrowser("未完成的模组草稿.json",
                new TextEncoder().encode(workspace.invalidLegacyJson), "application/json")}>下载未完成的草稿</Button>
              <Button onClick={() => { workspace.invalidLegacyJson = undefined; persistWorkspace(workspace); notifyWorkspace(); }}>放弃旧版未完成的输入</Button>
            </div>}
            {editingJson && <ModuleSectionJsonEditor key={workspace.checkpoint.draftId} modulePackage={draft}
              initialDrafts={workspace.sectionDrafts} onDraftsChange={updateSectionDrafts}
              disabled={savingDraft || guideBusy || workspace.invalidLegacyJson !== undefined} onChange={updateDraft} />}
            </fieldset>
          </Panel>}
        </div>
        {/* Errors can fire from actions anywhere on this long page; keep the
            notice fixed to the viewport so it is visible without scrolling. */}
        {error && (
          <div
            role="alert"
            className="fixed bottom-6 left-1/2 z-50 w-[min(92vw,40rem)] -translate-x-1/2 rounded-md border border-red-900 bg-red-950 p-3 text-sm text-red-300 shadow-[0_18px_50px_rgba(0,0,0,.45)]"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="font-medium">{workshop ? "导入失败" : "操作未完成"}</p>
                <p className="mt-1 break-words text-xs leading-5">{/[\u4e00-\u9fff]/u.test(error) ? error : "请检查所选文件或当前房间状态后重试。"}</p>
              </div>
              <Button variant="ghost" className="h-7 shrink-0 px-2 text-xs" onClick={() => setError(undefined)}>关闭提示</Button>
            </div>
          </div>
        )}
      </div>
      </div>
      {readerOpen && <ModuleSourceReaderPane open mode={readerDrawer ? "drawer" : "split"} target={jumpTarget}
        originalPdf={originalPdf} sourceName={jumpTarget ? reader.names.get(jumpTarget.sourceId) : originalPdf?.fileName}
        sourceText={jumpTarget ? sourceTextBySourceId.get(jumpTarget.sourceId) : draftSourceText}
        onClose={() => { setPdfWorkspace(undefined); setJump(undefined); }} />}
    </div>
  );
}

function WorkflowErrorNotice({
  message,
  step,
  onRetry,
  onOpenSettings,
  onSwitchProvider,
  switchProviderLabel,
}: {
  message: string;
  step?: WorkflowError["step"];
  onRetry?: () => void;
  onOpenSettings?: () => void;
  onSwitchProvider?: () => void;
  switchProviderLabel?: string;
}) {
  const readable = step === "source" ? message : humanModuleWorkflowError(message);
  return (
    <div role="alert" className="rounded-md border border-red-900 bg-red-950/40 p-3 text-sm text-red-300">
      <p className="break-words font-medium">{step === "source" ? readable : "整理未完成"}</p>
      {step !== "source" && <p className="mt-1 text-xs leading-5">{readable}</p>}
      {(onRetry || onOpenSettings || onSwitchProvider) && <div className="mt-3 flex flex-wrap gap-2">
        {onRetry && <Button className="h-8 text-xs" variant="secondary" onClick={onRetry}>重试整理</Button>}
        {onSwitchProvider && switchProviderLabel && <Button className="h-8 text-xs" variant="secondary" onClick={onSwitchProvider}>{switchProviderLabel}</Button>}
        {onOpenSettings && <Button className="h-8 text-xs" variant="ghost" onClick={onOpenSettings}>打开 AI 设置</Button>}
      </div>}
      {readable !== message && <details className="mt-2 text-red-300/70"><summary className="cursor-pointer">查看失败原因</summary><p className="mt-1 break-words">{message}</p></details>}
    </div>
  );
}

function humanModuleWorkflowError(message: string): string {
  if (/^没有读取 PDF 原件/u.test(message)) return message;
  if (/timeout|timed out|network|fetch|connect|连接|网络/i.test(message)) return "AI 服务暂时没有响应。原文和已选页没有丢失；检查网络后可以直接重试。";
  if (/api.?key|密钥|deepseek.*(?:auth|登录|凭据)/i.test(message)) return "DeepSeek 密钥暂时不可用。请在设置中检查密钥后重试。";
  if (/login|auth|登录|凭据|codex.*安装/i.test(message)) return "Codex 还没有准备好。原文和已选 PDF 页都保留着，完成安装或登录后可以直接重试。";
  if (/json|schema|empty|truncat|结构|截断|空白|没有返回/i.test(message)) return "AI 返回的草稿不完整，因此没有保存空白模组。原文仍保留着，可以直接重试。";
  return "本次整理没有完成。原文仍保留，请查看失败原因后再试。";
}

function RoomContentPublishing({
  modulePackage,
  publishedLocations,
  allowLocationAssociation,
  onReveal,
}: {
  modulePackage: ModulePackageV1;
  publishedLocations: ReadonlyMap<string, PlayerVisibleLocationV1>;
  allowLocationAssociation: boolean;
  onReveal: (
    modulePackage: ModulePackageV1,
    content: {
      id: string;
      title: string;
      body: string;
      type: "clue" | "handout";
      locationId?: string;
    },
  ) => Promise<void>;
}) {
  const [locationId, setLocationId] = useState("");
  const locationList = [...publishedLocations.values()];
  return (
    <section aria-label="房间内容公开" className="mt-4 rounded-xl border border-emerald-900/50 bg-emerald-950/15 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-emerald-200">向房间公开内容</h3>
          <p className="mt-1 text-xs text-zinc-500">标题和正文将向全桌公开。确认前请核对两处内容，发送后无法收回。</p>
        </div>
        <span className="rounded bg-emerald-950 px-2 py-1 text-[10px] text-emerald-300">本次跑团正在使用</span>
      </div>
      {allowLocationAssociation && <Field
        label="关联到地点（可选）"
        hint={locationList.length === 0 ? "先在房间中公开地点，之后才能把内容放入地点舞台。" : "关联后，内容会同时出现在该地点舞台和总事件记录中。"}
      >
        <select
          aria-label="公开内容关联地点"
          className="h-10 rounded-md border border-zinc-700 bg-zinc-950 px-3 text-sm text-ink outline-none focus:border-brass disabled:opacity-40"
          value={locationId}
          disabled={locationList.length === 0}
          onChange={(event) => setLocationId(event.target.value)}
        >
          <option value="">不关联地点</option>
          {locationList.map((location) => (
            <option key={location.id} value={location.id}>{location.name}</option>
          ))}
        </select>
      </Field>}
      <div className="mt-3 grid max-h-52 gap-1 overflow-y-auto">
        {modulePackage.clues.map((clue) => (
          <button
            key={clue.id}
            type="button"
            aria-label={`公开线索：${clue.name}`}
            disabled={!clue.revealText.trim()}
            className="flex items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-zinc-300 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-35"
            title={clue.revealText ? "将公开线索标题和正文" : "此线索尚无玩家可见正文"}
            onClick={() => void onReveal(modulePackage, {
              id: clue.id,
              title: clue.name,
              body: clue.revealText,
              type: "clue",
              ...(allowLocationAssociation && locationId ? { locationId } : {}),
            })}
          >
            <Eye className="h-3.5 w-3.5 shrink-0 text-brass" /><span className="min-w-0 break-words">线索：{clue.name}<span className="mt-1 block whitespace-pre-wrap text-emerald-200">{clue.revealText}</span></span>
          </button>
        ))}
        {modulePackage.handouts.map((handout) => (
          <button
            key={handout.id}
            type="button"
            aria-label={`公开手记：${handout.title}`}
            disabled={!handout.content.trim()}
            className="flex items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-zinc-300 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-35"
            onClick={() => void onReveal(modulePackage, {
              id: handout.id,
              title: handout.title,
              body: handout.content,
              type: "handout",
              ...(allowLocationAssociation && locationId ? { locationId } : {}),
            })}
          >
            <Eye className="h-3.5 w-3.5 shrink-0 text-brass" /><span className="min-w-0 break-words">手记：{handout.title}<span className="mt-1 block whitespace-pre-wrap text-emerald-200">{handout.content}</span></span>
          </button>
        ))}
      </div>
    </section>
  );
}

function RoomEntityPublishingV2({
  modulePackage,
  publishedEntities,
  onPublish,
}: {
  modulePackage: ModulePackageV1;
  publishedEntities: ReadonlyMap<string, RoomEntityV2>;
  onPublish: (
    modulePackage: ModulePackageV1,
    input: { sourceId: string; kind: "location" | "npc"; name: string; playerDescription?: string },
  ) => Promise<void>;
}) {
  const entries = [
    ...modulePackage.locations.map((location) => ({
      sourceId: location.id,
      kind: "location" as const,
      name: location.name,
      playerDescription: location.playerDescription,
    })),
    ...modulePackage.npcs.map((npc) => ({
      sourceId: npc.id,
      kind: "npc" as const,
      name: npc.name,
      playerDescription: npc.playerDescription,
    })),
  ];
  if (entries.length === 0) return null;
  return (
    <section aria-label="地点和人物公开" className="mt-4 rounded-xl border border-sky-900/50 bg-sky-950/15 p-4">
      <h3 className="text-sm font-semibold text-sky-200">向玩家介绍地点或人物</h3>
      <p className="mt-1 text-xs text-zinc-500">
        名称和介绍将向全桌公开，请确认两处都没有剧透。
      </p>
      <div className="mt-3 grid max-h-64 gap-1 overflow-y-auto">
        {entries.map((entry) => {
          const published = Boolean(findPublishedModuleEntityV2(
            publishedEntities,
            modulePackage,
            entry.sourceId,
            entry.kind,
            { kind: "room" },
          ));
          const publishable = Boolean(entry.playerDescription?.trim());
          return (
            <button
              key={`${entry.kind}:${entry.sourceId}`}
              type="button"
              disabled={!publishable}
              className="flex items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-zinc-300 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-35"
              title={publishable ? "把玩家可见说明发到房间" : "请先在“检查并修正”中填写玩家可见说明"}
              onClick={() => void onPublish(modulePackage, entry)}
            >
              <Eye className="h-3.5 w-3.5 shrink-0 text-sky-300" />
              <span className="min-w-0 flex-1 break-words">{entry.kind === "location" ? "地点" : "人物"}：{entry.name}
                <span className="mt-1 block whitespace-pre-wrap text-emerald-200">{entry.playerDescription?.trim() || "还没有玩家版介绍"}</span>
              </span>
              <span className={published ? "text-emerald-300" : "text-zinc-500"}>{published ? "已公开，可更新" : "尚未公开"}</span>
            </button>
          );
        })}
      </div>
    </section>
  );
}

function ModuleLibraryEntityDirectory({ modulePackage, onLookup }: { modulePackage: ModulePackageV1; onLookup: (id: string) => void }) {
  // 默认只挂载少量快捷入口，避免折叠的书架在切换编辑分区时重绘上千个人物。
  const [expanded, setExpanded] = useState(false);
  const groups = [
    {
      label: "地点",
      items: modulePackage.locations,
    },
    {
      label: "人物",
      items: modulePackage.npcs,
    },
  ];

  return (
    <section
      aria-label={`${modulePackage.metadata.title}人物与地点`}
      className="mt-3 grid gap-2 rounded-md border border-zinc-800 bg-zinc-950/45 p-2.5"
    >
      {groups.map(({ label, items }) => (
        <div key={label} className="grid grid-cols-[3.5rem_minmax(0,1fr)] items-start gap-2">
          <div className="pt-1 text-[11px] font-medium text-brass">{label} {items.length}</div>
          {items.length === 0 ? (
            <div className="pt-1 text-[11px] text-zinc-600">暂无资料</div>
          ) : (
            <div className="flex max-h-20 flex-wrap gap-1 overflow-y-auto pr-1">
              {items.slice(0, expanded ? items.length : 12).map((item) => (
                <button
                  type="button"
                  key={item.id}
                  onClick={() => onLookup(item.id)}
                  className="rounded bg-zinc-900 px-1.5 py-1 text-[11px] leading-none text-zinc-300 hover:text-brass"
                >
                  {item.name}
                </button>
              ))}
              {!expanded && items.length > 12 && <button type="button" className="text-xs text-brass" onClick={() => setExpanded(true)}>查看全部{label}</button>}
            </div>
          )}
        </div>
      ))}
    </section>
  );
}

async function readCompleteManagedAsset(assetId: string, byteLength: number): Promise<Uint8Array> {
  const bytes = new Uint8Array(byteLength);
  let offset = 0;
  while (offset < byteLength) {
    const { bytes: chunk, eof } = await readManagedAssetChunk(
      assetId,
      offset,
      Math.min(64 * 1024, byteLength - offset),
    );
    if (chunk.byteLength === 0) throw new Error(`资源 ${assetId} 在读取完成前返回空分块`);
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
    if (eof && offset !== byteLength) throw new Error(`资源 ${assetId} 长度与模组描述符不一致`);
  }
  return bytes;
}

function safeName(value: string) { return value.replace(/[<>:"/\\|?*]/g, "_"); }

function readableDiagnostic(message: string): string {
  const text = cleanSourceMarkersForDisplay(message)
    .replace(/\b(?:v2|scene|clue|item|npc|location|check|edge|rule|end|path|passage)[_-][a-z0-9_.:-]+\b/giu, "相关资料")
    .replace(/\b(?:[a-z]+_[a-z0-9_.-]+|P\d{3,})\b/giu, "相关资料")
    // 只折叠完整重复项，保留「公寓 301、301暗室」这类首尾重叠的不同候选。
    .replace(/(^|[、，。「」:：])([^、，。「」:：\n]{1,80})(?:[、，]\s*\2)+(?=$|[、，。「」:：])/gu, "$1$2").trim();
  if (/conflicting initial holders/i.test(text)) return "原文对物品的初始位置有不同说法，带团时可按实际情况调整。";
  if (/traceback|validation error|input_value|[a-z]{3,}\s+[a-z]{3,}\s+[a-z]{3,}/iu.test(text) || !/\p{Script=Han}/u.test(text)) {
    return "有些资料还需结合原文确认。";
  }
  return text;
}

const parserContextSchema = z.object({ ambiguousAliases: z.array(z.object({
  alias: z.string(), reason: z.string(),
  candidates: z.array(z.object({ entityId: z.string(), label: z.string() }).strict()).max(2_000),
}).strict()).max(500) }).strict();

function moduleSourceWarnings(modulePackage: ModulePackageV1, parserWarnings: readonly string[] = [], sourceText = ""): string[] {
  const blueprint = extractModuleV2Blueprint(modulePackage);
  const diagnostics = blueprint?.diagnostics;
  const names = moduleEntityDisplayNames(modulePackage);
  const clean = (text: string) => resolveModuleDisplayText(text, names, "相关资料");
  const passages = new Map(blueprint?.passages.map(p => [p.passageId, p]));
  const texts = resolveVerifiedSourceTextMap(modulePackage, sourceText);
  const parserContext = parserContextSchema.safeParse(modulePackage.extensions?.["org.coc-room.parser-context.v1"]);
  const aliasContexts = parserContext.success ? parserContext.data.ambiguousAliases : [];
  const snippet = (text: string) => Array.from(cleanSourceMarkersForDisplay(text).replace(/\s+/gu, " ").trim()).slice(0, 64).join("");
  const context = (ids: string[]) => {
    const locations = new Set<string>();
    for (const id of ids) {
      const passage = passages.get(id);
      if (!passage) continue;
      const heading = passage.headingPath.at(-1);
      const label = (passage.pageNumber ? `第 ${passage.pageNumber} 页` : "") + (heading ? `「${clean(heading)}」` : "");
      const source = texts.get(passage.sourceId);
      // 引文仅来自摘要已核实的来源，解析器备注不能冒充原文。
      const quote = source === undefined ? "" : snippet(source.slice(passage.utf16Start, passage.utf16End));
      const detail = label + (quote ? `：原文「${clean(quote)}」` : "");
      if (detail) locations.add(detail);
      if (locations.size >= 3) break;
    }
    return locations.size ? `（${[...locations].join("、")}）` : "";
  };
  // 只改阅读副本。同名提示按可读称呼去重，原始编号、原因与跨页引用留在蓝图里。
  const warnings = parserWarnings.filter(line => !/^(?:Archive includes|源压缩包|模组包带有|模组包引用|模组蓝图中有|别名「)|可能指向多个对象|conflicting initial holders|已隔离/iu.test(line)).map(clean);
  for (const alias of diagnostics?.ambiguousAliases ?? []) {
    const label = clean(alias.alias);
    const choices = [...new Set(alias.candidateEntityIds.map(id => names.get(id)).filter(name => name && name !== label))];
    // 同名候选即使显示名相同，也保留解析器给出的页码和上下文提示。
    const candidateContext = aliasContexts.find(entry => entry.alias === alias.alias
      && entry.candidates.length === alias.candidateEntityIds.length
      && entry.candidates.every((candidate, index) => candidate.entityId === alias.candidateEntityIds[index]));
    const hints = candidateContext?.candidates.slice(0, 3).map(candidate => clean(candidate.label));
    const detail = hints?.length ? `候选：${hints.join("；")}。${clean(candidateContext!.reason)}`
      : choices.length ? `也可能指${choices.slice(0, 3).join("、")}` : "在不同段落中可能指不同的人或地点";
    warnings.push(`「${label}」${context(alias.passageIds)}${detail}，请结合原文确认。`);
  }
  const associationGuidance = "关联尚未确认，请对照原文检查";
  for (const item of diagnostics?.quarantinedItems ?? []) {
    const name = item.rawId && names.get(item.rawId);
    const subject = name ? `「${name}」` : "这项资料";
    const detail = clean(item.reason);
    // 条件引用保留具体失败原因，再补核对动作；其他隔离问题沿用各自的说明。
    const guidance = item.rawKind === "condition" && !detail.includes(associationGuidance)
      ? `${/[。！？]$/u.test(detail) ? "" : "。"}${associationGuidance}。` : "";
    const reason = /conflicting initial holders/iu.test(item.reason) ? "提到了不同的初始位置，可在带团时调整。"
      : /\p{Script=Han}/u.test(item.reason) ? `：${detail}${guidance}` : `的${associationGuidance}。`;
    warnings.push(subject + context(item.passageIds) + reason);
  }
  for (const warning of diagnostics?.warnings ?? []) warnings.push(clean(warning));
  let sourceImages = { items: [] as ReturnType<typeof moduleSourceImages>["items"], importedCount: 0, pendingCount: 0 };
  try {
    sourceImages = moduleSourceImages(modulePackage);
  } catch {
    warnings.push("原模组的图片清单无法读取。其他资料仍可使用，需要图片时可以重新选择原文件。");
  }
  if (sourceImages.pendingCount > 0) {
    warnings.push(`源压缩包中检测到 ${sourceImages.items.length} 张安全图片，其中 ${sourceImages.pendingCount} 张尚未进入模组资源库。请先在下方预览，需要时再收入备团素材。`);
  } else if (sourceImages.importedCount > 0) {
    warnings.push(`源压缩包的 ${sourceImages.importedCount} 张图片已收入备团素材，暂未向玩家公开。`);
  }
  const packaged = storedCocmodContents(modulePackage);
  if (packaged.boards.length > 0) {
    warnings.push(`模组包带有 ${packaged.boards.length} 个场景画面或地图，已保存在这份备团资料中；启用模组时不会自动复制到房间或公开，再次导出时会原样保留。`);
  }
  if (packaged.assets.length > 0) {
    warnings.push(hasManagedAssetStore()
      ? `模组包引用 ${packaged.assets.length} 个图片或音频资源；启用模组时不会自动绑定或公开。`
      : `模组包引用 ${packaged.assets.length} 个图片或音频资源；目前只能查看附件信息，图片和音频尚未保存到本机。`);
  }
  return warnings;
}

// 心跳仅校准当前进度和计时，不进入处理记录。同一阶段只更新最后一行。
function mergeProgress(current: ParserProgress[], update: ParserProgress): ParserProgress[] {
  const previous = current.at(-1);
  const heartbeat = update.isHeartbeat || update.stage === "waiting" || update.phase === "heartbeat"
    || /\bwaiting\b/i.test(update.message);
  if (heartbeat && !previous) return current;
  const same = previous && (heartbeat || (previous.stage === update.stage && previous.stageLabel === update.stageLabel));
  const next = heartbeat && previous
    ? { ...previous, elapsedMs: update.elapsedMs ?? previous.elapsedMs, fraction: update.fraction ?? previous.fraction }
    : update;
  return [...(same ? current.slice(-5, -1) : current.slice(-4)), next];
}

async function readSelectedPdf(path: string): Promise<Uint8Array> {
  try { return await readFile(path); }
  catch (cause) {
    // 原生解析授权与文件读取授权分开。若桌面端只允许解析，用预填路径让 KP 确认同一原件。
    if (!/forbidden|scope|not allowed|permission denied/iu.test(String(cause))) throw cause;
    const selected = await open({ title: "请确认要随模组保存的 PDF 原件", defaultPath: path,
      multiple: false, filters: [{ name: "PDF", extensions: ["pdf"] }] });
    if (!selected || selected.replace(/\\/g, "/") !== path.replace(/\\/g, "/")) {
      throw new Error("没有读取 PDF 原件。请重试并选择刚才的同一份 PDF。");
    }
    return readFile(selected);
  }
}

async function textFromShelfPdf(bytes: Uint8Array): Promise<string> {
  const [pdfjs, worker] = await Promise.all([import("pdfjs-dist"), import("pdfjs-dist/build/pdf.worker.min.mjs?url")]);
  pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes), isEvalSupported: false });
  try {
    const pdf = await task.promise;
    const pages: string[] = [];
    for (let n = 1; n <= pdf.numPages; n++) {
      const page = await pdf.getPage(n);
      const content = await page.getTextContent();
      const text = content.items.map(item => "str" in item ? item.str + (item.hasEOL ? "\n" : "") : "").join("");
      if (text.trim()) pages.push(`<!-- coc-room-pdf-page:${n} -->\n${text}`);
      page.cleanup();
    }
    if (!pages.length) throw new Error("这份 PDF 没有可提取的文字。");
    return pages.join("\n\n");
  } finally { await task.destroy(); }
}


function withModuleDraftKeeperGuide(pkg: ModulePackageV1, keeperGuide: KeeperGuideV1): ModulePackageV1 {
  return asModulePackageV1View({ ...(extractModuleV2Blueprint(pkg) ?? pkg), keeperGuide });
}

function revisionForSave(pkg: ModulePackageV1, base: number, moduleId = pkg.moduleId, createdAt = pkg.metadata.createdAt) {
  const original = extractModuleV2Blueprint(pkg) ?? pkg;
  return asModulePackageV1View(anyModulePackageSchema.parse({
    ...original, moduleId, revision: base + 1,
    metadata: { ...original.metadata, createdAt, updatedAt: new Date().toISOString() },
  }));
}

// 兼容不带原文的旧版导入，保留包内已有的版本号。
function nextModuleRevision(candidate: ModulePackageV1, modules: ModulePackageV1[]) {
  const existing = modules.find(pkg => pkg.moduleId === candidate.moduleId);
  return revisionForSave(candidate, Math.max(candidate.revision - 1, existing?.revision ?? 0),
    candidate.moduleId, existing?.metadata.createdAt);
}
