import { sessionCanKeep, sessionCanUseHumanKeeperWorkbench } from "../components/room/v2/table-authority-ui";
import { RoomModuleUpgradeBanner } from "../components/room/v2/PreGameSetupTable";
import { cleanSourceMarkersForDisplay, resolveVerifiedSourceTextMap, type ModuleSourceJumpTarget } from "../lib/module-source-slicer";
import { ModuleSourceReaderPane } from "../components/module/ModuleSourceReaderPane";
import { z } from "zod";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ChangeEvent, type SetStateAction } from "react";
import { BookOpen, Check, Code2, Download, Eye, FlaskConical, History, LayoutList, Loader2, Play, Save, Square, Trash2, Upload } from "lucide-react";
import {
  anyModulePackageSchema,
  asModulePackageV1View,
  deriveRoomWorldState,
  extractModuleV2Blueprint,
  modulePackageSchema,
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
  createCocmodPackage,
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
    throw new Error("无法无损读取模组原文。请确认文件使用 UTF-8、UTF-16 或 GB18030，或另存为带 BOM 的 UTF-16 后重试。");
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
  draft: string;
  jsonBaseline?: { text: string; dirty: boolean };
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
  const pkg = saved.lastValidPackage ? asModulePackageV1View(saved.lastValidPackage) : undefined;
  const target = reExtractionTargetSchema.safeParse(saved.reExtractionTarget);
  // 旧检查点可能同时含上一版草稿和待解析原文。两者不能互相替代，也不能用新版默认模式覆盖 aid。
  const staged = saved.stagedSource;
  const fileName = staged?.fileName?.trim() ? staged.fileName : staged?.selectedFileName;
  const pendingSource = saved.sourcePending === true && Boolean(saved.stagedSource?.rawText?.trim()
    || staged?.nativeSourcePath?.trim() || fileName?.trim());
  const invalidJson = saved.rawJsonBuffer !== null && !saved.isJsonValid;
  return {
    checkpoint: saved, workshopOpen: pendingSource || saved.workshopOpen === true,
    generateGuide: saved.stagedSource ? saved.stagedSource.mode === "reference" : saved.generateGuide !== false,
    enableAiAdjudication: saved.enableAiAdjudication !== false,
    reExtractionTarget: target.success ? target.data : undefined,
    candidateGuide: saved.candidateGuide !== false, candidateMock: saved.candidateMock === true,
    sourceName: fileName || staged?.nativeSourcePath?.split(/[\\/]/).at(-1) || "新模组.md", sourceText: staged?.rawText ?? "",
    sourcePath: saved.stagedSource?.nativeSourcePath, sourcePending: saved.sourcePending === true,
    pdfPageSelection: saved.stagedSource?.pdfSelectedPages?.join(", ") ?? "", pdfVisualPages: [],
    draft: saved.rawJsonBuffer ?? (pkg ? stringifyModuleDraft(pkg) : ""),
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
  const parsed = safeParseModuleDraftJson(state.draft);
  const pkg = parsed?.success ? extractModuleV2Blueprint(parsed.data) ?? parsed.data : state.checkpoint.lastValidPackage;
  // JSON 全选删除仍是一次编辑。空字符串和没有草稿的 null 必须分开，否则刷新会丢失输入。
  const rawJsonBuffer = state.draft || (state.workspaceMode === "json" && state.draftDirty ? "" : null);
  state.checkpoint = {
    ...state.checkpoint, moduleId: pkg?.moduleId ?? state.checkpoint.moduleId, updatedAt: new Date().toISOString(),
    baseRevision: state.checkpoint.baseRevision ?? pkg?.revision ?? null, activeStep: state.activeStep,
    reviewSection: state.workspaceMode === "browse" ? "guide" : state.workspaceMode,
    workshopOpen: state.workshopOpen, generateGuide: state.generateGuide, enableAiAdjudication: state.enableAiAdjudication,
    reExtractionTarget: state.reExtractionTarget, candidateGuide: state.candidateGuide, candidateMock: state.candidateMock,
    stagedSource: { ...state.checkpoint.stagedSource, mode: state.generateGuide ? "reference" : "aid",
      rawText: state.sourceText, nativeSourcePath: state.sourcePath, fileName: state.sourceName,
      pdfSelectedPages: readPdfPageSelection(state.pdfPageSelection) ?? state.checkpoint.stagedSource?.pdfSelectedPages },
    rawJsonBuffer, rawJsonRevision: state.checkpoint.rawJsonBuffer === rawJsonBuffer ? state.checkpoint.rawJsonRevision : state.checkpoint.rawJsonRevision + 1,
    isJsonValid: rawJsonBuffer === null || Boolean(parsed?.success), lastValidPackage: pkg, reparseCandidate: state.reparseCandidate ? extractModuleV2Blueprint(state.reparseCandidate) ?? state.reparseCandidate : null,
    guideNoteDrafts: state.guideNoteDrafts, draftSourceText: state.draftSourceText, draftDirty: state.draftDirty,
    draftOrigin: state.draftOrigin, sourcePending: state.sourcePending, warnings: state.warnings,
    candidateSourceText: state.candidateSourceText, candidateWarnings: state.candidateWarnings,
  };
  for (const [key, item] of workspaceMemory) {
    if (item === state && key !== moduleWorkspaceKey(state.checkpoint)) workspaceMemory.delete(key);
  }
  workspaceMemory.set(moduleWorkspaceKey(state.checkpoint), state);
  const result = workspaceStorage().trySave(state.checkpoint, { activate: state === activeWorkspace });
  state.storageError = result.ok ? undefined : `草稿检查点未能保存：${result.error.message}`;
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
    if (!["progress", "busy", "parsing", "savingDraft", "parseStopping", "parserNotice", "workflowError", "guideBusy", "guideError", "pdfVisualPages", "sourceFile"].includes(field)) persistWorkspace(state);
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
  const [verifiedDraft, setVerifiedDraft] = useState<{ session: RoomSessionV2; draft: string; source: string }>();
  const [unavailable, setUnavailable] = useState<string>();
  const [jump, setJump] = useState<{ workspace: ModuleWorkspaceState; target: ModuleSourceJumpTarget }>();
  const workbenchContainerRef = useRef<HTMLDivElement>(null);
  const [readerDrawer, setReaderDrawer] = useState(true);
  const previousWorkspace = useRef<ModuleWorkspaceState>();
  const suspendedSource = useRef<ModuleWorkspaceState>();
  const [pdfPageSelection, setPdfPageSelection] = useWorkspaceField(workspace, "pdfPageSelection");
  const [pdfVisualPages, setPdfVisualPages] = useWorkspaceField(workspace, "pdfVisualPages");
  const [draft, setDraft] = useWorkspaceField(workspace, "draft");
  const guideTaskRef = useRef<AbortController>();
  const [guideBusy, setGuideBusy] = useWorkspaceField(workspace, "guideBusy");
  const [guideError, setGuideError] = useWorkspaceField(workspace, "guideError");
  const { draftSourceText } = workspace;
  const [draftDirty, setDraftDirty] = useWorkspaceField(workspace, "draftDirty");
  const [draftOrigin, setDraftOrigin] = useWorkspaceField(workspace, "draftOrigin");
  const [recoveryDraft, setRecoveryDraft] = useState<StoredModuleDraft>();
  const recoveryDraftRef = useRef(recoveryDraft);
  recoveryDraftRef.current = recoveryDraft;
  const [recoveryChecked, setRecoveryChecked] = useState(false);
  const [draftRecoveryNotice, setDraftRecoveryNotice] = useState<string>();
  const [selectedModuleId, setSelectedModuleId] = useWorkspaceField(workspace, "selectedModuleId");
  const [selectedRevision, setSelectedRevision] = useWorkspaceField(workspace, "selectedRevision");
  const [moduleHistories, setModuleHistories] = useState<Record<string, StoredModule[]>>({});
  const [workspaceMode, setWorkspaceMode] = useWorkspaceField(workspace, "workspaceMode");
  const [libraryLookup, setLibraryLookup] = useState<{ moduleId: string; revision: number; entityId: string; sequence: number }>();
  const [progress, setProgress] = useWorkspaceField(workspace, "progress");
  const [warnings, setWarnings] = useWorkspaceField(workspace, "warnings");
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
  const hasUnsavedWork = draftDirty || Boolean(workspace.reparseCandidate) || parsing || guideBusy || (sourcePending && hasSource);
  const unsavedWorkRef = useRef(hasUnsavedWork);
  const parsedDraft = useMemo(() => safeParseModuleDraftJson(draft), [draft]);
  const draftBlueprint = parsedDraft?.success ? extractModuleV2Blueprint(parsedDraft.data) : undefined;
  const isMockDraft = draftOrigin === "mock" || Boolean(
    parsedDraft?.success && getModuleParserProvenance(parsedDraft.data)?.provider === "mock",
  );
  const isTrialSampleDraft = isWebTrial && parsedDraft?.success && isWebTrialSample(parsedDraft.data);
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
  const [reparseCandidate, setReparseCandidate] = useWorkspaceField(workspace, "reparseCandidate");
  const [guideNoteDrafts, setGuideNoteDrafts] = useWorkspaceField(workspace, "guideNoteDrafts");
  const pdfSelectedPages = readPdfPageSelection(pdfPageSelection);
  const currentPackage = parsedDraft?.success ? parsedDraft.data : undefined;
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
  const editingV2 = Boolean(draftBlueprint) || (!parsedDraft?.success && workspace.checkpoint.lastValidPackage?.schemaVersion === 2);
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
  useLayoutEffect(() => {
    const container = workbenchContainerRef.current;
    if (!container || !jumpTarget) return;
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
  }, [jumpTarget, roomTarget]);
  const summary = useMemo(() => currentPackage
    ? extractParserAdjudicationSummary(draftBlueprint ?? currentPackage).map(readableDiagnostic) : [], [currentPackage, draftBlueprint]);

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
    const next = target ? workspace : createWorkspace();
    if (target) next.priorSource = { sourceName, sourceText, sourcePath, sourceFile, pdfPageSelection, pdfVisualPages,
      reExtractionTarget: workspace.reExtractionTarget };
    Object.assign(next, {
      workshopOpen: true, reExtractionTarget: target, activeStep: "source",
      generateGuide: true, enableAiAdjudication: true, workflowError: undefined,
      sourceName: "新模组.md", sourceText: "", sourceFile: undefined, sourcePath: undefined,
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


  const rememberHistory = useCallback((moduleId: string, history: StoredModule[]) => {
    setModuleHistories((current) => ({ ...current, [moduleId]: history }));
  }, []);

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
    const all = await repository.listModules({ latestOnly: false });
    const grouped = all.reduce<Record<string, StoredModule[]>>((history, item) => {
      (history[item.package.moduleId] ??= []).push(item);
      return history;
    }, {});
    setModuleHistories(grouped);
    return latest;
  }, [setModules]);

  const showStoredModule = useCallback((stored: StoredModule, exact = false) => {
    persistWorkspace(workspace);
    let restored: ModuleWorkspaceState | undefined;
    const storedDraft = stringifyModuleDraft(stored.package);
    try {
      const candidate = workspaceStorage().getActive(stored.package.moduleId);
      // 房间再次进入同一版可复用干净副本，未保存的编辑另存保留，不能当成桌上的正式版。
      if (candidate?.baseRevision === stored.package.revision) {
        const cached = workspaceMemory.get(moduleWorkspaceKey(candidate)) ?? createWorkspace(candidate);
        // 持久化失败时，内存和磁盘可能不同。核验最终会展示的那份内容。
        if (!exact || (!cached.draftDirty && !cached.sourcePending && !cached.workshopOpen && !cached.reparseCandidate
          && cached.draft === storedDraft && cached.draftSourceText === stored.sourceText)) restored = cached;
      }
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    const next = restored ?? createWorkspace();
    if (!restored) {
      Object.assign(next, { draft: storedDraft, draftSourceText: stored.sourceText,
        selectedModuleId: stored.package.moduleId, selectedRevision: stored.package.revision,
        workspaceMode: "browse", activeStep: "saved", warnings: moduleSourceWarnings(stored.package) });
      next.checkpoint.baseRevision = stored.package.revision;
    }
    next.workshopOpen = false;
    if (exact) next.workspaceMode = "browse";
    if (exact && sessionV2 && !sessionV2.isHost) {
      setVerifiedDraft({ session: sessionV2, draft: next.draft, source: next.draftSourceText });
    }
    setUnavailable(undefined);
    setJump(undefined);
    workspaceMemory.set(moduleWorkspaceKey(next.checkpoint), next);
    activeWorkspace = next;
    persistWorkspace(next);
    setLibraryLookup(undefined);
    notifyWorkspace();
    setError(undefined);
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
      showStoredModule(stored, Boolean(authoritative));
      if (entityId) setLibraryLookup({ moduleId: modulePackage.moduleId, revision: modulePackage.revision, entityId, sequence: performance.now() });
      rememberHistory(
        modulePackage.moduleId,
        await repository.listModules({ moduleId: modulePackage.moduleId, latestOnly: false }),
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [confirmReplaceDraft, readActiveKeeperModule, rememberHistory, showStoredModule]);

  useEffect(() => {
    let cancelled = false;
    void getRepository().then(async (repository) => {
      const entries = await Promise.all(modules.map(async (modulePackage) => [
        modulePackage.moduleId,
        await repository.listModules({ moduleId: modulePackage.moduleId, latestOnly: false }),
      ] as const));
      if (!cancelled) setModuleHistories(Object.fromEntries(entries));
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
    if (roomTarget || unavailable || workshop || editingJson || !recoveryChecked || recoveryDraft || selectedModuleId || draft.trim() || modules.length === 0) return;
    let cancelled = false;
    void getRepository().then(async (repository) => {
      let reference = pendingRoomModule;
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
    if (!recoveryChecked || !draftDirty || !parsedDraft?.success) return;
    if (recoveryDraft) {
      // The single recovery slot still holds an unrestored draft. Overwriting
      // it here would silently destroy the keeper's only copy, so keep it and
      // say plainly that the current edits have no recovery point yet.
      setDraftRecoveryNotice("本机恢复点仍保留着上次未恢复的草稿；当前修改不会自动留恢复点，请尽快正式保存。");
      return;
    }
    const modulePackage = parsedDraft.data;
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
            setDraftRecoveryNotice("草稿恢复点已保存到本机");
          }
        })
        .catch(() => {
          if (recoveryGeneration === draftRecoveryGenerationRef.current) {
            setDraftRecoveryNotice("草稿恢复点暂时未能保存；请尽快确认并保存备团资料");
          }
        });
    }, 500);
    return () => globalThis.clearTimeout(timer);
  }, [draftDirty, draftSourceText, isMockDraft, parsedDraft, persistDraftRecovery, recoveryChecked, recoveryDraft, sourceName, warnings]);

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
    setDraftRecoveryNotice("已恢复上次未保存的草稿；它仍未进入正式模组库");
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
      if (typeof source !== "string" && (info.size < 1 || info.size > maximum)) throw new Error(`文件为空或超过 ${maximum / 1024 / 1024} MiB 上限`);
      if (!confirmReplaceDraft("放入新的原文")) return;
      const text = /\.(txt|md|markdown)$/i.test(name)
        ? "path" in info ? info.text ?? "" : decodeBrowserModuleSource(new Uint8Array(await info.arrayBuffer()))
        : "";
      setPdfVisualPages([]);
      setPdfPageSelection("");
      setSourceName(name);
      setSourceText(text);
      setSourceFile(typeof source === "string" ? undefined : source);
      setSourcePath(!/\.(txt|md|markdown)$/i.test(name) && "path" in info ? info.path : undefined);
      setSourcePending(true);
      setSourceNotice(`已选择：${name}（只在本次整理中使用）`);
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
      setWorkflowError({ step: "source", message: "当前网页没有本地 AI 安全桥，不能渲染 PDF 页面。请改用 KP 开发页或桌面端。" });
      return;
    }
    const pdfSource = sourcePath ?? sourceFile;
    if (!pdfSource || !/\.pdf$/i.test(typeof pdfSource === "string" ? pdfSource : pdfSource.name)) return;
    const pageNumbers = pdfSelectedPages;
    if (!pageNumbers?.length) {
      return setWorkflowError({ step: "source", message: "请输入 1–4 个有效页码，用逗号分隔" });
    }
    const task: ActiveParseTask = { id: Date.now(), controller: new AbortController(), stopped: false };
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

  // 首次提取和采用新候选共用同一提交点，先保留可恢复的完整蓝图，再生成主持导引。
  const acceptExtraction = async (pkg: ModulePackageV1, normalizedText: string, notices: string[],
    mock: boolean, withGuide: boolean, task: ActiveParseTask) => {
    Object.assign(workspace, {
      workshopOpen: false, draft: stringifyModuleDraft(pkg), draftSourceText: normalizedText, draftDirty: true, jsonBaseline: undefined,
      draftOrigin: mock ? "mock" : "parsed", selectedModuleId: pkg.moduleId, selectedRevision: pkg.revision,
      sourcePending: false, workspaceMode: "browse", activeStep: "review", guideNoteDrafts: {},
      warnings: notices, reparseCandidate: null, candidateSourceText: undefined, candidateWarnings: undefined,
      parserNotice: undefined, guideError: undefined, priorSource: undefined,
    } satisfies Partial<ModuleWorkspaceState>);
    task.hasParsedResult = true;
    persistWorkspace(workspace);
    notifyWorkspace();
    if (withGuide && !mock) await generateKeeperReference(pkg, normalizedText, notices, task.controller);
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
      return setWorkflowError({ step: "parse", message: "当前网页没有本地 AI 安全桥，不能执行真实模组整理。你仍可导入已整理的 .cocmod，或使用下面的模拟结果检查界面。" });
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
    const options = { generateGuide, enableAiAdjudication, target: workspace.reExtractionTarget };
    const task: ActiveParseTask = {
      id: Date.now(),
      controller: new AbortController(),
      stopped: false,
    };
    activeParseTaskRef.current = task;
    setBusy(true); setParsing(true); setParseStopping(false); setParserNotice(undefined); setWorkflowError(undefined); setProgress([]); setGuideError(undefined);
    setPreparationStage("parse");
    try {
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
            setProgress((current) => [...current, update]);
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
      setProgress(updates);
      if (failure) throw new Error(describeParserFailure(failure));
      if (!result) throw new Error("解析器没有返回结构化模组");
      const sourceAttachments = (result.sourceAttachments ?? []).filter((attachment) => (
        attachment.kind === "image"
          && /^[a-f0-9]{64}$/iu.test(attachment.sha256)
          && Number.isInteger(attachment.byteLength) && attachment.byteLength > 0
          && Number.isInteger(attachment.width) && attachment.width > 0
          && Number.isInteger(attachment.height) && attachment.height > 0
          && /^image\/(?:png|jpeg|webp|gif)$/u.test(attachment.mediaType)
      ));
      const moduleWithVisualSelection = asModulePackageV1View({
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
      const resultWarnings = moduleSourceWarnings(moduleWithVisualSelection, result.warnings ?? []);
      if (options.target) {
        const latest = await (await getRepository()).getModule(options.target.moduleId);
        if (task.stopped || activeParseTaskRef.current !== task) return;
        const candidate = nextModuleRevision(moduleWithVisualSelection, latest ? [latest.package] : [],
          options.target, sessionV2?.world.activeModule ?? activeRoomModule);
        workspace.candidateSourceText = normalizedText;
        workspace.candidateWarnings = resultWarnings;
        workspace.candidateGuide = options.generateGuide;
        workspace.candidateMock = mock;
        workspace.workshopOpen = false;
        workspace.sourcePending = false;
        workspace.activeStep = "review";
        setReparseCandidate(candidate);
        return;
      }
      await acceptExtraction(moduleWithVisualSelection, normalizedText, resultWarnings, mock, options.generateGuide, task);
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

  const generateKeeperReference = async (modulePackage: ModulePackageV1, text: string, notices: string[], automatic?: AbortController) => {
    const controller = automatic ?? new AbortController();
    if (!automatic) guideTaskRef.current = controller;
    setGuideBusy(true);
    setGuideError(undefined);
    let expectedDraft = workspace.draft;
    const saveRecovery = (pkg: ModulePackageV1) => persistDraftRecovery({
      draftId: ACTIVE_MODULE_DRAFT_ID, package: pkg, sourceText: text, sourceName,
      warnings: notices, updatedAt: new Date().toISOString(),
    });
    try {
      if (automatic) await saveRecovery(modulePackage);
      if (controller.signal.aborted) throw new Error("主持引导已停止");
      await prepareKeeperGuide({ modulePackage, sourceText: text, provider: parserProvider, model, signal: controller.signal,
        onPartial: async (keeperGuide) => {
          if (controller.signal.aborted) throw new Error("主持引导已停止");
          if (workspace.draft !== expectedDraft) throw new Error("资料在生成期间已改变，请基于当前内容继续整理；你的修改没有被覆盖。");
          const prepared = withModuleDraftKeeperGuide(modulePackage, keeperGuide);
          expectedDraft = stringifyModuleDraft(prepared);
          setDraft(expectedDraft);
          setDraftDirty(true);
          await saveRecovery(prepared);
        },
      });
    } catch (cause) {
      setGuideError(controller.signal.aborted
        ? "主持引导已停止；提取完成的资料与原文已保留，可以稍后补全。"
        : `资料已保留，主持引导未完成：${cause instanceof Error ? cause.message : String(cause)}`);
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
    setParserNotice("正在停止本次整理并清理本地 AI 任务…");
    task.controller.abort();
    // On desktop the parse runs in a native sidecar that ignores the fetch
    // signal; ask the backend to terminate it. Even if that request fails,
    // this task is already marked stopped, so its late result is discarded.
    if (window.__TAURI_INTERNALS__) void invoke("cancel_module_parse").catch(() => undefined);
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

  const saveDraft = async () => {
    setSavingDraft(true);
    setWorkflowError(undefined);
    try {
      const candidate = parseModuleDraftJson(draft);
      const repository = await getRepository();
      const storedModules = await repository.listModules();
      const active = sessionV2?.world.activeModule ?? activeRoomModule;
      const target = workspace.reExtractionTarget ?? (workspace.checkpoint.baseRevision && candidate.moduleId === active?.moduleId
        ? { moduleId: candidate.moduleId, baseRevision: workspace.checkpoint.baseRevision } : undefined);
      const modulePackage = nextModuleRevision(candidate, storedModules.map(item => item.package), target, active);
      if (hasManagedAssetStore()) {
        for (const item of moduleSourceImages(modulePackage).items) {
          if (!item.importedAsset) continue;
          await addManagedAssetReference({
            assetId: item.importedAsset.assetId,
            ownerType: "module",
            ownerId: modulePackage.moduleId,
            ownerRevision: modulePackage.revision,
            slot: `source-image:${item.sha256}`,
          });
        }
      }
      await repository.saveModule({ package: modulePackage, sourceText: draftSourceText });
      workspace.reExtractionTarget = undefined;
      offerRoomUpgrade(modulePackage, active);
      // Only clear the recovery slot when it belongs to the draft that was
      // just saved; a pending, unrestored recovery draft must survive.
      if (!recoveryDraft) await invalidateDraftRecovery(modulePackage.moduleId);
      await refreshLibrary();
      workspace.checkpoint.baseRevision = modulePackage.revision;
      workspace.jsonBaseline = undefined;
      setDraft(stringifyModuleDraft(modulePackage));
      setDraftDirty(false);
      setPreparationStage("saved");
      setDraftOrigin("stored");
      setSelectedModuleId(modulePackage.moduleId);
      setSelectedRevision(modulePackage.revision);
      setWorkspaceMode("browse");
      setWorkflowError(undefined);
    } catch (cause) {
      setWorkflowError({ step: "review", message: cause instanceof Error ? cause.message : String(cause) });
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
    await repository.saveModule({ package: modulePackage, sourceText }, restoring ? "restore" : undefined);
    await options.linkAssets?.(modulePackage);
    offerRoomUpgrade(modulePackage, base);
    await refreshLibrary();
    showStoredModule({ package: modulePackage, sourceText });
    setWorkflowError(undefined);
    return modulePackage;
  };

  const importLegacyPackageContent = async (content: string) => {
    try {
      if (new TextEncoder().encode(content).byteLength > 16 * 1024 * 1024) {
        throw new Error("JSON 模组包超过 16 MiB，已拒绝导入");
      }
      const raw = JSON.parse(content);
      const candidate = raw?.schemaVersion === 2
        ? asModulePackageV1View(modulePackageV2Schema.parse(raw))
        : parseLegacyCocmodJson(content);
      await saveImportedModule(candidate);
      setWarnings(moduleSourceWarnings(candidate));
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
          throw new Error("备份中缺少模组所引用的画布或附件，模组未导入。");
        }
      }
      const enriched = imported.sourceText === undefined || hasPackagedContents ? withStoredCocmodContents(imported.module, {
        boards: imported.boards,
        assets: imported.assets.map(({ bytes: _bytes, ...asset }) => asset),
        vectors: imported.vectors,
      }) : imported.module;
      await saveImportedModule(enriched, {
        backupSource: imported.sourceText,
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
      setWarnings(moduleSourceWarnings(enriched));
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
      setError(`模组包超过 ${binaryPackage ? "512 MiB" : "16 MiB"}，已拒绝导入`);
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
      const saved = includeSource ? await (await getRepository()).getModule(modulePackage.moduleId, modulePackage.revision) : undefined;
      if (includeSource && !saved) throw new Error("这份模组版本已不存在，请刷新模组库。");
      const stored = storedCocmodContents(modulePackage);
      if (stored.assets.length > 0 && !hasManagedAssetStore()) {
        throw new Error("无法读取本机附件，请在保存这份附件的浏览器或桌面端导出。");
      }
      const assets = await Promise.all(stored.assets.map(async (asset) => ({
        ...asset,
        bytes: await readCompleteManagedAsset(asset.assetId, asset.byteLength),
      })));
      const content = await createCocmodPackage(modulePackage, { boards: stored.boards, assets, sourceText: saved?.sourceText, vectors: stored.vectors });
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
    if (currentRoom || hasUnsavedWork || savingDraft) return;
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
      setError("该条目没有经过确认的玩家可见正文；请先在结构化编辑中填写玩家可见文本或手记正文");
      return;
    }
    if (!window.confirm(`确认向全房间永久公开“${content.title}”？公开事件无法撤回。`)) return;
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
      setError(`“${input.name}”尚未填写玩家可见描述；为避免泄漏 KP 内容，已拒绝发布。`);
      return;
    }
    if (!window.confirm(`确认把“${input.name}”的玩家可见介绍发到房间？请先确认文字中没有尚未揭晓的秘密；发送后无法收回。`)) return;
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
    && (item.draftDirty || item.sourcePending || item.parsing || item.reparseCandidate));
  const showSavedHandoff = !workshop && !unavailable && !hasUnsavedWork && !sourcePending && parsedDraft?.success;
  const pendingUpgrade = roomModuleUpgrade && roomModuleUpgrade.roomId === currentRoom?.id
    && roomModuleUpgrade.selection.moduleId === currentPackage?.moduleId
    && roomModuleUpgrade.selection.revision === currentPackage.revision;
  const roomHandoff = showSavedHandoff && (
    <section aria-label="模组已保存" className="flex flex-wrap items-center gap-3 text-xs text-emerald-200">
      <Check className="h-4 w-4" />备团资料已保存
      {canManageRoomModule && (isActiveRoomModule(parsedDraft.data)
        ? <Button onClick={() => setActiveView("room")}><Play className="mr-2 h-4 w-4" />回到现场</Button>
        : pendingUpgrade && sessionV2
          ? <RoomModuleUpgradeBanner session={sessionV2} disabled={switchingModule} />
          : <Button disabled={savingDraft || switchingModule || roomModuleUpgrade?.applying}
              aria-label={`${sessionV2 ? "用于本次跑团并回到现场" : "用于本次跑团"}：${parsedDraft.data.metadata.title}`}
              onClick={() => void switchModule(parsedDraft.data)}>
              <Play className="mr-2 h-4 w-4" />{sessionV2 ? "用于本次跑团并回到现场" : "用于本次跑团"}
            </Button>)}
    </section>
  );

  if (roomTarget) return <p role="status" className="p-6">正在读取《{roomTarget.title}》第 {roomTarget.revision} 版…</p>;
  return (
    <div ref={workbenchContainerRef} className={jumpTarget && !readerDrawer ? "grid h-full min-h-0 w-full min-w-0 grid-cols-[minmax(0,1fr)_clamp(380px,42%,460px)] items-start gap-4" : "h-full w-full min-w-0"}>
      <div className="h-full min-h-0 w-full min-w-0 overflow-y-auto overscroll-contain p-4 lg:p-6">
      <div className="grid w-full min-w-0 grid-cols-1 gap-4">
        <header ref={workspaceRef} className="flex scroll-mt-4 flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <h1 className="font-serif text-2xl text-ink">{workshop ? "导入与解析模组" : "KP 备团台"}</h1>
            {!unavailable && targetPackage && <p className="mt-1 break-words text-sm text-brass">
              《{targetPackage.metadata.title}》{draftDirty ? " · 审校草稿" : ` · 第 ${targetPackage.revision} 版`}
            </p>}
          </div>
          {workshop ? (draft || editingJson || modules.length > 0 || previousWorkspace.current) &&
            <Button disabled={busy || sourceLoading} variant="secondary" onClick={closeWorkshop}>返回备团台</Button>
            : <div className="flex flex-wrap gap-2">
              {!unavailable && currentPackage && !currentRoom &&
                <Button disabled={hasUnsavedWork || savingDraft} onClick={() => startNewRoomWithModule(currentPackage)}>🚀 以此模组开团</Button>}
              {!unavailable && currentPackage && !draftDirty && isActiveRoomModule(currentPackage) &&
                <span className="self-center text-sm text-emerald-200">本桌正在使用</span>}
              <Button variant="secondary" disabled={busy || guideBusy || savingDraft} onClick={() => openWorkshop()}>+ 导入/解析新模组</Button>
              {!isWebTrial && !unavailable && targetPackage &&
                <Button variant="secondary" disabled={busy || guideBusy || savingDraft || Boolean(reparseCandidate)}
                  onClick={() => openWorkshop({ moduleId: targetPackage.moduleId, baseRevision: targetPackage.revision })}>
                  🔄 重新上传原文提取新版本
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
        {suspendedWorkspaces.length > 0 && <section aria-label="已挂起的模组工作区" className="flex flex-wrap gap-2">
          {suspendedWorkspaces.map((item) => <Button key={moduleWorkspaceKey(item.checkpoint)} variant="secondary" disabled={savingDraft} onClick={() => {
            setUnavailable(undefined); setJump(undefined); persistWorkspace(workspace); activeWorkspace = item; persistWorkspace(item); notifyWorkspace();
          }}>继续草稿：{item.checkpoint.lastValidPackage?.metadata.title ?? item.sourceName}{item.parsing ? "（解析中）" : ""}</Button>)}
        </section>}
        <div className={workshop || jumpTarget ? "grid w-full min-w-0 grid-cols-1 gap-4" : "grid min-w-0 gap-5 xl:grid-cols-[320px_minmax(0,1fr)]"}>
          {!jumpTarget && <div className="grid min-w-0 content-start gap-5">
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
            {!workshop && <Panel id={preparationTarget("saved")} tabIndex={-1} role="region" aria-label="我的备团资料" className="grid max-h-[65vh] content-start gap-3 overflow-y-auto xl:max-h-[calc(100dvh-12rem)]">
              <h2 className="font-semibold">我的备团资料</h2>
              {modules.length > 0 && <p className="text-xs leading-5 text-zinc-400">已保存的资料可直接打开，无需再次整理或导入。</p>}
              {modules.length === 0 && <p className="text-xs text-zinc-400">本机暂无已保存的版本。</p>}
              {modules.map((modulePackage) => {
                const history = moduleHistories[modulePackage.moduleId]
                  ?? [{ package: modulePackage, sourceText: "" }];
                const activeLatest = isActiveRoomModule(modulePackage);
                return (
                  <div
                    key={modulePackage.moduleId}
                    aria-label={`已保存模组：${modulePackage.metadata.title}`}
                    aria-current={selectedModuleId === modulePackage.moduleId ? "true" : undefined}
                    className={`rounded-lg border bg-zinc-900 p-3 ${selectedModuleId === modulePackage.moduleId ? "border-brass/60" : "border-zinc-800"}`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="font-medium text-ink">{modulePackage.metadata.title}</div>
                      <div className="flex shrink-0 flex-wrap justify-end gap-1">
                        {activeLatest && <span className="rounded bg-emerald-950 px-1.5 py-0.5 text-[10px] text-emerald-300">房间使用中</span>}
                      </div>
                    </div>
                    <div className="mt-1 text-xs text-zinc-500">{modulePackage.scenes.length} 场景 · {modulePackage.locations.length} 地点 · {modulePackage.npcs.length} NPC</div>
                    <ModuleLibraryEntityDirectory modulePackage={modulePackage} onLookup={id => void openModule(modulePackage, id)} />
                    <div className="mt-3 flex flex-wrap gap-1">
                      <Button variant="secondary" className="h-8 px-2" onClick={() => void openModule(modulePackage)}>
                        <BookOpen className="mr-1.5 h-3.5 w-3.5" />查看资料
                      </Button>
                      {!currentRoom && !hasUnsavedWork && <Button aria-label={`用这份模组开新团：${modulePackage.metadata.title}`} className="h-8 px-2 text-xs" onClick={() => startNewRoomWithModule(modulePackage)}><Play className="mr-1 h-3.5 w-3.5" />用它开新团</Button>}
                    </div>
                    <details aria-label={`${modulePackage.metadata.title}历史与管理`} className="mt-3 border-t border-zinc-800 pt-2">
                      <summary className="flex cursor-pointer items-center gap-1.5 text-xs text-zinc-500 hover:text-zinc-300">
                        <History className="h-3.5 w-3.5" />历史版本、导出与删除
                      </summary>
                      <div className="mt-2 grid gap-1.5">
                        {history.map((stored) => {
                          const revision = stored.package.revision;
                          const selected = selectedModuleId === modulePackage.moduleId && selectedRevision === revision;
                          const active = isActiveRoomModule(stored.package);
                          return (
                            <div key={revision} className={`flex items-center gap-1 rounded border px-2 py-1.5 ${selected ? "border-brass/40 bg-brass/5" : "border-zinc-800 bg-zinc-950"}`}>
                              <div className="min-w-0 flex-1">
                                <div className="text-xs text-zinc-300">第 {revision} 版{revision === modulePackage.revision ? " · 最新" : ""}{active ? " · 房间使用中" : ""}</div>
                                <div className="truncate text-[10px] text-zinc-600">{new Date(stored.package.metadata.updatedAt).toLocaleString("zh-CN", { hour12: false })}</div>
                              </div>
                              <Button aria-label={`打开${stored.package.metadata.title} v${revision}`} title="打开这一版" variant="ghost" className="h-7 px-1.5" onClick={() => void openModule(stored.package)}><BookOpen className="h-3.5 w-3.5" /></Button>
                              <Button aria-label={`导出${stored.package.metadata.title} v${revision}`} title="导出这一版" variant="ghost" className="h-7 px-1.5" onClick={() => void exportPackage(stored.package)}><Download className="h-3.5 w-3.5" /></Button>
                              <Button aria-label={`备份${stored.package.metadata.title} v${revision}（含已保存原文）`} title="将这一版已保存的原文、备团资料和附件带到另一台设备，在模组库导入即可恢复" variant="ghost" className="h-7 px-1.5" onClick={() => void exportPackage(stored.package, true)}>迁移备份</Button>
                              <Button aria-label={`删除${stored.package.metadata.title} v${revision}`} title="删除这一版" variant="ghost" className="h-7 px-1.5 text-red-400" onClick={() => void removeRevision(stored.package)}><Trash2 className="h-3.5 w-3.5" /></Button>
                            </div>
                          );
                        })}
                        <Button aria-label={`删除整个模组：${modulePackage.metadata.title}`} variant="ghost" className="mt-1 justify-start text-xs text-red-400" onClick={() => void removeModule(modulePackage.moduleId)}><Trash2 className="mr-1.5 h-3.5 w-3.5" />删除这份模组及全部历史版本</Button>
                      </div>
                    </details>
                  </div>
                );
              })}
            </Panel>}
            {workshop && !isWebTrial &&
              <Panel aria-label="模组解析步骤" className="grid gap-4 border-0">
              {workspace.reExtractionTarget && <p className="text-sm text-brass">正在为《{targetPackage?.metadata.title}》提取新版本。采用前会保留当前稿。</p>}
              <details className="rounded-lg border border-zinc-800 p-3">
                <summary className="cursor-pointer text-sm text-brass">高级选项</summary>
                <fieldset disabled={busy || parsing || guideBusy || savingDraft} className="mt-3 grid gap-3 text-sm text-zinc-300">
                  <label><input type="checkbox" checked={generateGuide} onChange={event => setGenerateGuide(event.target.checked)} />
                    生成开场、人物扮演与逐幕主持导引（超长模组想省时可取消勾选）</label>
                  <label><input type="checkbox" checked={enableAiAdjudication} onChange={event => setEnableAiAdjudication(event.target.checked)} />
                    启用 AI 疑难决断绿色通道（自动消解跨章节同名人物/地点歧义）</label>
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
              {!sourceNotice && sourceFile && <p className="break-all text-xs text-zinc-500">已选择：{sourceFile.name}（只在本次整理中使用）</p>}
              {!sourceNotice && sourcePending && !hasSource && sourceName.trim() && (
                <p className="break-all text-xs text-brass">已保留文件名「{sourceName}」，请重新选择文件以读取原文。</p>
              )}
              {sourceText.trim() && !sourcePath && !sourceFile && !sourceNotice && (
                <p className="rounded-md border border-emerald-900/40 bg-emerald-950/15 px-3 py-2 text-xs text-emerald-200">已准备 {sourceText.trim().length.toLocaleString()} 个字符，可以开始解析。</p>
              )}
              {workflowError?.step === "source" && <WorkflowErrorNotice message={workflowError.message} step="source" />}
              {sourceLoading && <p role="status" className="text-xs text-zinc-400">正在读取模组原文……</p>}
              {!sourceLoading && sourceNotice && <p role="status" aria-label="原文已放入" className="break-all text-xs text-emerald-200">{sourceNotice}</p>}
              </div>

              <section id={preparationTarget("parse")} tabIndex={-1} aria-label="解析抽取" className="mt-1 grid scroll-mt-4 gap-3 border-t border-zinc-800 pt-4">
                <div className="flex items-center gap-2"><span className="grid h-7 w-7 place-items-center rounded-full bg-zinc-800 text-sm font-bold text-zinc-300">2</span><div><h2 className="font-semibold">让 AI 整理备团资料</h2><p className="text-xs text-zinc-500">结果只进入待检查草稿；原文较长时会分段调用，可以随时停止。</p></div></div>
                {!localAiAvailable && <div role="status" aria-label="当前页面不能运行真实模组整理" className="rounded-md border border-sky-900/70 bg-sky-950/20 px-3 py-2 text-xs leading-5 text-sky-100/80">
                  这是没有本地安全桥的网页会话，只提供房间与界面调试。请在 KP 开发页或桌面端运行真实 Codex/DeepSeek；也可以继续导入已整理的模组包。
                </div>}
                {localAiAvailable && <div role="note" aria-label="本次模组整理使用的 AI" className="rounded-md border border-zinc-800 bg-zinc-950/60 px-3 py-2 text-xs leading-5 text-zinc-400">
                  点击后将使用 <span className="font-medium text-zinc-200">{parserProvider === "codex" ? "本机登录的 Codex" : "本机保存凭据的 DeepSeek"}</span>。只有点击按钮才会开始远端模型调用；解析完成后仍需由 KP 检查并明确保存。
                </div>}
                <Button onClick={() => void runParser(false)} disabled={busy || savingDraft || sourceLoading || !hasSource || !localAiAvailable}>
                  {parsing ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Play className="mr-2 h-4 w-4" />}
                  {parsing ? "正在整理，请稍候" : localAiAvailable ? draft ? "重新解析" : "开始整理模组" : "当前页面不能运行真实整理"}
                </Button>
                <div aria-live="polite">
                  {parsing && (
                    <div className="rounded-md border border-brass/30 bg-brass/5 px-3 py-2 text-xs text-zinc-300">
                      <div className="flex items-start justify-between gap-3">
                        <div>
                          <p className="font-medium text-brass">{parseStopping ? "正在停止整理" : "正在整理模组"}</p>
                          <p className="mt-1">{parseStopping ? "正在终止本地 AI 任务；已选择的原文不会丢失。" : progress.at(-1) ? describeParserProgress(progress.at(-1)!) : "正在启动本地安全桥……"}</p>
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
                <summary className="cursor-pointer font-medium text-zinc-400 hover:text-zinc-200">高级设置与测试工具</summary>
                <div className="mt-3 grid gap-3">
                  <Field label="来源名称"><Input disabled={busy || savingDraft} value={sourceName} onChange={(event) => setSourceName(event.target.value)} /></Field>
                  {hasPdfSource && <div className="grid gap-2 rounded-md border border-zinc-800 p-3">
                    <Field label="手选视觉页（最多 4 页）">
                      <Input aria-label="视觉检查页" disabled={busy || savingDraft || parserProvider === "deepseek"} value={pdfPageSelection} onChange={(event) => setPdfPageSelection(event.target.value)} placeholder="例如 1, 3, 8" />
                    </Field>
                    <Button variant="secondary" disabled={busy || savingDraft || parserProvider === "deepseek" || !localAiAvailable} onClick={() => void inspectPdfPages()}>
                      <Eye className="mr-2 h-4 w-4" />预览并选中
                    </Button>
                    {parserProvider === "deepseek" && <p className="text-xs text-amber-300">DeepSeek 当前仅解析提取文本，不支持 PDF 页面视觉识图；如需识图请切换为本地 Codex。</p>}
                    {pdfVisualPages.length > 0 && <div className="grid grid-cols-2 gap-2">
                      {pdfVisualPages.map((page) => {
                        const checked = pdfSelectedPages?.includes(page.pageNumber) ?? false;
                        return <figure key={page.pageNumber} className="rounded border border-zinc-800 bg-zinc-950 p-1">
                          <img src={`data:${page.mediaType};base64,${page.dataBase64}`} alt={`PDF 第 ${page.pageNumber} 页`} className="aspect-[3/4] w-full object-contain" />
                          <figcaption>
                            <label className="flex items-center justify-center gap-1 text-[11px] text-zinc-400">
                              <input type="checkbox" aria-label={`选择第 ${page.pageNumber} 页进行视觉识图`} checked={checked}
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
                    当前解析服务：<span className="text-brass">{parserProvider === "codex" ? "Codex CLI" : "DeepSeek API"}</span>
                    <span className="mt-1 block text-zinc-600">
                      {localAiRuntime === "native"
                        ? "桌面端只把任务交给受控 sidecar，凭据不会进入模组、命令行参数或日志。"
                        : localAiRuntime === "web-bridge"
                          ? "网页只把任务交给同源本地安全桥，凭据不会进入页面、模组或日志。"
                          : "当前页面没有本地 AI 执行通道；真实整理按钮已停用。"}
                    </span>
                    {parserProvider === "codex" && <span className="mt-1 block text-zinc-600">复用本机 Codex 登录。本机负责转交任务，整理所需的正文和页图会送到 OpenAI 云端。</span>}
                    {hasPdfSource && parserProvider === "deepseek" && localAiRuntime === "web-bridge" && <p className="mt-1 text-amber-300">当前网页安全桥仅接受 Codex PDF；请切换为本地 Codex，或先提取文字再交给 DeepSeek。</p>}
                    {hasPdfSource && parserProvider === "codex" && <span className="mt-1 block text-amber-300">{localAiRuntime === "web-bridge"
                      ? `PDF 会逐页提取文字；${!pdfSelectedPages ? "请检查输入的页码。" : pdfSelectedPages.length > 0 ? "已手选页面，视觉识别只处理所选页。" : "未手选时，所有低文本页都会自动尝试视觉识别。"}网页解析 PDF 需要 Codex。`
                      : localAiRuntime === "native"
                        ? "PDF 会提取文字并补充视觉识别，自动识别范围以当前桌面版本为准；手选页用于 Codex 视觉解析。"
                        : "当前页面不能解析 PDF，请使用 KP 开发页或桌面端。"}</span>}
                  </div>
                  <Button variant="ghost" onClick={() => void runParser(true)} disabled={busy || savingDraft || sourceLoading || !hasSource}><FlaskConical className="mr-2 h-4 w-4" />使用模拟结果测试流程</Button>
                </div>
              </details>
              </Panel>}
          </div>}
          {!workshop && !unavailable && <Panel id={preparationTarget("review")} tabIndex={-1} className="flex min-h-[640px] min-w-0 flex-col gap-4 xl:h-[calc(100dvh-10rem)]">
            <fieldset disabled={savingDraft} className="contents">
            {summary.length > 0 && <details className="rounded-lg border border-zinc-800 p-3 text-sm text-zinc-300">
              <summary className="cursor-pointer text-brass">▾ 解析处理摘要</summary>
              {summary.map((line, index) => <p className="mt-2" key={index}>{line}</p>)}
            </details>}
            {reparseCandidate && <section aria-label="待采用的新解析结果" className="grid gap-3 rounded-lg border border-brass/40 p-4">
              <p>新解析结果：{reparseCandidate.metadata.title}。当前审校草稿仍保留；采用后将替换当前草稿。</p>
              <div className="flex flex-wrap gap-2">
                <Button disabled={savingDraft || parsing} onClick={() => void adoptCandidate()}>采用新解析结果覆盖当前草稿</Button>
                <Button variant="secondary" disabled={savingDraft} onClick={discardReExtraction}>保留当前审校草稿</Button>
              </div>
            </section>}
            {isTrialSampleDraft && <p className="rounded-lg border border-brass/30 bg-brass/5 px-3 py-2 text-sm text-zinc-300">预写样例。开团后，在「调查员座位」添加座位，再从本机角色库选择预置卡。</p>}
            {draftDirty && (
              <section
                aria-label={isMockDraft ? "模拟解析草稿" : draftOrigin === "parsed" ? "未保存的解析草稿" : "未保存的模组修改"}
                className="rounded-xl border border-amber-700/60 bg-amber-950/25 p-4"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="grid h-7 w-7 place-items-center rounded-full bg-amber-300 text-sm font-bold text-zinc-950">3</span>
                      <h2 className="font-semibold text-amber-100">
                        {isMockDraft ? "模拟结果 · 未调用 Codex 或 DeepSeek" : guideBusy ? "资料提取完成 · 正在整理主持引导" : guideError ? "资料已保留 · 主持参考尚未完成" : parsedDraft?.success && parsedDraft.data.keeperGuide?.workflow?.stage === "needs-review" ? "主持参考已生成 · 有待核对项" : draftOrigin === "parsed" ? "AI 已整理完成 · 等你确认" : "修改尚未保存"}
                      </h2>
                    </div>
                    <p className="mt-2 text-sm text-zinc-300">
                      {isMockDraft
                        ? "这是离线模拟结果（未调用 Codex 或 DeepSeek）。可以直接保存使用，也可以重新上传原文进行真实整理。"
                        : draftOrigin === "parsed"
                          ? "先读下方的“第一次带这个模组”，理解故事和第一幕怎么开；再按“开团前检查”核对关键资料，有问题可直接修正。"
                          : "确认这次修改没有误删内容，再保存。旧内容会自动保留，可以随时找回。"}
                    </p>
                    {parsedDraft?.success && (
                      <p className="mt-2 text-xs text-zinc-500">
                        {parsedDraft.data.scenes.length} 场景 · {parsedDraft.data.locations.length} 地点 · {parsedDraft.data.npcs.length} NPC · {parsedDraft.data.clues.length} 线索
                      </p>
                    )}
                    {!isMockDraft && draftRecoveryNotice && <p role="status" className="mt-2 text-xs text-emerald-300">{draftRecoveryNotice}</p>}
                  </div>
                  <Button onClick={() => void saveDraft()} disabled={!parsedDraft?.success || savingDraft || guideBusy || Boolean(reparseCandidate)}>
                    {savingDraft ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Save className="mr-2 h-4 w-4" />}
                    {savingDraft ? "正在保存" : draftOrigin === "parsed" ? "确认并保存备团资料" : "保存修改"}
                  </Button>
                </div>
                {warnings.length > 0 && (
                  <div aria-label="解析提醒" className="mt-3 grid gap-1 rounded-md border border-amber-900/60 bg-zinc-950/35 p-3">
                    <p className="text-xs font-medium text-amber-200">保存前请留意</p>
                    {warnings.map((warning) => <p key={warning} className="text-xs text-amber-300">{readableDiagnostic(warning)}</p>)}
                  </div>
                )}
              </section>
            )}
            {!draftDirty && warnings.length > 0 && (
              <div aria-label="模组处理提醒" className="grid gap-1 rounded-md border border-amber-900/60 bg-amber-950/20 p-3">
                {warnings.map((warning) => <p key={warning} className="text-xs text-amber-300">{readableDiagnostic(warning)}</p>)}
              </div>
            )}
            {workflowError?.step === "review" && <WorkflowErrorNotice message={workflowError.message} />}
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-800 pb-3">
              <div>
                <h2 className="font-semibold">检查整理结果</h2>
                <p className="text-xs text-zinc-500">
                  {draftDirty && isMockDraft
                    ? "当前是离线模拟数据，可以保存后直接使用。"
                    : draftDirty && draftOrigin === "parsed"
                    ? "这还是草稿。先确认关键场景、人物和线索，再保存。"
                    : selectedModuleId && selectedRevision
                    ? "你正在查看已经保存的备团资料；修改后会保留原来的内容作为历史版本。"
                    : "先阅读 AI 整理的内容；发现遗漏或写错时，切换到“检查并修正”。"}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <div className="flex rounded-md border border-zinc-800 bg-zinc-950 p-1" role="tablist" aria-label="模组工作台模式">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={workspaceMode === "browse"}
                    disabled={!parsedDraft?.success}
                    onClick={() => setWorkspaceMode("browse")}
                    className={`flex h-8 items-center gap-1.5 rounded px-2.5 text-xs transition disabled:opacity-30 ${workspaceMode === "browse" ? "bg-zinc-800 text-brass" : "text-zinc-500 hover:text-zinc-200"}`}
                  >
                    <LayoutList className="h-3.5 w-3.5" />阅读备团资料
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={workspaceMode === (editingV2 ? "json" : "structured")}
                    disabled={!parsedDraft?.success}
                    onClick={() => setWorkspaceMode(editingV2 ? "json" : "structured")}
                    className={`flex h-8 items-center gap-1.5 rounded px-2.5 text-xs transition disabled:opacity-30 ${workspaceMode === (editingV2 ? "json" : "structured") ? "bg-zinc-800 text-brass" : "text-zinc-500 hover:text-zinc-200"}`}
                  >
                    {editingV2 ? <Code2 className="h-3.5 w-3.5" /> : <LayoutList className="h-3.5 w-3.5" />}
                    {editingV2 ? "编辑 V2 JSON" : "检查并修正"}
                  </button>
                </div>
                <details className="relative rounded-md border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-500">
                  <summary className="cursor-pointer select-none hover:text-zinc-200">高级数据</summary>
                  <button
                    type="button"
                    aria-pressed={workspaceMode === "json"}
                    onClick={() => setWorkspaceMode("json")}
                    className={`mt-2 flex h-8 items-center gap-1.5 rounded px-2.5 text-xs transition ${workspaceMode === "json" ? "bg-zinc-800 text-brass" : "text-zinc-500 hover:text-zinc-200"}`}
                  >
                    <Code2 className="h-3.5 w-3.5" />编辑底层 JSON
                  </button>
                </details>
              </div>
            </div>

            {!draft && !editingJson && (
              <div className="grid min-h-96 flex-1 place-items-center rounded-xl border border-dashed border-zinc-800 text-center text-sm text-zinc-500">
                <div><BookOpen className="mx-auto mb-3 h-8 w-8 text-zinc-700" /><p>导入、解析或打开一个模组后，这里会显示人物、地点与线索。</p></div>
              </div>
            )}

            {draft && workspaceMode === "browse" && parsedDraft?.success && (
              <div className="min-h-0 flex-1 overflow-y-auto pr-1">
                <KeeperPreparationReader reader={reader}
                  key={`${parsedDraft.data.moduleId}:${parsedDraft.data.revision}`}
                  modulePackage={parsedDraft.data} sourceText={draftSourceText} busy={guideBusy} disabled={savingDraft} error={guideError}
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
                  onGenerate={isMockDraft || !localAiAvailable ? undefined : () => void generateKeeperReference(parsedDraft.data, draftSourceText, warnings)}
                  onStop={() => {
                    if (guideTaskRef.current) {
                      guideTaskRef.current.abort();
                      setGuideError("主持引导已停止；已完成的参考仍保留，可稍后继续整理。");
                    } else stopParser();
                  }}
                  onChangeNote={(original, next) => {
                    const currentGuide = parsedDraft.data.keeperGuide;
                    if (!currentGuide) return;
                    const index = guideNotes(currentGuide).indexOf(original);
                    const keeperGuide = structuredClone(currentGuide);
                    const target = guideNotes(keeperGuide)[index];
                    if (!target) return;
                    Object.assign(target, next);
                    if (original === currentGuide.preparation?.truth) keeperGuide.truth = next.text;
                    if (original === currentGuide.preparation?.hook) keeperGuide.hook = next.text;
                    setDraft(stringifyModuleDraft(withModuleDraftKeeperGuide(parsedDraft.data, keeperGuide)));
                    setDraftDirty(true);
                  }}
                  onApplyOpening={(sceneId, text) => {
                    const pkg = draftBlueprint ?? parsedDraft.data;
                    const scenes = pkg.scenes.map((scene) => scene.id === sceneId ? { ...scene, playerDescription: text } : scene);
                    setDraft(stringifyModuleDraft(asModulePackageV1View({ ...pkg, scenes })));
                    setDraftDirty(true);
                  }}
                  onApplyClue={(clueId, text) => {
                    const pkg = parsedDraft.data;
                    const updated = draftBlueprint
                      ? asModulePackageV1View({
                          ...draftBlueprint,
                          clues: draftBlueprint.clues.map((clue) => clue.id === clueId
                            ? { ...clue, publicDraft: text, draftOrigin: "safe_paraphrase" as const }
                            : clue),
                        })
                      : { ...pkg, clues: pkg.clues.map((clue) => clue.id === clueId ? { ...clue, revealText: text } : clue) };
                    setDraft(stringifyModuleDraft(updated));
                    setDraftDirty(true);
                  }}
                />
                <ModuleSourceAssetsPanel
                  modulePackage={parsedDraft.data}
                  sourceFile={reparseCandidate ? workspace.priorSource?.sourceFile : sourceFile}
                  onChange={(next) => {
                    setDraft(stringifyModuleDraft(next));
                    setDraftDirty(true);
                    setWarnings((current) => moduleSourceWarnings(next, current));
                  }}
                />
                <ModuleEntityBrowser reader={reader} key={`${parsedDraft.data.moduleId}-${parsedDraft.data.revision}-${libraryLookup?.sequence ?? 0}`} modulePackage={parsedDraft.data}
                  initialLookupId={libraryLookup?.moduleId === parsedDraft.data.moduleId && libraryLookup.revision === parsedDraft.data.revision ? libraryLookup.entityId : undefined} />
                {sessionCanKeep(sessionV2) && isActiveRoomModule(parsedDraft.data) && (
                  <RoomEntityPublishingV2
                    modulePackage={parsedDraft.data}
                    publishedEntities={sessionV2.world.entities}
                    onPublish={publishEntityV2}
                  />
                )}
                {canManageRoomModule && (parsedDraft.data.clues.length > 0 || parsedDraft.data.handouts.length > 0) && (
                  isActiveRoomModule(parsedDraft.data) ? (
                    <RoomContentPublishing
                      modulePackage={parsedDraft.data}
                      publishedLocations={publishedLocations}
                      allowLocationAssociation={Boolean(sessionV1)}
                      onReveal={revealContent}
                    />
                  ) : (
                    <div className="mt-4 rounded-lg border border-amber-900/50 bg-amber-950/20 p-3 text-xs text-amber-200">
                      房间当前没有使用你正在查看的这份资料。请先点击上方“用于本次跑团”，再公开线索或手记。
                    </div>
                  )
                )}
              </div>
            )}

            {draft && workspaceMode === "structured" && parsedDraft?.success && !draftBlueprint && (
              <div className="min-h-0 flex-1 overflow-y-auto pr-1">
                <StructuredModuleEditor
                  modulePackage={parsedDraft.data}
                  onChange={(next) => {
                    setDraft(stringifyModuleDraft(next));
                    setDraftDirty(true);
                  }}
                />
              </div>
            )}

            {editingJson && !parsedDraft?.success && (
              <div className="flex flex-wrap items-center gap-2 rounded bg-red-950/40 p-2 text-xs text-red-300">
                <p role="alert" id="module-json-error" className="max-h-28 min-w-0 flex-1 overflow-auto">
                  {parsedDraft ? `底层数据无法保存：${parsedDraft.error.issues.slice(0, 5).map(issue => `${issue.path.join(".")}: ${issue.message}`).join("；")}`
                    : "JSON 语法错误，请检查引号、逗号和括号。"}
                </p>
                {workspace.checkpoint.lastValidPackage && <Button variant="secondary" onClick={() => {
                  const lastValid = workspace.checkpoint.lastValidPackage;
                  if (!lastValid) return;
                  workspace.draft = workspace.jsonBaseline?.text ?? JSON.stringify(lastValid, null, 2);
                  workspace.draftDirty = workspace.jsonBaseline?.dirty ?? true;
                  workspace.jsonBaseline = undefined;
                  persistWorkspace(workspace);
                  notifyWorkspace();
                }}>放弃未保存修改</Button>}
              </div>
            )}

            {editingJson && (
              <Textarea
                value={draft}
                aria-invalid={!parsedDraft?.success}
                aria-describedby={parsedDraft?.success ? undefined : "module-json-error"}
                onChange={(event) => {
                  if (parsedDraft?.success) workspace.jsonBaseline ??= { text: draft, dirty: draftDirty };
                  workspace.draft = event.target.value;
                  workspace.draftDirty = true;
                  persistWorkspace(workspace);
                  notifyWorkspace();
                }}
                placeholder="高级：在这里查看或编辑模组的底层 JSON 数据。"
                className="min-h-0 flex-1 font-mono text-xs leading-5"
                spellCheck={false}
              />
            )}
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
                <p className="font-medium">这一步没有完成</p>
                <p className="mt-1 break-words text-xs leading-5">{error}</p>
              </div>
              <Button variant="ghost" className="h-7 shrink-0 px-2 text-xs" onClick={() => setError(undefined)}>知道了</Button>
            </div>
          </div>
        )}
      </div>
      </div>
      {jumpTarget && <ModuleSourceReaderPane open mode={readerDrawer ? "drawer" : "split"} target={jumpTarget}
        sourceName={reader.names.get(jumpTarget.sourceId)} sourceText={sourceTextBySourceId.get(jumpTarget.sourceId)}
        onClose={() => setJump(undefined)} />}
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
      <p className="break-words font-medium">{step === "source" ? readable : "这一步没有完成"}</p>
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
  if (/codex|login|auth|登录|凭据/i.test(message)) return "Codex 还没有准备好。原文和已选 PDF 页都保留着；完成安装或登录后可以直接重试。";
  if (/deepseek|api.?key|key|密钥/i.test(message)) return "DeepSeek 凭据还没有准备好。原文仍保留着；在设置中完成本机凭据配置后可以直接重试。";
  if (/timeout|timed out|network|fetch|connect|连接|网络/i.test(message)) return "AI 服务暂时没有响应。原文和已选页没有丢失；检查网络后可以直接重试。";
  if (/json|schema|empty|truncat|结构|截断|空白|没有返回/i.test(message)) return "AI 返回的草稿不完整，因此没有保存空白模组。原文仍保留着，可以直接重试。";
  return "AI 没能完成这次整理。原文和已选页仍保留在这里，可以重试或先检查 AI 设置。";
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
          <p className="mt-1 text-xs text-zinc-500">这里展示的只有玩家会看到的文字。公开后无法收回，请在点击前再看一眼正文。</p>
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
            title={clue.revealText ? "只公开玩家可见文本" : "此线索尚无玩家可见正文"}
            onClick={() => void onReveal(modulePackage, {
              id: clue.id,
              title: clue.name,
              body: clue.revealText,
              type: "clue",
              ...(allowLocationAssociation && locationId ? { locationId } : {}),
            })}
          >
            <Eye className="h-3.5 w-3.5 shrink-0 text-brass" />线索：{clue.name}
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
            <Eye className="h-3.5 w-3.5 shrink-0 text-brass" />手记：{handout.title}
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
        点击后只会发送绿色的“玩家可见说明”，不会带上 KP 私密笔记。人物以后仍可以出现在不同场景或地图上。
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
              <span className="min-w-0 flex-1 truncate">{entry.kind === "location" ? "地点" : "NPC"}：{entry.name}</span>
              <span className={published ? "text-emerald-300" : "text-zinc-600"}>{published ? "玩家已经看过 · 可再次更新" : "玩家还没看过"}</span>
            </button>
          );
        })}
      </div>
    </section>
  );
}

function ModuleLibraryEntityDirectory({ modulePackage, onLookup }: { modulePackage: ModulePackageV1; onLookup: (id: string) => void }) {
  const groups = [
    {
      label: "地点",
      items: modulePackage.locations.map((location) => ({ id: location.id, name: location.name })),
    },
    {
      label: "人物",
      items: modulePackage.npcs.map((npc) => ({ id: npc.id, name: npc.name })),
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
            <div className="pt-1 text-[11px] text-zinc-600">尚未抽取</div>
          ) : (
            <div className="flex max-h-20 flex-wrap gap-1 overflow-y-auto pr-1">
              {items.map((item) => (
                <button
                  type="button"
                  key={item.id}
                  onClick={() => onLookup(item.id)}
                  className="rounded bg-zinc-900 px-1.5 py-1 text-[11px] leading-none text-zinc-300 hover:text-brass"
                >
                  {item.name}
                </button>
              ))}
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

function readableDiagnostic(message: string) {
  return cleanSourceMarkersForDisplay(message).replace(/v2_[a-z0-9_-]+/giu, "相关条目");
}

function moduleSourceWarnings(modulePackage: ModulePackageV1, parserWarnings: readonly string[] = []): string[] {
  const diagnostics = extractModuleV2Blueprint(modulePackage)?.diagnostics;
  const quarantinedItems = diagnostics?.quarantinedItems.map((item) => (
    `${item.rawKind}${item.rawId ? ` (${item.rawId})` : ""}：${item.reason}`
  )) ?? [];
  const ambiguousAliases = diagnostics?.ambiguousAliases.map((alias) => (
    `别名「${alias.alias}」${alias.scope ? `（${alias.scope}）` : ""}对应多个实体：${alias.candidateEntityIds.join("、")}`
  )) ?? [];
  const summarizedWarnings = new Set([...quarantinedItems, ...ambiguousAliases]);
  const retained = parserWarnings.filter((warning) => (
    !/^Archive includes \d+ validated static image attachment\(s\)/iu.test(warning)
    && !/^源压缩包中检测到 \d+ 张安全图片/iu.test(warning)
    && !/^源压缩包的 \d+ 张图片已收入备团素材/iu.test(warning)
    && !/^模组包带有 \d+ 个场景画面或地图/iu.test(warning)
    && !/^模组包引用 \d+ 个图片或音频资源/iu.test(warning)
    && !/^模组蓝图中有 \d+ 项内容已隔离/u.test(warning)
    && !/^模组蓝图中有 \d+ 处别名歧义/u.test(warning)
    && !summarizedWarnings.has(warning)
  ));
  let sourceImages = { items: [] as ReturnType<typeof moduleSourceImages>["items"], importedCount: 0, pendingCount: 0 };
  try {
    sourceImages = moduleSourceImages(modulePackage);
  } catch {
    retained.push("源图片清单格式有误；请在高级数据中修正或删除 org.coc-room.source-attachments.v1 扩展。");
  }
  const warnings = [
    ...retained,
  ];
  if (quarantinedItems.length > 0) {
    warnings.push(`模组蓝图中有 ${quarantinedItems.length} 项内容已隔离，未纳入可用条目：${quarantinedItems.slice(0, 3).join("；")}${quarantinedItems.length > 3 ? "；其余内容请在高级数据的 diagnostics 中查看" : ""}。`);
  }
  if (ambiguousAliases.length > 0) {
    warnings.push(`模组蓝图中有 ${ambiguousAliases.length} 处别名歧义，尚未自动合并：${ambiguousAliases.slice(0, 3).join("；")}${ambiguousAliases.length > 3 ? "；其余内容请在高级数据的 diagnostics 中查看" : ""}。`);
  }
  for (const warning of diagnostics?.warnings ?? []) {
    if (!warnings.includes(warning)) warnings.push(warning);
  }
  if (sourceImages.pendingCount > 0) {
    warnings.push(`源压缩包中检测到 ${sourceImages.items.length} 张安全图片，其中 ${sourceImages.pendingCount} 张尚未进入模组资源库。请先在下方预览，需要时再收入备团素材。`);
  } else if (sourceImages.importedCount > 0) {
    warnings.push(`源压缩包的 ${sourceImages.importedCount} 张图片已收入备团素材，但没有自动绑定或公开；进入房间后仍由 KP 选择、预览并确认。`);
  }
  const packaged = storedCocmodContents(modulePackage);
  if (packaged.boards.length > 0) {
    warnings.push(`模组包带有 ${packaged.boards.length} 个场景画面或地图，已保存在这份备团资料中；启用模组时不会自动复制到房间或公开，再次导出时会原样保留。`);
  }
  if (packaged.assets.length > 0) {
    warnings.push(hasManagedAssetStore()
      ? `模组包引用 ${packaged.assets.length} 个图片或音频资源；启用模组时不会自动绑定或公开。`
      : `模组包引用 ${packaged.assets.length} 个图片或音频资源；网页开发模式只保留描述供检查，不会声称资源已经写入本机或公开。`);
  }
  return warnings;
}

function stringifyModuleDraft(pkg: ModulePackageV1): string {
  return JSON.stringify(extractModuleV2Blueprint(pkg) ?? pkg, null, 2);
}

function parseModuleDraftJson(jsonText: string): ModulePackageV1 {
  return asModulePackageV1View(anyModulePackageSchema.parse(JSON.parse(jsonText)));
}

function safeParseModuleDraftJson(jsonText: string) {
  try {
    const parsed = anyModulePackageSchema.safeParse(JSON.parse(jsonText));
    return parsed.success ? { success: true as const, data: asModulePackageV1View(parsed.data) } : parsed;
  } catch {
    return undefined;
  }
}

function withModuleDraftKeeperGuide(pkg: ModulePackageV1, keeperGuide: KeeperGuideV1): ModulePackageV1 {
  return asModulePackageV1View({ ...(extractModuleV2Blueprint(pkg) ?? pkg), keeperGuide });
}

function nextModuleRevision(candidate: ModulePackageV1, modules: ModulePackageV1[],
  target?: ReExtractionTarget, active?: { moduleId: string; revision: number }): ModulePackageV1 {
  // 重提取只改蓝图身份与版本，不重建新原文的哈希、段落或锚点。保存时再取一次本机最高版。
  const moduleId = target?.moduleId ?? candidate.moduleId;
  const existing = modules.reduce<ModulePackageV1 | undefined>((latest, item) =>
    item.moduleId === moduleId && (!latest || item.revision > latest.revision) ? item : latest, undefined);
  const now = new Date().toISOString();
  const blueprint = extractModuleV2Blueprint(candidate);
  const revision = target
    ? Math.max(existing?.revision ?? 0, target.baseRevision, active?.moduleId === moduleId ? active.revision : 0) + 1
    : Math.max(candidate.revision, (existing?.revision ?? 0) + 1);
  const metadata = {
    ...(blueprint ?? candidate).metadata,
    createdAt: existing?.metadata.createdAt ?? candidate.metadata.createdAt,
    updatedAt: now,
  };
  return blueprint
    ? asModulePackageV1View(modulePackageV2Schema.parse({ ...blueprint, moduleId, revision, metadata }))
    : modulePackageSchema.parse({ ...candidate, moduleId, revision, metadata });
}
