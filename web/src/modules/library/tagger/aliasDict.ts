/**
 * M3 二次元角色/作品/别名中英词表管理：
 * - 静态加载 public/tagger-dict/zh-aliases.json（开源社区 Danbooru 中文表 + 热门二游精选）；
 * - 支持用户自定义角色/别名词表（IndexedDB settings 表 `tagger-custom-aliases`，最高优先级）；
 * - 提供 Danbooru tag → 中文规范名/所属作品/别名解析 + 优雅后缀兜底；
 * - 提供搜索侧双向别名展开（搜 "芙芙" → 命中 "芙宁娜"，搜 "木偶" → 命中 "桑多涅"）。
 */
import { getDB, SETTINGS_STORE } from "../../../core/storage/idb";
import type {
  AliasDictEntry,
  CharacterTagEntry,
  CopyrightTagEntry,
  CustomAliasEntry,
  RawTagPrediction,
} from "./types";

const CUSTOM_ALIASES_KEY = "tagger-custom-aliases";
const DICT_URL = "/tagger-dict/zh-aliases.json";

/** 常见作品后缀兜底表（即使完整 JSON 尚未载入或角色未收录，也能准确映射作品名） */
const FALLBACK_COPYRIGHT_MAP: Record<string, string> = {
  genshin_impact: "原神",
  "honkai:_star_rail": "崩坏：星穹铁道",
  honkai_impact_3rd: "崩坏3",
  "honkai_(series)": "崩坏系列",
  arknights: "明日方舟",
  wuthering_waves: "鸣潮",
  zenless_zone_zero: "绝区零",
  vocaloid: "Vocaloid",
  touhou: "东方Project",
  blue_archive: "蔚蓝档案",
  azur_lane: "碧蓝航线",
  "fate_(series)": "Fate",
  "fate/grand_order": "Fate/Grand Order",
  "girls'_frontline": "少女前线",
  "reverse:1999": "重返未来：1999",
  umamusume: "赛马娘",
  granblue_fantasy: "碧蓝幻想",
  "punishing:_gray_raven": "战双帕弥什",
  "snowbreak:_containment_zone": "尘白禁区",
  original: "原创",
};

/** 细粒度通用特征词屏蔽表（VLM 已高度覆盖的模板词，避免重复写入 tag 栏） */
const GENERAL_STOPWORDS = new Set([
  "二次元",
  "少女",
  "插画",
  "女孩",
  "独人",
  "单人",
  "高分辨率",
  "看镜头",
]);

let baseDict: Record<string, AliasDictEntry> = {};
let baseLoaded = false;
let loadPromise: Promise<void> | null = null;
let customAliases: CustomAliasEntry[] = [];
let customLoaded = false;

/** 反向查询索引：归一化关键词 → 关联的所有规范名/别名/原 tag（小写） */
let reverseIndex = new Map<string, Set<string>>();

function normKey(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, "_");
}

function normSearchTerm(s: string): string {
  return s.trim().toLowerCase();
}

function addGroupToReverseIndex(terms: string[]): void {
  const cleaned = Array.from(
    new Set(terms.map(normSearchTerm).filter((t) => t.length >= 2)),
  );
  if (cleaned.length < 2) return;
  for (const term of cleaned) {
    let bucket = reverseIndex.get(term);
    if (!bucket) {
      bucket = new Set<string>();
      reverseIndex.set(term, bucket);
    }
    for (const other of cleaned) {
      if (other !== term) bucket.add(other);
    }
  }
}

function rebuildReverseIndex(): void {
  reverseIndex = new Map<string, Set<string>>();
  for (const [tag, entry] of Object.entries(baseDict)) {
    if (entry.cat === "general") continue;
    const baseTag = tag.replace(/\([^()]*\)$/, "").replace(/_+$/, "").replace(/_/g, " ");
    addGroupToReverseIndex([
      entry.zh,
      ...(entry.aliases ?? []),
      tag,
      baseTag,
    ]);
  }
  for (const c of customAliases) {
    const baseTag = c.tag.replace(/\([^()]*\)$/, "").replace(/_+$/, "").replace(/_/g, " ");
    addGroupToReverseIndex([c.zh, ...c.aliases, c.tag, baseTag]);
  }
}

/** 载入静态基础词表（可重复调用，幂等；Node 单测环境可经 setBaseAliasDict 注入） */
export async function ensureAliasDictLoaded(): Promise<void> {
  if (!baseLoaded) {
    if (!loadPromise) {
      loadPromise = (async () => {
        try {
          if (typeof fetch === "function" && typeof window !== "undefined") {
            const res = await fetch(DICT_URL);
            if (res.ok) {
              const json = (await res.json()) as Record<string, AliasDictEntry>;
              if (json && typeof json === "object") {
                baseDict = json;
              }
            }
          }
        } catch {
          /* 词典拉取失败不阻断功能，降级为兜底表 + 用户自定义表 */
        } finally {
          baseLoaded = true;
          rebuildReverseIndex();
        }
      })();
    }
    await loadPromise;
  }
  if (!customLoaded) {
    await loadCustomAliases();
  }
}

/** 供单测/离线脚本直接注入基础词表 */
export function setBaseAliasDict(dict: Record<string, AliasDictEntry>): void {
  baseDict = { ...dict };
  baseLoaded = true;
  rebuildReverseIndex();
}

