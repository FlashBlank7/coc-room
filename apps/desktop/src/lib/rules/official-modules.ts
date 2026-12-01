import { z } from "zod";
import { entityIdSchema } from "@coc-room/protocol";

export const moduleSourceTierSchema = z.enum(["official", "module", "custom"]);
export type ModuleSourceTier = z.infer<typeof moduleSourceTierSchema>;
export const officialModuleSchema = z.object({
  id: entityIdSchema,
  title: z.string().trim().min(1).max(240),
  englishTitle: z.string().trim().min(1).max(240),
  aliases: z.array(z.string().trim().min(1).max(240)).max(40),
  source: z.string().trim().min(1).max(2_000),
  url: z.string().url().max(2_000),
}).strict();
export type OfficialModule = z.infer<typeof officialModuleSchema>;

const ADVENTURES = "https://www.chaosium.com/cthulhu-adventures/";
const STARTER = "https://www.chaosium.com/call-of-cthulhu-starter-set/";
function moduleEntry(id: string, title: string, englishTitle: string, url: string, aliases: string[] = []): OfficialModule {
  return officialModuleSchema.parse({ id, title, englishTitle, aliases, source: "Chaosium 官方出版目录确认英文作品身份；中文名和别名为检索映射，不声明为官方中文出版名", url });
}

/** Bibliographic identity only; this registry does not contain scenario text or pregens.
 * Publication identities checked on Chaosium's site, 2026-12-01.
 */
export const officialModules: readonly OfficialModule[] = [
  moduleEntry("the-haunting", "鬼屋", "The Haunting", ADVENTURES, ["科比特老宅", "闹鬼", "Haunting"]),
  moduleEntry("the-dead-boarder", "死去的房客", "The Dead Boarder", ADVENTURES, ["死去的房客（扩展版）", "Dead Boarder"]),
  moduleEntry("the-lightless-beacon", "无光的灯塔", "The Lightless Beacon", ADVENTURES, ["灯塔", "黯淡灯塔", "Lightless Beacon"]),
  moduleEntry("alone-against-the-flames", "向火独行", "Alone Against the Flames", ADVENTURES, ["独抗烈焰", "孤身对抗烈焰"]),
  moduleEntry("paper-chase", "追书狂", "Paper Chase", STARTER, ["纸追逐", "追逐纸页"]),
  moduleEntry("edge-of-darkness", "黑暗边缘", "Edge of Darkness", STARTER, ["边缘琥珀"]),
  moduleEntry("dead-man-stomp", "亡者之舞", "Dead Man Stomp", STARTER, ["死人之舞"]),
  moduleEntry("masks-of-nyarlathotep", "奈亚拉托提普的面具", "Masks of Nyarlathotep", "https://www.chaosium.com/masks-of-nyarlathotep-slipcase-set/", ["奈亚的面具", "面具"]),
  moduleEntry("horror-on-the-orient-express", "东方快车上的恐怖", "Horror on the Orient Express", "https://www.chaosium.com/horror-on-the-orient-express-2-volume-set/", ["东方快车惊魂", "东方快车恐怖事件"]),
  moduleEntry("dead-light", "死光", "Dead Light", "https://www.chaosium.com/dead-light-and-other-dark-turns/"),
  moduleEntry("crimson-letters", "绯红书信", "Crimson Letters", "https://www.chaosium.com/call-of-cthulhu-keeper-rulebook-hardcover/", ["The Crimson Letters"]),
  moduleEntry("amidst-the-ancient-trees", "古树之中", "Amidst the Ancient Trees", "https://www.chaosium.com/call-of-cthulhu-keeper-rulebook-hardcover/"),
  moduleEntry("blackwater-creek", "黑水溪", "Blackwater Creek", "https://marketplace.roll20.net/browse/module/14001/blackwater-creek-module"),
  moduleEntry("starter-set", "入门套装", "Starter Set", STARTER, ["Call of Cthulhu Starter Set"]),
];
export const OFFICIAL_MODULES = officialModules;

/** Exact normalized matches avoid granting official badges from a substring. */
export function normalizeModuleTitle(title: string): string {
  return title.normalize("NFKC").toLocaleLowerCase().replace(/[\s《》〈〉“”"'‘’.,，。:：!！?？·—_-]/gu, "");
}

export function findOfficialModule(moduleTitle: string, registry: readonly OfficialModule[] = officialModules): OfficialModule | undefined {
  const normalized = normalizeModuleTitle(moduleTitle);
  if (!normalized) return undefined;
  return registry.find((item) => [item.id, item.title, item.englishTitle, ...item.aliases].some((title) => normalizeModuleTitle(title) === normalized));
}

/** An explicit origin describes the selected revision and takes precedence over a name. */
export function resolveModuleSourceTier(moduleTitle: string, explicitOriginTier?: ModuleSourceTier, registry: readonly OfficialModule[] = officialModules): ModuleSourceTier {
  if (explicitOriginTier !== undefined) return moduleSourceTierSchema.parse(explicitOriginTier);
  if (!moduleTitle.trim()) return "custom";
  return findOfficialModule(moduleTitle, registry) ? "official" : "module";
}
