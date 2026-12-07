import { type ModulePackageV1, type extractModuleV2Blueprint } from "@coc-room/protocol";

// These synonyms belong to the published Haunting package, and only target
// anchors actually present in the selected blueprint.
export const hauntingLocationTerms: readonly (readonly [RegExp, readonly string[]])[] = [
  [/科比特(?:老)?宅(?:的)?(?:隔壁|附近)|(?:去|问|访)邻居/u, ["Asking Around the Neighborhood"]],
  [/市政档案(?:处|馆)?|地契登记/u, ["Hall of Records"]],
  [/波士顿环球报|环球报(?:社)?/u, ["The Boston Globe"]],
  [/科比特(?:老)?宅(?:的)?(?:正门|外观|门外|门口)|^科比特(?:老)?宅$/u, ["Approaching Corbitt House"]],
  [/一楼|底楼|首层/u, ["Exploring the Ground Floor"]],
  [/二楼|楼上/u, ["Exploring the Upper Floor"]],
  [/地下室|地窖/u, ["Descending to the Basement", "The Floating Knife", "Entering Room 4"]],
];

export function usesHauntingLocationTerms(module: ModulePackageV1, blueprint: NonNullable<ReturnType<typeof extractModuleV2Blueprint>>): boolean {
  const identity = [
    module.moduleId.replace(/[-_./]+/gu, " "), module.metadata.title,
    blueprint.moduleId.replace(/[-_./]+/gu, " "), blueprint.metadata.title,
  ];
  const named = [...blueprint.scenes.map(scene => scene.name),
    ...blueprint.locations.flatMap(location => [location.trueName, location.safePublicName, ...location.aliases]),
    ...blueprint.npcs.flatMap(npc => [npc.trueName, npc.safePublicAlias, ...npc.aliases])];
  const landmarks = [/\bcorbitt\s+house\b|科比特(?:老)?宅/iu, /\bwalter\s+corbitt\b|沃尔特[·・\s]*科比特/iu,
    /\bmacario\b|马卡里奥/iu, /\bboston\s+globe\b|波士顿环球报/iu, /\bchapel\s+of\s+contemplation\b/iu];
  return identity.some(value => /^(?:the\s+haunting(?:\s*[:：·—\-（(].*(?:corbitt|科比特|quickstart|quick-start).*)?|鬼屋|corbitt\s+house|科比特)$/iu.test(value.normalize("NFKC").trim()))
    && landmarks.filter(pattern => named.some(name => pattern.test(name.normalize("NFKC")))).length >= 2;
}

