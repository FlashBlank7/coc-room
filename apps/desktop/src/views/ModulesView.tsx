import { sessionCanKeep } from "../components/room/v2/table-authority-ui";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ChangeEvent, type SetStateAction } from "react";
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
import { describeParserFailure, describeParserProgress, getModuleParserProvenance, parseModule, renderPdfPages, selectModuleSource, type ParserError, type ParserProgress, type ParserResult, type PdfVisualPage } from "../lib/module-parser";
import type { RoomSession } from "../network/RoomSession";
import { RoomSessionV2 } from "../network/RoomSessionV2";
import { useAppStore } from "../store/app-store";
import { KeeperPreparationReader } from "../components/modules/KeeperPreparationReader";
import { WorkspaceModulePackages } from "../components/modules/WorkspaceModulePackages";
import { prepareKeeperGuide } from "../ai/keeper-preparation";
import { hasCompleteScenePublications } from "../lib/scene-publications";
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

type PreparationMode = "play-aid" | "keeper-reference";
type WorkflowError = { step: Exclude<PreparationStage, "saved">; message: string };
type ActiveParseTask = { id: number; controller: AbortController; stopped: boolean; hasParsedResult?: boolean };
type SwitchModuleOptions = { returnToRoom?: boolean };
const ACTIVE_MODULE_DRAFT_ID = "active-module-editor";
const LAST_OPENED_MODULE_SETTING = "modules.last-opened";
type ModuleWorkspaceState = {
  checkpoint: ModuleWorkspaceCheckpoint;
  preparationMode: PreparationMode;
  sourceName: string;
  sourceText: string;
  sourcePath?: string;
  sourceFile?: File;
  sourcePending: boolean;
  pdfPageSelection: string;
  pdfVisualPages: PdfVisualPage[];
  workflowError?: WorkflowError;
  draft: string;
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

// Jobs and browser File/page images live outside the view. Only schema-checked
// checkpoint fields enter local storage; closing a tab never serializes bytes.
const workspaceMemory = new Map<string, ModuleWorkspaceState>();
const workspaceTasks = new Map<ModuleWorkspaceState, ActiveParseTask>();
const workspaceListeners = new Set<() => void>();
let activeWorkspace: ModuleWorkspaceState | undefined;
const workspaceStorage = () => new ModuleDraftStorage();
function notifyWorkspace() { workspaceListeners.forEach((listener) => listener()); }
function createWorkspace(checkpoint?: ModuleWorkspaceCheckpoint): ModuleWorkspaceState {
  const now = new Date().toISOString();
  const saved = checkpoint ?? {
    schemaVersion: 1, moduleId: null, draftId: crypto.randomUUID(), baseRevision: null, updatedAt: now,
    activeStep: "source", reviewSection: "structured", stagedSource: null, rawJsonBuffer: null,
    rawJsonRevision: 0, isJsonValid: true, lastValidPackage: null, reparseCandidate: null, guideNoteDrafts: {},
  } satisfies ModuleWorkspaceCheckpoint;
  const pkg = saved.lastValidPackage ? asModulePackageV1View(saved.lastValidPackage) : undefined;
  return {
    checkpoint: saved, preparationMode: saved.stagedSource?.mode === "reference" ? "keeper-reference" : "play-aid",
    sourceName: saved.stagedSource?.fileName ?? "新模组.md", sourceText: saved.stagedSource?.rawText ?? "",
    sourcePath: saved.stagedSource?.nativeSourcePath, sourcePending: saved.sourcePending === true,
    pdfPageSelection: saved.stagedSource?.pdfSelectedPages?.join(", ") ?? "", pdfVisualPages: [],
    draft: saved.rawJsonBuffer ?? (pkg ? stringifyModuleDraft(pkg) : ""),
    draftSourceText: typeof saved.draftSourceText === "string" ? saved.draftSourceText : saved.stagedSource?.rawText ?? "",
    draftDirty: saved.draftDirty === true, draftOrigin: saved.draftOrigin === "mock" ? "mock" : saved.draftOrigin === "parsed" ? "parsed" : "stored",
    selectedModuleId: pkg?.moduleId, selectedRevision: pkg?.revision,
    workspaceMode: saved.reviewSection === "json" ? "json" : saved.reviewSection === "guide" ? "browse" : "structured",
    progress: [], warnings: Array.isArray(saved.warnings) ? saved.warnings as string[] : [], busy: false, parsing: false, savingDraft: false, parseStopping: false,
    guideBusy: false, activeStep: saved.activeStep,
    reparseCandidate: saved.reparseCandidate ? asModulePackageV1View(saved.reparseCandidate) : null,
    candidateSourceText: typeof saved.candidateSourceText === "string" ? saved.candidateSourceText : undefined,
    candidateWarnings: Array.isArray(saved.candidateWarnings) ? saved.candidateWarnings as string[] : undefined,
    guideNoteDrafts: saved.guideNoteDrafts,
  };
}
function persistWorkspace(state: ModuleWorkspaceState) {
  const parsed = safeParseModuleDraftJson(state.draft);
  const pkg = parsed?.success ? extractModuleV2Blueprint(parsed.data) ?? parsed.data : state.checkpoint.lastValidPackage;
  state.checkpoint = {
    ...state.checkpoint, moduleId: pkg?.moduleId ?? state.checkpoint.moduleId, updatedAt: new Date().toISOString(),
    baseRevision: state.checkpoint.baseRevision ?? pkg?.revision ?? null, activeStep: state.activeStep,
    reviewSection: state.workspaceMode === "browse" ? "guide" : state.workspaceMode,
    stagedSource: { ...state.checkpoint.stagedSource, mode: state.preparationMode === "keeper-reference" ? "reference" : "aid",
      rawText: state.sourceText, nativeSourcePath: state.sourcePath, fileName: state.sourceName,
      pdfSelectedPages: readPdfPageSelection(state.pdfPageSelection) ?? state.checkpoint.stagedSource?.pdfSelectedPages },
    rawJsonBuffer: state.draft || null, rawJsonRevision: state.checkpoint.rawJsonBuffer === state.draft ? state.checkpoint.rawJsonRevision : state.checkpoint.rawJsonRevision + 1,
    isJsonValid: !state.draft || Boolean(parsed?.success), lastValidPackage: pkg, reparseCandidate: state.reparseCandidate ? extractModuleV2Blueprint(state.reparseCandidate) ?? state.reparseCandidate : null,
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
  const [preparationMode, setPreparationMode] = useWorkspaceField(workspace, "preparationMode");
  const [sourceText, setSourceText] = useWorkspaceField(workspace, "sourceText");
  const [sourcePath, setSourcePath] = useWorkspaceField(workspace, "sourcePath");
  const [sourceFile, setSourceFile] = useWorkspaceField(workspace, "sourceFile");
  const [sourcePending, setSourcePending] = useWorkspaceField(workspace, "sourcePending");
  const [sourcePreparationOpen, setSourcePreparationOpen] = useState(false);
  const [pdfPageSelection, setPdfPageSelection] = useWorkspaceField(workspace, "pdfPageSelection");
  const [pdfVisualPages, setPdfVisualPages] = useWorkspaceField(workspace, "pdfVisualPages");
  const [draft, setDraft] = useWorkspaceField(workspace, "draft");
  const draftValueRef = useRef(draft);
  draftValueRef.current = draft;
  const guideTaskRef = useRef<AbortController>();
  const [guideBusy, setGuideBusy] = useWorkspaceField(workspace, "guideBusy");
  const [guideError, setGuideError] = useWorkspaceField(workspace, "guideError");
  const [draftSourceText, setDraftSourceText] = useWorkspaceField(workspace, "draftSourceText");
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
  const preparationRef = useRef<HTMLDivElement>(null);
  const [navigationTarget, setNavigationTarget] = useState<{ step: PreparationStage }>();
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
  const canManageV2RoomModule = canManageRoomModule && Boolean(sessionV2);
  const hasPdfSource = Boolean(
    sourcePath?.toLowerCase().endsWith(".pdf") || sourceFile?.name.toLowerCase().endsWith(".pdf"),
  );
  const hasSource = Boolean(sourceText.trim() || sourcePath || sourceFile);
  const alternateParserProvider = parserProvider === "codex" ? "deepseek" : "codex";
  const canSwitchParserProvider = alternateParserProvider === "codex" || !hasPdfSource;
  const hasUnsavedWork = draftDirty || parsing || guideBusy || (sourcePending && hasSource);
  const unsavedWorkRef = useRef(hasUnsavedWork);
  const parsedDraft = useMemo(() => safeParseModuleDraftJson(draft), [draft]);
  const draftBlueprint = parsedDraft?.success ? extractModuleV2Blueprint(parsedDraft.data) : undefined;
  const isMockDraft = draftOrigin === "mock" || Boolean(
    parsedDraft?.success && getModuleParserProvenance(parsedDraft.data)?.provider === "mock",
  );
  const isTrialSampleDraft = isWebTrial && parsedDraft?.success && isWebTrialSample(parsedDraft.data);
  const pendingModulePackage = parsedDraft?.success
    && parsedDraft.data.moduleId === pendingRoomModule?.moduleId
    && parsedDraft.data.revision === pendingRoomModule.revision
      ? parsedDraft.data
      : modules.find((modulePackage) => (
          modulePackage.moduleId === pendingRoomModule?.moduleId
          && modulePackage.revision === pendingRoomModule.revision
        ));
  const activeRoomModuleV1 = useMemo(() => {
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (event?.type === "module.switched") return event.payload;
    }
    return undefined;
  }, [events]);
  const activeRoomModule = sessionV2?.world.activeModule ?? activeRoomModuleV1;
  const roomWorld = useMemo(() => deriveRoomWorldState(events), [events]);
  const publishedLocations = useMemo<ReadonlyMap<string, PlayerVisibleLocationV1>>(() => {
    if (!sessionV2) return roomWorld.locations;
    return new Map([...sessionV2.world.entities.values()]
      .filter((entity) => entity.kind === "location")
      .map((entity) => [entity.entityId, {
        id: entity.entityId,
        name: entity.name,
        description: entity.description,
      }]));
  }, [roomWorld.locations, sessionV2, sessionV2?.world]);
  const isActiveRoomModule = useCallback((modulePackage: ModulePackageV1) => (
    activeRoomModule?.moduleId === modulePackage.moduleId
      && activeRoomModule.revision === modulePackage.revision
  ), [activeRoomModule]);
  const [preparationStage, setPreparationStage] = useWorkspaceField(workspace, "activeStep");
  const [reparseCandidate, setReparseCandidate] = useWorkspaceField(workspace, "reparseCandidate");
  const [guideNoteDrafts, setGuideNoteDrafts] = useWorkspaceField(workspace, "guideNoteDrafts");
  const pdfSelectedPages = readPdfPageSelection(pdfPageSelection);
  const currentPackage = parsedDraft?.success ? parsedDraft.data : undefined;
  const isCurrentRevisionSaved = Boolean(!draftDirty && currentPackage && modules.some(
    ({ moduleId, revision }) => moduleId === currentPackage.moduleId && revision === currentPackage.revision,
  ));
  const completedSteps: Record<PreparationStage, boolean> = {
    source: hasSource,
    parse: Boolean(currentPackage || workspace.checkpoint.lastValidPackage || reparseCandidate),
    review: Boolean(currentPackage && !guideBusy && workflowError?.step !== "review"),
    saved: isCurrentRevisionSaved,
    room: Boolean(isCurrentRevisionSaved && currentPackage && (isActiveRoomModule(currentPackage)
      || (pendingRoomModule?.moduleId === currentPackage.moduleId && pendingRoomModule.revision === currentPackage.revision))),
  };

  const navigatePreparation = (step: PreparationStage) => {
    if (step === "source" || step === "parse") setSourcePreparationOpen(true);
    setPreparationStage(step);
    setNavigationTarget({ step });
  };

  useEffect(() => {
    if (!navigationTarget) return;
    const target = preparationRef.current?.querySelector<HTMLElement>(`#${preparationTarget(navigationTarget.step)}`);
    target?.focus({ preventScroll: true });
    target?.scrollIntoView?.({ block: "start" });
  }, [navigationTarget]);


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

  const showStoredModule = useCallback((stored: StoredModule) => {
    persistWorkspace(workspace);
    let restored: ModuleWorkspaceCheckpoint | undefined;
    try {
      const candidate = workspaceStorage().getActive(stored.package.moduleId);
      if (candidate?.baseRevision === stored.package.revision) restored = candidate;
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    const next = restored && workspaceMemory.get(moduleWorkspaceKey(restored)) || createWorkspace(restored);
    if (!restored) {
      Object.assign(next, { draft: stringifyModuleDraft(stored.package), draftSourceText: stored.sourceText,
        selectedModuleId: stored.package.moduleId, selectedRevision: stored.package.revision,
        workspaceMode: "browse", activeStep: "saved", warnings: moduleSourceWarnings(stored.package) });
      next.checkpoint.baseRevision = stored.package.revision;
    }
    workspaceMemory.set(moduleWorkspaceKey(next.checkpoint), next);
    activeWorkspace = next;
    persistWorkspace(next);
    setLibraryLookup(undefined);
    notifyWorkspace();
    setError(undefined);
  }, [workspace]);

  useEffect(() => {
    if (!selectedModuleId || !selectedRevision || draftDirty) return;
    void getRepository().then((repository) => repository.setSetting(
      LAST_OPENED_MODULE_SETTING,
      JSON.stringify({ moduleId: selectedModuleId, revision: selectedRevision }),
    )).catch(() => undefined);
  }, [draftDirty, selectedModuleId, selectedRevision]);

  const clearSelectedModule = () => {
    setSelectedModuleId(undefined);
    setSelectedRevision(undefined);
    setDraft("");
    setDraftSourceText("");
    setDraftDirty(false);
    setDraftOrigin("stored");
    setWorkspaceMode("browse");
  };

  const openModule = useCallback(async (modulePackage: ModulePackageV1, entityId?: string) => {
    if (!confirmReplaceDraft("打开其他备团资料")) return;
    try {
      const repository = await getRepository();
      const stored = await repository.getModule(modulePackage.moduleId, modulePackage.revision)
        ?? { package: modulePackage, sourceText: "" };
      // An unrestored recovery draft may be the only copy of hours of unsaved
      // work; browsing other saved material must never delete it. The slot is
      // only cleared when it holds the autosave of the dirty draft the keeper
      // just confirmed to drop.
      showStoredModule(stored);
      if (entityId) setLibraryLookup({ moduleId: modulePackage.moduleId, revision: modulePackage.revision, entityId, sequence: performance.now() });
      rememberHistory(
        modulePackage.moduleId,
        await repository.listModules({ moduleId: modulePackage.moduleId, latestOnly: false }),
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [confirmReplaceDraft, draftDirty, invalidateDraftRecovery, recoveryDraft, rememberHistory, showStoredModule]);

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
    if (!recoveryChecked || recoveryDraft || selectedModuleId || draft.trim() || hasSource || sourcePreparationOpen || modules.length === 0) return;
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
      if (!cancelled) showStoredModule(next);
    }).catch((cause) => {
      if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
    });
    return () => { cancelled = true; };
  }, [draft, hasSource, modules, pendingRoomModule, recoveryChecked, recoveryDraft, selectedModuleId, showStoredModule, sourcePreparationOpen]);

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
    Object.assign(next, { draftDirty: true, draftOrigin: "parsed", activeStep: "review", workspaceMode: "browse" });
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
    if (!selectedModuleId || pendingRoomModule) return;
    // The library and import panels can be taller than a compact window. Put
    // the newly opened workbench in view so a successful import is apparent.
    // During new-room handoff, keep the explicit confirmation banner visible.
    const frame = window.requestAnimationFrame(() => {
      const workspace = workspaceRef.current;
      if (workspace && typeof workspace.scrollIntoView === "function") workspace.scrollIntoView({ block: "start" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [pendingRoomModule, selectedModuleId, selectedRevision]);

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
      const resultWarnings = moduleSourceWarnings(moduleWithVisualSelection, result.warnings ?? []);
      if (workspace.draft.trim()) {
        workspace.candidateSourceText = result.normalizedText ?? sourceText;
        workspace.candidateWarnings = resultWarnings;
        setReparseCandidate(moduleWithVisualSelection);
        setParserNotice("新解析结果已暂存；当前审校草稿没有被覆盖，请选择采用或保留。");
        return;
      }
      setWarnings(resultWarnings);
      setDraft(stringifyModuleDraft(moduleWithVisualSelection));
      setDraftSourceText(result.normalizedText ?? sourceText);
      setDraftDirty(true);
      setDraftOrigin(mock ? "mock" : "parsed");
      setSourcePending(false);
      setSelectedModuleId(result.module.moduleId);
      setSelectedRevision(result.module.revision);
      setWorkspaceMode("browse");
      setPreparationStage("review");
      task.hasParsedResult = true;
      if (!mock && preparationMode === "keeper-reference" && (!moduleWithVisualSelection.keeperGuide?.preparation || moduleWithVisualSelection.keeperGuide.preparation.scenes.length < moduleWithVisualSelection.scenes.length || moduleWithVisualSelection.keeperGuide.preparation.cast.length < moduleWithVisualSelection.npcs.length || moduleWithVisualSelection.scenes.some((scene) => !hasCompleteScenePublications(moduleWithVisualSelection, scene.id, moduleWithVisualSelection.keeperGuide?.preparation?.scenes.find((entry) => entry.sceneId === scene.id)?.publicEntities)))) {
        const normalizedText = result.normalizedText ?? sourceText;
        // Keep the successful extraction recoverable before the second AI task starts.
        await persistDraftRecovery({
          draftId: ACTIVE_MODULE_DRAFT_ID, package: moduleWithVisualSelection,
          sourceText: normalizedText, sourceName, warnings: result.warnings ?? [], updatedAt: new Date().toISOString(),
        });
        if (task.stopped || activeParseTaskRef.current !== task) return;
        setGuideBusy(true);
        try {
          let expectedDraft = stringifyModuleDraft(moduleWithVisualSelection);
          await prepareKeeperGuide({ modulePackage: moduleWithVisualSelection, sourceText: normalizedText, provider: parserProvider, model, signal: task.controller.signal,
            onPartial: async (guide) => {
              if (task.stopped || activeParseTaskRef.current !== task) throw new Error("主持引导已停止");
              if (draftValueRef.current !== expectedDraft) throw new Error("资料在生成期间已改变，请基于当前内容继续整理；你的修改没有被覆盖。");
              const prepared = withModuleDraftKeeperGuide(moduleWithVisualSelection, guide);
              expectedDraft = stringifyModuleDraft(prepared);
              draftValueRef.current = expectedDraft;
              setDraft(expectedDraft);
              await persistDraftRecovery({ draftId: ACTIVE_MODULE_DRAFT_ID, package: prepared, sourceText: normalizedText, sourceName, warnings: result.warnings ?? [], updatedAt: new Date().toISOString() });
            },
          });
        } catch (cause) {
          if (activeParseTaskRef.current === task) setGuideError(task.stopped
            ? "主持引导已停止；提取完成的资料与原文已保留，可以稍后补全。"
            : `资料已保留，主持引导未完成：${cause instanceof Error ? cause.message : String(cause)}`);
        } finally { if (activeParseTaskRef.current === task) setGuideBusy(false); }
      }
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

  const prepareCurrentModule = async () => {
    if (!parsedDraft?.success || busy || savingDraft || guideTaskRef.current) return;
    setPreparationMode("keeper-reference");
    const originalDraft = draft;
    const modulePackage = parsedDraft.data;
    const controller = new AbortController();
    guideTaskRef.current = controller;
    setGuideBusy(true);
    setGuideError(undefined);
    try {
      let expectedDraft = originalDraft;
      await prepareKeeperGuide({ modulePackage, sourceText: draftSourceText, provider: parserProvider, model, signal: controller.signal,
        onPartial: async (keeperGuide) => {
          if (controller.signal.aborted) throw new Error("主持引导已停止");
          if (draftValueRef.current !== expectedDraft) throw new Error("资料在生成期间已改变，请基于当前内容继续整理；你的修改没有被覆盖。");
          const prepared = withModuleDraftKeeperGuide(modulePackage, keeperGuide);
          expectedDraft = stringifyModuleDraft(prepared);
          draftValueRef.current = expectedDraft;
          setDraft(expectedDraft);
          setDraftDirty(true);
          if (!recoveryDraft) await persistDraftRecovery({ draftId: ACTIVE_MODULE_DRAFT_ID, package: prepared, sourceText: draftSourceText, sourceName, warnings, updatedAt: new Date().toISOString() });
        },
      });
    } catch (cause) {
      if (!controller.signal.aborted) setGuideError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (guideTaskRef.current === controller) { guideTaskRef.current = undefined; setGuideBusy(false); }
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

  const saveDraft = async () => {
    setSavingDraft(true);
    setWorkflowError(undefined);
    try {
      const candidate = parseModuleDraftJson(draft);
      const repository = await getRepository();
      const storedModules = await repository.listModules();
      const modulePackage = nextModuleRevision(candidate, storedModules.map((item) => item.package));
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
      // Only clear the recovery slot when it belongs to the draft that was
      // just saved; a pending, unrestored recovery draft must survive.
      if (!recoveryDraft) await invalidateDraftRecovery(modulePackage.moduleId);
      await refreshLibrary();
      workspace.checkpoint.baseRevision = modulePackage.revision;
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

  const removeModule = async (moduleId: string) => {
    if (savingDraft) return;
    const modulePackage = modules.find((item) => item.moduleId === moduleId);
    const revisionCount = moduleHistories[moduleId]?.length ?? 1;
    if (!window.confirm(`确认删除本机的“${modulePackage?.metadata.title ?? moduleId}”以及全部 ${revisionCount} 个历史版本？已经发给玩家的内容和跑团记录不会消失，但以后无法再从本机打开这份备团资料。`)) return;
    try {
      const repository = await getRepository();
      await repository.deleteModule(moduleId);
      if (useAppStore.getState().pendingRoomModule?.moduleId === moduleId) setPendingRoomModule(undefined);
      const storedRemaining = await refreshLibrary();
      if (selectedModuleId === moduleId) {
        const next = storedRemaining[0];
        if (next) showStoredModule(next);
        else clearSelectedModule();
      }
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
      const pending = useAppStore.getState().pendingRoomModule;
      if (pending?.moduleId === modulePackage.moduleId && pending.revision === modulePackage.revision) setPendingRoomModule(undefined);
      const storedRemaining = await refreshLibrary();
      if (selectedModuleId === modulePackage.moduleId && selectedRevision === modulePackage.revision) {
        const next = await repository.getModule(modulePackage.moduleId) ?? storedRemaining[0];
        if (next) showStoredModule(next);
        else clearSelectedModule();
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
        const pending = useAppStore.getState().pendingRoomModule;
        if (pending?.moduleId === WEB_TRIAL_SAMPLE_MODULE_ID) setPendingRoomModule(undefined);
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
    });
    setActiveView("lobby");
  };

  const switchModule = async (
    modulePackage: ModulePackageV1,
    options: SwitchModuleOptions = {},
  ) => {
    if (!session || !canManageRoomModule || savingDraft) return;
    try {
      if (sessionV2) {
        if (!sessionV2.isHost) {
          const stored = await (await getRepository()).getModule(modulePackage.moduleId, modulePackage.revision);
          await sessionV2.provideKeeperModule(stored ?? { package: modulePackage, sourceText: "" });
        }
        await sessionV2.submitConfirmed({
          type: "module.switched",
          audience: { kind: "room" },
          payload: {
            moduleId: modulePackage.moduleId,
            revision: modulePackage.revision,
            title: modulePackage.metadata.title,
          },
        });
      } else if (sessionV1) {
        await sessionV1.submit("module.switch", { moduleId: modulePackage.moduleId, revision: modulePackage.revision, title: modulePackage.metadata.title });
      }
      setPreparationStage("room");
      const pending = useAppStore.getState().pendingRoomModule;
      if (pending?.moduleId === modulePackage.moduleId && pending.revision === modulePackage.revision) {
        setPendingRoomModule(undefined);
        setActiveView("room");
      } else if (options.returnToRoom && sessionV2) {
        // A V2 host submission resolves only after the host has accepted and
        // persisted the authoritative event. Do not leave the workbench on an
        // optimistic click: a rejected switch must remain here with its error.
        setActiveView("room");
      }
      setError(undefined);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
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

  const showSavedHandoff = !draftDirty && !sourcePending && parsedDraft?.success;
  const roomHandoff = (pendingRoomModule || showSavedHandoff || preparationStage === "room") && (
    <section id={preparationTarget("room")} tabIndex={-1} aria-label="房间交接" className="grid scroll-mt-4 gap-3">
      {pendingRoomModule && (
        <section aria-label="新房间模组交接" className="rounded-xl border border-brass/50 bg-brass/5 p-4">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="min-w-0">
              <p className="text-xs font-semibold uppercase tracking-[.18em] text-brass">{currentRoom ? "房间已经建好 · 还差最后确认" : "新团备团计划"}</p>
              <h2 className="mt-1 font-semibold text-ink">{pendingRoomModule.title} · 第 {pendingRoomModule.revision} 版</h2>
              <p className="mt-2 text-sm leading-6 text-zinc-400">
                {!currentRoom
                  ? "这份模组已经预选，但房间还没创建。继续建房不会公开任何模组正文。"
                  : currentRoom.localRole !== "host"
                    ? "当前进入的是玩家房间，不能把 KP 模组带入；你可以取消这次预选，模组本身仍会留在资料库。"
                    : !pendingModulePackage
                      ? "房间已经创建，但正在读取预选的模组版本；在确认前，房间尚未使用任何模组。"
                      : canManageRoomModule
                        ? "房间已经连接，但这份模组尚未带入。请确认后再进入现场；只会发布模组名称和版本，不会公开正文。"
                        : "房间已经创建，但连接尚未准备好。连接恢复后再确认；现在不会把模组标记为房间使用中。"}
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              {!currentRoom && <Button onClick={() => setActiveView("lobby")}><Play className="mr-2 h-4 w-4" />继续创建房间</Button>}
              {currentRoom?.localRole === "host" && pendingModulePackage && (
                <Button disabled={!canManageRoomModule} onClick={() => void switchModule(pendingModulePackage)}>
                  <Play className="mr-2 h-4 w-4" />确认使用并进入现场
                </Button>
              )}
              <Button variant="ghost" onClick={() => setPendingRoomModule(undefined)}>{currentRoom ? "稍后再决定" : "取消预选"}</Button>
            </div>
          </div>
        </section>
      )}
      {!pendingRoomModule && preparationStage === "room" && (draftDirty || sourcePending || !currentPackage) && (
        <p className="rounded-lg border border-zinc-800 p-4 text-sm text-zinc-400">带入房间前，请先从资料库打开已保存的版本，或检查并保存当前草稿。</p>
      )}
      <fieldset disabled={savingDraft} className="contents">
        {showSavedHandoff && (
          <div aria-label="模组已保存" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-emerald-900/50 bg-emerald-950/15 px-3 py-3 text-xs text-emerald-200">
            <div className="flex min-w-0 items-start gap-2">
              <Check className="mt-0.5 h-4 w-4 shrink-0" />
              <div>
                <p className="font-medium">备团资料已保存</p>
                <p className="mt-1 leading-5 text-zinc-400">
                  {isActiveRoomModule(parsedDraft.data)
                    ? "本次跑团正在使用它。进入房间后，KP 可以随时查阅并公开其中的场景、地点、人物和线索。"
                    : canManageRoomModule
                    ? "最后一步：把它用于当前房间，进入房间后就能直接查阅和公开内容。"
                    : currentRoom?.localRole === "host"
                    ? "连接回你的房间后，即可把它用于本次跑团。"
                    : "可以直接用这份资料开新团；建房成功后仍会让你最后确认一次。"}
                </p>
              </div>
            </div>
            {canManageRoomModule && !isActiveRoomModule(parsedDraft.data) && (canManageV2RoomModule ? <div className="flex flex-wrap gap-2">
              <Button aria-label={`用于本次跑团并回到现场：${parsedDraft.data.metadata.title}`} onClick={() => void switchModule(parsedDraft.data, { returnToRoom: true })}>
                <Play className="mr-2 h-4 w-4" />用于本次跑团并回到现场
              </Button>
              <Button aria-label={`用于本次跑团，继续备团：${parsedDraft.data.metadata.title}`} variant="secondary" onClick={() => void switchModule(parsedDraft.data)}>
                <Save className="mr-2 h-4 w-4" />用于本次跑团，继续备团
              </Button>
            </div> : (
              <Button aria-label={`用于本次跑团：${parsedDraft.data.metadata.title}`} onClick={() => void switchModule(parsedDraft.data)}>
                <Play className="mr-2 h-4 w-4" />用于本次跑团
              </Button>
            ))}
            {currentRoom?.localRole === "host" && isActiveRoomModule(parsedDraft.data) && (
              <Button onClick={() => setActiveView("room")}><Play className="mr-2 h-4 w-4" />回到现场</Button>
            )}
            {!currentRoom && (
              <Button aria-label={`用这份模组开新团：${parsedDraft.data.metadata.title}`} onClick={() => startNewRoomWithModule(parsedDraft.data)}>
                <Play className="mr-2 h-4 w-4" />用这份模组开新团
              </Button>
            )}
          </div>
        )}
      </fieldset>
    </section>
  );

  return (
    <div ref={preparationRef} className="h-full overflow-y-auto p-7">
      <div className="mx-auto grid max-w-6xl gap-6">
        <header>
          <p className="text-xs uppercase tracking-[.3em] text-brass">开团前准备</p>
          <h1 className="mt-2 font-serif text-3xl text-ink">把模组变成随手可查的备团资料</h1>
          {isWebTrial ? <p className="mt-2 text-sm text-zinc-400">载入试玩样例，或导入手头已整理的模组包。完整备团资料留在 KP 的浏览器里。</p> : modules.length > 0 ? <p className="mt-2 text-sm text-zinc-400">从“我的备团资料”继续查看已保存的模组，也可以整理新原文或导入其他模组包。完整模组始终只留在 KP 本机。</p> : <p className="mt-2 text-sm text-zinc-400">选中原文后，AI 会帮你整理场景、地点、人物和线索。你检查并保存，再把它用于本次跑团；完整模组始终只留在 KP 本机。</p>}
        </header>
        {isWebTrial && <Panel aria-label="浏览器试玩样例" className="flex flex-wrap items-center justify-between gap-4 border-brass/40 bg-brass/5">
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
        {pendingRoomModule && roomHandoff}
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
        <PreparationSteps stage={preparationStage} completed={completedSteps} disabled={savingDraft} onChange={navigatePreparation} />
        {[...workspaceMemory.values()].some((item) => item !== workspace && (item.draftDirty || item.sourcePending || item.parsing)) && <section aria-label="已挂起的模组工作区" className="flex flex-wrap gap-2">
          {[...workspaceMemory.values()].filter((item) => item !== workspace && (item.draftDirty || item.sourcePending || item.parsing)).map((item) => <Button key={moduleWorkspaceKey(item.checkpoint)} variant="secondary" disabled={savingDraft} onClick={() => {
            persistWorkspace(workspace); activeWorkspace = item; persistWorkspace(item); notifyWorkspace();
          }}>继续草稿：{item.checkpoint.lastValidPackage?.metadata.title ?? item.sourceName}{item.parsing ? "（解析中）" : ""}</Button>)}
        </section>}
        <div className="grid gap-5 xl:grid-cols-[390px_minmax(0,1fr)]">
          <div className="grid content-start gap-5">
            <Panel id={preparationTarget("saved")} tabIndex={-1} role="region" aria-label="我的备团资料" className="grid scroll-mt-4 gap-3">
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
                <h2 className="font-semibold">我的备团资料</h2>
                <Button variant="secondary" className="h-8 px-2 text-xs" onClick={() => void importPackage()}>
                  <Upload className="mr-1.5 h-3.5 w-3.5" />导入已整理的模组包
                </Button>
              </div>
              <p className="mt-2 text-xs text-zinc-400">拖入模组包或迁移备份即可在本机打开，无需配置 AI。</p>
              </div>
              {!isWebTrial && localAiRuntime === "web-bridge" && <WorkspaceModulePackages onImport={importPackageFile} disabled={busy || parsing || guideBusy || savingDraft || sourceLoading} />}
              {modules.length > 0 && <p className="text-xs leading-5 text-zinc-400">已保存的资料可直接打开，无需再次整理或导入。</p>}
              {modules.length === 0 && <p className="text-sm leading-6 text-zinc-500">{isWebTrial ? "载入的试玩样例和导入的模组包都会出现在这里。" : "这里还没有备团资料。请从下方选择原文，让 AI 先帮你整理；如果同伴发来了模组包，也可以直接导入。"}</p>}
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
                      {canManageRoomModule && !activeLatest && (canManageV2RoomModule ? <>
                        <Button aria-label={`用于本次跑团并回到现场：${modulePackage.metadata.title}`} className="h-8 px-2 text-xs" onClick={() => void switchModule(modulePackage, { returnToRoom: true })}><Play className="mr-1 h-3.5 w-3.5" />用于本次跑团并回到现场</Button>
                        <Button aria-label={`用于本次跑团，继续备团：${modulePackage.metadata.title}`} variant="ghost" className="h-8 px-2 text-xs" onClick={() => void switchModule(modulePackage)}><Save className="mr-1 h-3.5 w-3.5" />用于本次跑团，继续备团</Button>
                      </> : <Button aria-label={`用于本次跑团：${modulePackage.metadata.title}`} className="h-8 px-2 text-xs" onClick={() => void switchModule(modulePackage)}><Play className="mr-1 h-3.5 w-3.5" />用于本次跑团</Button>)}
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
                              {canManageRoomModule && !active && <Button aria-label={`切换房间模组版本：${stored.package.metadata.title} v${revision}`} title="用于本次跑团" variant="ghost" className="h-7 px-1.5" onClick={() => void switchModule(stored.package)}><Play className="h-3.5 w-3.5" /></Button>}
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
            </Panel>
            {isWebTrial && (["source", "parse"] as const).map((step) => <section
              key={step} id={preparationTarget(step)} tabIndex={-1} hidden={preparationStage !== step}
              className="scroll-mt-4 rounded-lg border border-zinc-800 p-4 text-sm text-zinc-400"
            >{step === "source" ? "试玩页可从资料库载入预写样例或导入已整理的模组包。" : "试玩页不运行 AI 解析，请在 KP 开发页或桌面端整理模组原文。"}</section>)}
            {!isWebTrial && <details
              id={preparationTarget("source")}
              tabIndex={-1}
              open={modules.length === 0 || sourcePreparationOpen || hasSource || parsing || draftDirty}
              onToggle={(event) => setSourcePreparationOpen(event.currentTarget.open)}
              className="scroll-mt-4 rounded-xl border border-zinc-800"
            >
              <summary className="cursor-pointer p-4 text-sm font-semibold text-zinc-300">整理新模组原文</summary>
              <Panel aria-label="模组解析步骤" className="grid gap-4 border-0">
              {draft && <Button variant="secondary" disabled={savingDraft} onClick={() => navigatePreparation("review")}>继续审校当前草稿</Button>}
              <fieldset aria-label="整理模式" disabled={busy || guideBusy || savingDraft} className="grid gap-2">
                <legend className="mb-2 text-sm font-semibold">整理模式</legend>
                <label className={`cursor-pointer rounded-lg border p-3 ${preparationMode === "play-aid" ? "border-brass bg-brass/5" : "border-zinc-800"}`}>
                  <span className="flex items-center gap-2 text-sm font-medium"><input type="radio" name="preparation-mode" aria-label="跑团辅助" checked={preparationMode === "play-aid"} onChange={() => setPreparationMode("play-aid")} />跑团辅助</span>
                  <p className="mt-1 text-xs leading-5 text-zinc-400">整理委托与调查目标、场景、人物、线索和地图资料，供熟悉模组的 KP 查阅和使用。</p>
                </label>
                <label className={`cursor-pointer rounded-lg border p-3 ${preparationMode === "keeper-reference" ? "border-brass bg-brass/5" : "border-zinc-800"}`}>
                  <span className="flex items-center gap-2 text-sm font-medium"><input type="radio" name="preparation-mode" aria-label="主持参考" checked={preparationMode === "keeper-reference"} onChange={() => setPreparationMode("keeper-reference")} />主持参考</span>
                  <p className="mt-1 text-xs leading-5 text-zinc-400">包含跑团辅助的全部资料，再补真相、开场、人物扮演和逐幕建议，帮助不熟悉模组的 KP 备团。</p>
                </label>
              </fieldset>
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
                  {!parsing && progress.length > 0 && draftDirty && (
                    <p className="flex items-center gap-1.5 text-xs text-emerald-300"><Check className="h-3.5 w-3.5" />整理完成，请到右侧检查关键资料。</p>
                  )}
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
              </Panel>
            </details>}

          </div>
          <Panel ref={workspaceRef} id={preparationTarget("review")} tabIndex={-1} className="flex min-h-[700px] scroll-mt-4 flex-col gap-4 xl:h-[calc(100vh-10rem)]">
            <fieldset disabled={savingDraft} className="contents">
            {reparseCandidate && <section aria-label="待采用的新解析结果" className="grid gap-3 rounded-lg border border-brass/40 p-4">
              <p>新解析结果：{reparseCandidate.metadata.title}。当前审校草稿仍保留；采用后将替换当前草稿。</p>
              <div className="flex flex-wrap gap-2"><Button disabled={savingDraft || parsing} onClick={() => {
                setGuideNoteDrafts({});
                setDraft(stringifyModuleDraft(reparseCandidate));
                setDraftSourceText(workspace.candidateSourceText ?? sourceText);
                setWarnings(workspace.candidateWarnings ?? []);
                setDraftDirty(true); setDraftOrigin("parsed"); setSourcePending(false);
                setSelectedModuleId(reparseCandidate.moduleId); setSelectedRevision(reparseCandidate.revision);
                setWorkspaceMode("browse"); setPreparationStage("review"); setReparseCandidate(null);
              }}>采用新解析结果覆盖当前草稿</Button><Button variant="secondary" disabled={savingDraft} onClick={() => { setReparseCandidate(null); setPreparationStage("review"); }}>保留当前审校草稿</Button></div>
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
                        ? "这是离线模拟结果（未调用 Codex 或 DeepSeek）。可以直接保存使用，也可以返回左侧做真实整理。"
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
                  <Button onClick={() => void saveDraft()} disabled={!parsedDraft?.success || savingDraft || guideBusy}>
                    {savingDraft ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Save className="mr-2 h-4 w-4" />}
                    {savingDraft ? "正在保存" : draftOrigin === "parsed" ? "确认并保存备团资料" : "保存修改"}
                  </Button>
                </div>
                {warnings.length > 0 && (
                  <div aria-label="解析提醒" className="mt-3 grid gap-1 rounded-md border border-amber-900/60 bg-zinc-950/35 p-3">
                    <p className="text-xs font-medium text-amber-200">保存前请留意</p>
                    {warnings.map((warning) => <p key={warning} className="text-xs text-amber-300">{warning}</p>)}
                  </div>
                )}
              </section>
            )}
            {!draftDirty && warnings.length > 0 && (
              <div aria-label="模组处理提醒" className="grid gap-1 rounded-md border border-amber-900/60 bg-amber-950/20 p-3">
                {warnings.map((warning) => <p key={warning} className="text-xs text-amber-300">{warning}</p>)}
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
                    aria-selected={workspaceMode === (draftBlueprint ? "json" : "structured")}
                    disabled={!parsedDraft?.success}
                    onClick={() => setWorkspaceMode(draftBlueprint ? "json" : "structured")}
                    className={`flex h-8 items-center gap-1.5 rounded px-2.5 text-xs transition disabled:opacity-30 ${workspaceMode === (draftBlueprint ? "json" : "structured") ? "bg-zinc-800 text-brass" : "text-zinc-500 hover:text-zinc-200"}`}
                  >
                    {draftBlueprint ? <Code2 className="h-3.5 w-3.5" /> : <LayoutList className="h-3.5 w-3.5" />}
                    {draftBlueprint ? "编辑 V2 JSON" : "检查并修正"}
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

            {!draft && (
              <div className="grid min-h-96 flex-1 place-items-center rounded-xl border border-dashed border-zinc-800 text-center text-sm text-zinc-500">
                <div><BookOpen className="mx-auto mb-3 h-8 w-8 text-zinc-700" /><p>导入、解析或打开一个模组后，这里会显示人物、地点与线索。</p></div>
              </div>
            )}

            {draft && workspaceMode === "browse" && parsedDraft?.success && (
              <div className="min-h-0 flex-1 overflow-y-auto pr-1">
                {parsedDraft.data.keeperGuide || preparationMode === "keeper-reference" || guideBusy ? <KeeperPreparationReader
                  key={parsedDraft.data.moduleId}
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
                  onGenerate={isWebTrial ? undefined : () => void prepareCurrentModule()}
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
                /> : <section aria-label="补充主持参考" className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-zinc-800 p-4">
                  <p className="text-sm text-zinc-400">跑团资料已就绪。需要真相梳理和逐幕建议时，可直接在这些资料上补充。</p>
                  <Button variant="secondary" disabled={busy || guideBusy || isMockDraft || !localAiAvailable} onClick={() => void prepareCurrentModule()}>补充主持参考</Button>
                </section>}
                <ModuleSourceAssetsPanel
                  modulePackage={parsedDraft.data}
                  sourceFile={sourceFile}
                  onChange={(next) => {
                    setDraft(stringifyModuleDraft(next));
                    setDraftDirty(true);
                    setWarnings((current) => moduleSourceWarnings(next, current));
                  }}
                />
                <ModuleEntityBrowser key={`${parsedDraft.data.moduleId}-${parsedDraft.data.revision}-${libraryLookup?.sequence ?? 0}`} modulePackage={parsedDraft.data}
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

            {draft && workspaceMode === "json" && (
              <Textarea
                value={draft}
                onChange={(event) => { setDraft(event.target.value); setDraftDirty(true); }}
                placeholder="高级：在这里查看或编辑模组的底层 JSON 数据。"
                className="min-h-0 flex-1 font-mono text-xs leading-5"
                spellCheck={false}
              />
            )}

            {draft && !parsedDraft?.success && (
              <div className="max-h-28 overflow-auto rounded bg-red-950/40 p-2 text-xs text-red-300">
                底层数据无法保存：{parsedDraft ? parsedDraft.error.issues.slice(0, 5).map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("；") : "不是有效 JSON"}
              </div>
            )}
            </fieldset>
          </Panel>
        </div>
        {!pendingRoomModule && roomHandoff}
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
  );
}

function PreparationSteps({ stage, completed, onChange, disabled }: { stage: PreparationStage; completed: Record<PreparationStage, boolean>; onChange: (step: PreparationStage) => void; disabled?: boolean }) {
  const steps: Array<{ id: PreparationStage; label: string }> = [
    { id: "source", label: "原文与模式" },
    { id: "parse", label: "解析抽取" },
    { id: "review", label: "审校编辑" },
    { id: "saved", label: "已保存版本" },
    { id: "room", label: "带入房间" },
  ];
  return (
    <ol aria-label="模组准备进度" className="grid grid-cols-2 gap-2 rounded-xl border border-zinc-800 bg-zinc-900/55 p-3 sm:grid-cols-5">
      {steps.map((step, index) => {
        const complete = completed[step.id];
        const active = step.id === stage;
        return (
          <li
            key={step.id}
            aria-current={active ? "step" : undefined}
            className={`flex items-center gap-2 rounded-lg px-2.5 py-2 text-xs ${active ? "bg-brass/10 text-brass" : complete ? "text-emerald-300" : "text-zinc-600"}`}
          >
            <button type="button" disabled={disabled} onClick={() => onChange(step.id)} aria-controls={preparationTarget(step.id)} aria-current={active ? "step" : undefined} className="flex items-center gap-2 text-left">
            <span className={`grid h-5 w-5 shrink-0 place-items-center rounded-full border text-[10px] font-semibold ${active ? "border-brass" : complete ? "border-emerald-700" : "border-zinc-700"}`}>
              {complete ? <Check role="img" aria-label="已完成" className="h-3 w-3" /> : index + 1}
            </span>
            {step.label}
            </button>
          </li>
        );
      })}
    </ol>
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
                  title={item.id}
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

function nextModuleRevision(candidate: ModulePackageV1, modules: ModulePackageV1[]): ModulePackageV1 {
  const existing = modules.find((item) => item.moduleId === candidate.moduleId);
  const now = new Date().toISOString();
  const blueprint = extractModuleV2Blueprint(candidate);
  const revision = existing ? Math.max(candidate.revision, existing.revision + 1) : candidate.revision;
  const metadata = {
    ...(blueprint ?? candidate).metadata,
    createdAt: existing?.metadata.createdAt ?? candidate.metadata.createdAt,
    updatedAt: now,
  };
  return blueprint
    ? asModulePackageV1View(modulePackageV2Schema.parse({ ...blueprint, revision, metadata }))
    : modulePackageSchema.parse({ ...candidate, revision, metadata });
}