export async function loadCustomAliases(): Promise<CustomAliasEntry[]> {
  try {
    const db = await getDB();
    const stored = (await db.get(SETTINGS_STORE, CUSTOM_ALIASES_KEY)) as
      | CustomAliasEntry[]
      | undefined;
    customAliases = Array.isArray(stored)
      ? stored.filter(
          (e): e is CustomAliasEntry =>
            !!e &&
            typeof e.tag === "string" &&
            typeof e.zh === "string" &&
            Array.isArray(e.aliases),
        )
      : [];
  } catch {
    customAliases = [];
  }
  customLoaded = true;
  rebuildReverseIndex();
  return [...customAliases];
}

export function getCustomAliasesSync(): CustomAliasEntry[] {
  return [...customAliases];
}

export async function saveCustomAliases(list: CustomAliasEntry[]): Promise<void> {
  const cleaned: CustomAliasEntry[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    const tag = normKey(item.tag || item.zh);
    const zh = item.zh.trim();
    if (!tag || !zh || seen.has(tag)) continue;
    seen.add(tag);
    cleaned.push({
      tag,
      zh,
      aliases: Array.from(
        new Set(item.aliases.map((a) => a.trim()).filter((a) => a && a !== zh)),
      ),
      copyright: item.copyright?.trim() || undefined,
      cat: item.cat ?? "character",
    });
  }
  customAliases = cleaned;
  customLoaded = true;
  rebuildReverseIndex();
  try {
    const db = await getDB();
    await db.put(SETTINGS_STORE, cleaned, CUSTOM_ALIASES_KEY);
  } catch {
    /* 离线/单测无 IndexedDB 时仅保留内存态 */
  }
}

function lookupEntry(rawTag: string): AliasDictEntry | null {
  const key = normKey(rawTag);
  const custom = customAliases.find((c) => normKey(c.tag) === key);
  if (custom) {
    return {
      zh: custom.zh,
      aliases: custom.aliases,
      copyright: custom.copyright,
      cat: custom.cat,
    };
  }
  return baseDict[key] ?? null;
}

/** 将未收录的英文 Danbooru tag 美化为可读名（剥离括号后缀、去下划线、首字母大写） */
function prettifyRawTag(rawTag: string): string {
  const stripped = rawTag.replace(/\([^()]*\)$/, "").replace(/_+$/, "").trim();
  const base = stripped || rawTag.trim();
  return base
    .split("_")
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

/** 从角色 tag 的括号后缀提取所属作品中文名（如 furina_(genshin_impact) → 原神） */
export function resolveCopyrightFromTag(rawTag: string): string | undefined {
  const m = /\(([^()]+)\)$/.exec(rawTag.trim());
  if (!m) return undefined;
  const key = normKey(m[1]);
  const hit = lookupEntry(key);
  if (hit && hit.cat === "copyright") return hit.zh;
  return FALLBACK_COPYRIGHT_MAP[key];
}

/** 解析作品预测项 → CopyrightTagEntry */
export function resolveCopyrightPrediction(pred: RawTagPrediction): CopyrightTagEntry {
  const key = normKey(pred.tag);
  const hit = lookupEntry(key);
  const name = hit?.zh ?? FALLBACK_COPYRIGHT_MAP[key] ?? prettifyRawTag(pred.tag);
  return {
    tag: key,
    name,
    conf: pred.conf,
  };
}

/** 解析角色预测项 → CharacterTagEntry */
export function resolveCharacterPrediction(
  pred: RawTagPrediction,
  fallbackCopyright?: string,
): CharacterTagEntry {
  const key = normKey(pred.tag);
  const hit = lookupEntry(key);
  const copyright =
    hit?.copyright ?? resolveCopyrightFromTag(key) ?? fallbackCopyright;
  if (hit) {
    return {
      tag: key,
      name: hit.zh,
      aliases: hit.aliases && hit.aliases.length > 0 ? [...hit.aliases] : undefined,
      copyright,
      conf: pred.conf,
      source: "tagger",
    };
  }
  return {
    tag: key,
    name: prettifyRawTag(pred.tag),
    copyright,
    conf: pred.conf,
    source: "tagger",
  };
}

/** 解析细粒度通用特征词（仅保留词典中已翻译的精选中文词，屏蔽模板泛词） */
export function resolveGeneralPredictions(
  preds: RawTagPrediction[],
  limit: number,
): Array<{ tag: string; name: string; conf: number }> {
  const out: Array<{ tag: string; name: string; conf: number }> = [];
  const seen = new Set<string>();
  for (const pred of preds) {
    if (out.length >= limit) break;
    const key = normKey(pred.tag);
    const hit = lookupEntry(key);
    if (!hit || hit.cat !== "general") continue;
    const name = hit.zh.trim();
    if (!name || GENERAL_STOPWORDS.has(name) || seen.has(name)) continue;
    seen.add(name);
    out.push({ tag: key, name, conf: pred.conf });
  }
  return out;
}

/**
 * 搜索侧双向别名展开：
 * 给定用户查询词（如 "芙芙"、"木偶"、"furina"），返回对应的规范中文名与其它别名。
 * 纯同步内存查表（零 IO），词典未加载完时返回 []。
 */
export function expandQueryAliases(word: string): string[] {
  const key = normSearchTerm(word);
  if (key.length < 2) return [];
  const set = reverseIndex.get(key);
  if (!set || set.size === 0) return [];
  return [...set].slice(0, 12);
}

/** 返回当前基础词典 + 自定义词典的统计条目数 */
export function getAliasDictStats(): { baseCount: number; customCount: number } {
  return {
    baseCount: Object.keys(baseDict).length,
    customCount: customAliases.length,
  };
}
