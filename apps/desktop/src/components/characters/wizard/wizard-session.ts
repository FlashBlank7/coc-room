import { characterDraftStorageScope, type CharacterDraftCheckpoint, type CharacterDraftScope, type CharacterWizardSession } from "../../../data/character-draft-storage";
import type { ScopedAiCompletionMask } from "../../../ai/scoped-character-completion";

export type WizardAiEntry = "full-ai" | "step7-backstory";
export type WorkbenchWizardSession = CharacterWizardSession & { rollSetNumber?: number };

export function defaultWizardAiScope(entry: WizardAiEntry): ScopedAiCompletionMask {
  const full = entry === "full-ai";
  return { identity: full, characteristics: false, occupationAndSkills: full, weaponsAndGear: full, backstory: true };
}

// A partial form can be temporarily invalid, and sessionStorage can reject a
// write. Keep that newer snapshot for sidebar returns without altering the
// last durable checkpoint or claiming it will survive a reload.
const transientDrafts = new Map<string, CharacterDraftCheckpoint>();

export function retainTransientCharacterDraft(draft: CharacterDraftCheckpoint) {
  transientDrafts.set(draft.scope, draft);
}

export function readTransientCharacterDraft(scope: string | CharacterDraftScope) {
  return transientDrafts.get(typeof scope === "string" ? scope : characterDraftStorageScope(scope));
}

export function discardTransientCharacterDraft(scope: string | CharacterDraftScope) {
  return transientDrafts.delete(typeof scope === "string" ? scope : characterDraftStorageScope(scope));
}

export function createWizardSession(scope: CharacterDraftScope): WorkbenchWizardSession {
  return { draftId: crypto.randomUUID(), editRevision: 0, entry: "selector", method: "guided", step: 0, returnStep: null,
    rollSetNumber: 1,
    aiDraftState: { prompt: "", eraHint: "", gender: "", randomMode: true,
      scopeMask: defaultWizardAiScope("full-ai"), candidatePreview: null },
    appliedRollEventIds: [], scope };
}
