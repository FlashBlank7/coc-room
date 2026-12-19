import type { ModulePackageV2 } from "@coc-room/protocol";

export type PrintLanguage = "zh-CN" | "zh-TW" | "en" | "ja";
export type PrintBookMode = "keeper" | "player";

export interface PlayerPrintCharacter {
  readonly id: string;
  readonly name: string;
  readonly occupation: string;
  readonly characteristics: Readonly<Record<string, number>>;
  readonly skills: Readonly<Record<string, number>>;
  readonly publicBackstory: string;
  readonly publicGear: readonly string[];
}

/** Deliberately narrow. This is the only model accepted by the player renderer. */
export interface PlayerPrintModel {
  readonly title: string;
  readonly edition: string;
  readonly language: PrintLanguage;
  readonly authors: readonly string[];
  readonly eraSetting: string;
  readonly publicPitch: string;
  readonly chargenRules: readonly string[];
  readonly recommendedSkills: readonly string[];
  readonly investigatorHooks: readonly { title: string; summary: string; recommendedOccupations: readonly string[] }[];
  readonly contentWarnings: readonly string[];
  readonly characters: readonly PlayerPrintCharacter[];
}

export interface PrintBookOptions {
  readonly language?: PrintLanguage;
  readonly edition?: string;
}

export interface RenderedPrintBook {
  readonly title: string;
  readonly mode: PrintBookMode;
  readonly html: string;
  readonly model?: PlayerPrintModel;
}

export type KeeperPrintPackage = ModulePackageV2;
