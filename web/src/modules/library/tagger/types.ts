/**
 * M3 二次元角色小模型（Camie Tagger v2）与视觉向量共享类型定义。
 */

export type TaggerDeviceMode = "auto" | "cpu";

/** 写入 item.fields.characters 的单条角色记录 */
export interface CharacterTagEntry {
  /** Danbooru 原始 tag（如 "furina_(genshin_impact)"）；手动兜底可为 "manual:<name>" */
  tag: string;
  /** 规范中文角色名（如 "芙宁娜"） */
  name: string;
  /** 常见别名/昵称（如 ["芙芙", "水神"]） */
  aliases?: string[];
  /** 所属作品规范中文名（如 "原神"） */
  copyright?: string;
  /** 置信度 [0, 1]；手动兜底为 1 */
  conf: number;
  /** 来源：小模型识别或手动兜底 */
  source?: "tagger" | "manual";
}

/** 写入 item.fields.copyrights 的单条作品记录 */
export interface CopyrightTagEntry {
  tag: string;
  name: string;
  conf: number;
}

/** 中英别名词典单条记录 */
export interface AliasDictEntry {
  /** 规范中文名 */
  zh: string;
  /** 常见昵称/别名 */
  aliases?: string[];
  /** 角色所属作品中文名 */
  copyright?: string;
  /** 分类 */
  cat: "character" | "copyright" | "general";
}

/** 用户自定义别名覆盖项（IndexedDB 持久化） */
export interface CustomAliasEntry {
  /** Danbooru 原 tag 或规范键（小写下划线或中文名） */
  tag: string;
  /** 规范中文名 */
  zh: string;
  /** 别名列表 */
  aliases: string[];
  /** 所属作品（可选） */
  copyright?: string;
  cat: "character" | "copyright" | "general";
}

/** 本地角色识别全局配置（嵌入 VisionGlobalSettings.tagger） */
export interface TaggerGlobalSettings {
  /** 本地角色识别总开关 */
  enabled: boolean;
  /** 新图走云端 VLM 识图前，先跑本地小模型并注入角色先验 */
  injectVlmPrior: boolean;
  /** 推理设备：auto = DirectML GPU 优先 / cpu = 仅 CPU */
  device: TaggerDeviceMode;
  /** 角色置信度门槛 [0.1, 0.95] */
  charThreshold: number;
  /** 作品置信度门槛 [0.1, 0.95] */
  copyThreshold: number;
  /** 可选：是否同时写入二次元细粒度通用特征词（默认关） */
  includeGeneralTags: boolean;
  /** 细粒度通用特征词置信度门槛 */
  generalThreshold: number;
  /** 每张图最多写入的细粒度特征词数 */
  generalLimit: number;
  /** 批量补标角色时，若视觉模型已安装则顺手提取 SigLIP 2 视觉向量 */
  syncVisualOnTag: boolean;
}

export interface RawTagPrediction {
  tag: string;
  conf: number;
}

export interface TaggerInferResponse {
  ok: true;
  ep: "dml" | "cpu" | null;
  durationMs: number;
  inputSize: number;
  characters: RawTagPrediction[];
  copyrights: RawTagPrediction[];
  generals: RawTagPrediction[];
  rating: RawTagPrediction | null;
}

export interface VisualEmbedResponse {
  ok: true;
  ep: "dml" | "cpu" | null;
  durationMs: number;
  inputSize: number;
  dims: number;
  modelId: string;
  vector: number[];
}

export interface LocalModelStatus {
  ortAvailable: boolean;
  ortError?: string;
  modelsDir: string;
  animeTagger: {
    installed: boolean;
    loaded: boolean;
    activeEp: "dml" | "cpu" | null;
    inputSize: number;
    tagCount: number;
    missing: string[];
    modelBytes: number;
  };
  visualEncoder: {
    installed: boolean;
    loaded: boolean;
    activeEp: "dml" | "cpu" | null;
    inputSize: number;
    dims: number;
    modelFile: string | null;
    missing: string[];
    modelBytes: number;
  };
}

export interface ResolvedTaggerOutput {
  characters: CharacterTagEntry[];
  copyrights: CopyrightTagEntry[];
  /** 已映射为中文且去泛词的细粒度通用特征词 */
  generalTags: Array<{ tag: string; name: string; conf: number }>;
  ep: "dml" | "cpu" | null;
  durationMs: number;
}

export const TAGGER_VERSION = 1;

export function defaultTaggerSettings(): TaggerGlobalSettings {
  return {
    enabled: true,
    injectVlmPrior: true,
    device: "auto",
    charThreshold: 0.55,
    copyThreshold: 0.55,
    includeGeneralTags: false,
    generalThreshold: 0.65,
    generalLimit: 6,
    syncVisualOnTag: true,
  };
}
