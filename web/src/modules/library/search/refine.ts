/**
 * 多轮视觉逼近评分引擎（Rocchio 向量漂移 + 无向量多信号兜底）与
 * 搜索链差异化关键词联想算法（纯函数、零 React 依赖）。
 *
 * 设计要点：
 * 1. 视觉逼近（runVisualRefine）：
 *    - 路径 1（中心化向量 Rocchio）：在全中心化文档向量空间（α=1.0）合成
 *      v_target = norm(0.35·v_q_proj + 1.0·v_P - 0.55·v_N)，并按 0.20 权重混入
 *      色彩/影调/视角/构图/景别轻量视觉辅分；温度档映射 Z-score 门槛。
 *    - 路径 2（无向量兜底）：词典模式/Ollama 离线/未嵌入图库时无缝回落
 *      similar.ts 导出的 10 路多信号加权相似度（posSim - 0.6·negSim）。
 *    - 预留 VisualVectorSource 槽位：下一轮接入 SigLIP 2 / CLIP 图像向量后直接融合。
 * 2. 搜索链差异化联想（suggestRefineKeywords）：
 *    - 5 维度（tag / scene / lighting / mood / camera）提取，WeakMap 缓存全库 DF；
 *    - DF 反模板过滤（df >= 2 且 df/N <= 0.30，自动屏蔽“二次元/少女/厚涂/平视/居中”等泛词）；
 *    - 正样本/当前邻域/负样本对比度打分，每维至多 4 词、总计至多 12 词。
 */
import type { LibraryIndexItem } from "../index/indexFile";
import { highConfTermsOf, type SearchHit, type SearchResult } from "./rank";
import {
  pairSimilarityParsed,
  prepareSimilarTarget,
  visualAuxSimilarityParsed,
} from "./similar";
import type { VisualVectorSource } from "./vector/store";

/** 中心化向量 Rocchio 逼近的 Z-score 温度门槛（t0 最严 → t5 最松） */
export const REFINE_Z_THRESHOLDS = [2.0, 1.7, 1.4, 1.1, 0.8, 0.5];
/** 中心化向量逼近的最低绝对得分门槛 */
export const REFINE_VECTOR_FLOOR = 0.08;
/** 无向量兜底（10 路多信号）的温度门槛（t0 最严 → t5 最松） */
export const REFINE_FALLBACK_THRESHOLDS = [0.45, 0.4, 0.35, 0.3, 0.25, 0.2];
/** 逼近结果最大返回条数 */
const REFINE_MAX_RESULTS = 200;
/** 启用 Z-score 统计门槛的最少样本数 */
const REFINE_ADAPTIVE_MIN = 30;

export interface VisualRefineVectorContext {
  getCenteredVector(itemId: string): Float32Array | null;
  getMeanVector?(): Float32Array | null;
  getQueryVector?(query: string): Float32Array | null;
  /** 架构留槽：下一轮多模态图像向量源（SigLIP 2 / CLIP），当前可为 null */
  visualVectorSource?: VisualVectorSource | null;
}

export interface VisualRefineInput {
  /** 经 passesFilters 筛选后的候选条目 */
  candidates: LibraryIndexItem[];
  /** 已标记 👍 的正样本条目（保序） */
  positives: LibraryIndexItem[];
  /** 已标记 👎 的负样本条目 */
  negatives: LibraryIndexItem[];
  /** 可选文本查询 */
  query: string;
  /** 温度 0..5 */
  temperature: number;
  /** 可选：当前文本搜索结果（供仅有 👎 推离与保留命中标签用） */
  baseSearch?: SearchResult | null;
  /** 可选：向量读取上下文（词典模式或离线传 null 自动回退多信号） */
  vectors?: VisualRefineVectorContext | null;
}

/* ---- 向量数学 helper ---- */

function dotProduct(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < n; i += 1) sum += a[i] * b[i];
  return sum;
}

function normalizeVec(v: Float32Array): Float32Array | null {
  let normSq = 0;
  for (let i = 0; i < v.length; i += 1) normSq += v[i] * v[i];
  if (normSq < 1e-12) return null;
  const inv = 1 / Math.sqrt(normSq);
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i += 1) out[i] = v[i] * inv;
  return out;
}

function meanOfVecs(vecs: Float32Array[]): Float32Array | null {
  if (vecs.length === 0) return null;
  const d = vecs[0].length;
  if (d === 0) return null;
  const acc = new Float64Array(d);
  let count = 0;
  for (const v of vecs) {
    if (v.length !== d) continue;
    for (let i = 0; i < d; i += 1) acc[i] += v[i];
    count += 1;
  }
  if (count === 0) return null;
  const out = new Float32Array(d);
  const inv = 1 / count;
  for (let i = 0; i < d; i += 1) out[i] = acc[i] * inv;
  return out;
}

/** 合成 Rocchio 目标原型向量：norm(alpha * qProj + 1.0 * posMean - 0.55 * negMean) */
function buildRocchioTarget(
  posMean: Float32Array,
  negMean: Float32Array | null,
  qProj: Float32Array | null,
  queryAlpha: number,
): Float32Array | null {
  const d = posMean.length;
  const out = new Float32Array(d);
  for (let i = 0; i < d; i += 1) {
    let val = posMean[i];
    if (negMean && negMean.length === d) val -= 0.55 * negMean[i];
    if (qProj && qProj.length === d && queryAlpha > 0) val += queryAlpha * qProj[i];
    out[i] = val;
  }
  return normalizeVec(out);
}

/** 将短文本查询向量温和去偏投影到文档空间，避免全减均值破坏查询语义 */
function projectQueryVector(
  q: Float32Array,
  mu: Float32Array | null,
): Float32Array | null {
  if (!mu || mu.length !== q.length) return normalizeVec(q);
  const d = q.length;
  const out = new Float32Array(d);
  for (let i = 0; i < d; i += 1) out[i] = q[i] - 0.5 * mu[i];
  return normalizeVec(out) ?? normalizeVec(q);
}

/** 计算候选对正样本集的视觉辅分均值与最佳视觉匹配理由 */
function avgVisualAux(
  parsedPos: ReturnType<typeof prepareSimilarTarget>[],
  candidate: LibraryIndexItem,
): { score: number; topReason: string | null } {
  if (parsedPos.length === 0) return { score: 0, topReason: null };
  let sum = 0;
  const reasonCount = new Map<string, number>();
  for (const p of parsedPos) {
    const res = visualAuxSimilarityParsed(p, candidate);
    sum += res.score;
    if (res.topReason) {
      reasonCount.set(res.topReason, (reasonCount.get(res.topReason) ?? 0) + 1);
    }
  }
  let topReason: string | null = null;
  let topFreq = 0;
  for (const [label, freq] of reasonCount) {
    if (freq > topFreq) {
      topFreq = freq;
      topReason = label;
    }
  }
  return { score: sum / parsedPos.length, topReason };
}

/** 计算候选对样本集的多信号（10 路）平均相似度 */
function avgMultiSignal(
  parsed: ReturnType<typeof prepareSimilarTarget>[],
  candidate: LibraryIndexItem,
): { score: number; topReason: string | null } {
  if (parsed.length === 0) return { score: 0, topReason: null };
  let sum = 0;
  const reasonCount = new Map<string, number>();
  for (const p of parsed) {
    const res = pairSimilarityParsed(p, candidate);
    sum += res.score;
    if (res.topReason) {
      reasonCount.set(res.topReason, (reasonCount.get(res.topReason) ?? 0) + 1);
    }
  }
  let topReason: string | null = null;
  let topFreq = 0;
  for (const [label, freq] of reasonCount) {
    if (freq > topFreq) {
      topFreq = freq;
      topReason = label;
    }
  }
  return { score: sum / parsed.length, topReason };
}

/**
 * 执行多轮视觉逼近排序（纯函数）：
 * - 负样本条目强制移出结果；
 * - 仅有 👎 无 👍：在现有文本结果（或候选集）中把相似于负样本的条目扣分推远；
 * - 有 👍：优先走中心化向量 Rocchio + 轻量视觉辅分融合，无向量时无缝回退 10 路多信号；
 * - 幸存的已标 👍 条目置顶保留并标注「已选参考」。
 */
export function runVisualRefine(input: VisualRefineInput): SearchResult {
  const { candidates, positives, negatives, query, temperature, baseSearch, vectors } = input;
  const tempIndex = Math.min(5, Math.max(0, Math.round(temperature)));
  const negIdSet = new Set(negatives.map((i) => i.id));
  const posIdSet = new Set(positives.map((i) => i.id));
  const hits = new Map<string, SearchHit>();

  if (positives.length === 0 && negatives.length === 0) {
    return baseSearch ?? { items: candidates, hits };
  }

  // ---- 分支 A：仅有 👎 无 👍（推离不想要的风格） ----
  if (positives.length === 0) {
    const negVecs: Float32Array[] = [];
    if (vectors) {
      for (const n of negatives) {
        const v = vectors.getCenteredVector(n.id);
        if (v) negVecs.push(v);
      }
    }
    const negMeanRaw = meanOfVecs(negVecs);
    const negMean = negMeanRaw ? normalizeVec(negMeanRaw) : null;
    const parsedNeg = negatives.map(prepareSimilarTarget);

    const hasText = query.trim().length > 0 && baseSearch != null;
    if (hasText && baseSearch) {
      const scored: Array<{ item: LibraryIndexItem; score: number }> = [];
      for (const item of baseSearch.items) {
        if (negIdSet.has(item.id)) continue;
        const baseHit = baseSearch.hits.get(item.id);
        const baseScore = baseHit?.score ?? 1;
        let negSim = 0;
        if (negMean && vectors) {
          const vc = vectors.getCenteredVector(item.id);
          if (vc) negSim = Math.max(0, dotProduct(negMean, vc));
          else negSim = avgMultiSignal(parsedNeg, item).score;
        } else {
          negSim = avgMultiSignal(parsedNeg, item).score;
        }
        // 按任务卡口径：基于当前文本搜索分扣减 0.55 * max(0, sim(v_N, v_c)) 比例
        const adjusted =
          baseScore > 0 ? baseScore * Math.max(0.05, 1 - 0.55 * negSim) : baseScore - 0.55 * negSim;
        scored.push({ item, score: adjusted });
        hits.set(item.id, {
          score: adjusted,
          matchedTags: baseHit?.matchedTags ?? [],
          reasons: baseHit?.reasons ?? [],
        });
      }
      scored.sort((a, b) => b.score - a.score || b.item.mtime - a.item.mtime);
      return { items: scored.map((x) => x.item), hits };
    }

    // 无文本仅点 👎：剔除负样本，并将与负样本高度相似的同类后置
    const kept: Array<{ item: LibraryIndexItem; penalty: number; idx: number }> = [];
    for (let i = 0; i < candidates.length; i += 1) {
      const item = candidates[i];
      if (negIdSet.has(item.id)) continue;
      let negSim = 0;
      if (negMean && vectors) {
        const vc = vectors.getCenteredVector(item.id);
        if (vc) negSim = Math.max(0, dotProduct(negMean, vc));
      } else {
        negSim = avgMultiSignal(parsedNeg, item).score;
      }
      // 仅对明显相似于负样本的条目施压，其余保持原序不扰乱浏览
      const penalty = negMean ? (negSim >= 0.25 ? negSim : 0) : negSim >= 0.45 ? negSim : 0;
      kept.push({ item, penalty, idx: i });
    }
    kept.sort((a, b) => a.penalty - b.penalty || a.idx - b.idx);
    return { items: kept.map((x) => x.item), hits };
  }

  // ---- 分支 B：有正样本 👍 ----
  // 幸存集中的已选正样本（按用户点击正样本顺序置顶保留）
  const candidateById = new Map(candidates.map((c) => [c.id, c]));
  const pinnedPositives: LibraryIndexItem[] = [];
  for (const p of positives) {
    if (negIdSet.has(p.id)) continue;
    const survivor = candidateById.get(p.id);
    if (survivor) {
      pinnedPositives.push(survivor);
      const baseHit = baseSearch?.hits.get(survivor.id);
      hits.set(survivor.id, {
        score: 100,
        matchedTags: baseHit?.matchedTags ?? [],
        reasons: ["已选参考"],
      });
    }
  }

  const parsedPos = positives.map(prepareSimilarTarget);
  const parsedNeg = negatives.map(prepareSimilarTarget);

  // 收集正/负中心化文本向量
  const posVecs: Float32Array[] = [];
  const negVecs: Float32Array[] = [];
  if (vectors) {
    for (const p of positives) {
      const v = vectors.getCenteredVector(p.id);
      if (v) posVecs.push(v);
    }
    for (const n of negatives) {
      const v = vectors.getCenteredVector(n.id);
      if (v) negVecs.push(v);
    }
  }

  // 预留视觉图像向量源融合（当前默认 null，未来接入 SigLIP 2 / CLIP 零重构启用）
  const visSource = vectors?.visualVectorSource ?? null;
  let visTarget: Float32Array | null = null;
  if (visSource) {
    const posImgVecs: Float32Array[] = [];
    const negImgVecs: Float32Array[] = [];
    for (const p of positives) {
      const v = visSource.getVisualVector(p.id);
      if (v) posImgVecs.push(v);
    }
    for (const n of negatives) {
      const v = visSource.getVisualVector(n.id);
      if (v) negImgVecs.push(v);
    }
    const posImgMean = meanOfVecs(posImgVecs);
    const negImgMean = meanOfVecs(negImgVecs);
    const qImg = query.trim() ? (visSource.getQueryVisualVector?.(query) ?? null) : null;
    if (posImgMean) {
      visTarget = buildRocchioTarget(posImgMean, negImgMean, qImg, qImg ? 0.35 : 0);
    }
  }

  const posMean = meanOfVecs(posVecs);
  const negMean = meanOfVecs(negVecs);
  const trimmedQuery = query.trim();
  const rawQueryVec =
    trimmedQuery && vectors?.getQueryVector ? vectors.getQueryVector(trimmedQuery) : null;
  const qProj = rawQueryVec
    ? projectQueryVector(rawQueryVec, vectors?.getMeanVector?.() ?? null)
    : null;
  const targetVec = posMean
    ? buildRocchioTarget(posMean, negMean, qProj, qProj ? 0.35 : 0)
    : null;

  const maxOthers = Math.max(0, REFINE_MAX_RESULTS - pinnedPositives.length);
  const fallbackFloor = REFINE_FALLBACK_THRESHOLDS[tempIndex];

  // ---- 路径 1：中心化向量 Rocchio 漂移（支持文本向量 / 视觉向量双轨融合或纯视觉向量） ----
  if ((targetVec || visTarget) && vectors) {
    const vecScored: Array<{
      item: LibraryIndexItem;
      score: number;
      topReason: string | null;
    }> = [];
    const fallbackScored: Array<{
      item: LibraryIndexItem;
      score: number;
      topReason: string | null;
    }> = [];

    for (const c of candidates) {
      if (negIdSet.has(c.id) || posIdSet.has(c.id)) continue;
      const vc = targetVec ? vectors.getCenteredVector(c.id) : null;
      const vImg = visTarget && visSource ? visSource.getVisualVector(c.id) : null;
      if (vc || vImg) {
        let sVec: number;
        if (vc && targetVec && vImg && visTarget) {
          sVec = 0.5 * dotProduct(targetVec, vc) + 0.5 * dotProduct(visTarget, vImg);
        } else if (vc && targetVec) {
          sVec = dotProduct(targetVec, vc);
        } else {
          sVec = dotProduct(visTarget!, vImg!);
        }
        const visAux = avgVisualAux(parsedPos, c);
        const sFinal = 0.8 * sVec + 0.2 * visAux.score;
        vecScored.push({ item: c, score: sFinal, topReason: visAux.topReason });
      } else {
        // 个别尚未嵌入的候选无缝走多信号兜底
        const posRes = avgMultiSignal(parsedPos, c);
        const negRes = parsedNeg.length > 0 ? avgMultiSignal(parsedNeg, c).score : 0;
        const score = posRes.score - 0.6 * negRes;
        const netFloor = parsedNeg.length > 0 ? fallbackFloor * 0.45 : fallbackFloor;
        if (posRes.score >= fallbackFloor * 0.85 && score >= netFloor) {
          fallbackScored.push({ item: c, score, topReason: posRes.topReason });
        }
      }
    }

    // 阈值收紧：样本 ≥30 用 Z-score + 绝对底分；小样本仅按绝对底分
    let acceptedVec = vecScored;
    if (vecScored.length >= REFINE_ADAPTIVE_MIN) {
      let sum = 0;
      for (const x of vecScored) sum += x.score;
      const mean = sum / vecScored.length;
      let varSum = 0;
      for (const x of vecScored) {
        const diff = x.score - mean;
        varSum += diff * diff;
      }
      const std = Math.max(Math.sqrt(varSum / vecScored.length), 0.02);
      const zThresh = REFINE_Z_THRESHOLDS[tempIndex];
      acceptedVec = vecScored.filter(
        (x) => (x.score - mean) / std >= zThresh && x.score >= REFINE_VECTOR_FLOOR,
      );
    } else {
      acceptedVec = vecScored.filter((x) => x.score >= REFINE_VECTOR_FLOOR);
    }

    const merged: Array<{
      item: LibraryIndexItem;
      score: number;
      pct: number;
      topReason: string | null;
    }> = [];

    for (const x of acceptedVec) {
      const pct = Math.min(99, Math.max(50, Math.round(50 + x.score * 75)));
      merged.push({ item: x.item, score: x.score, pct, topReason: x.topReason });
    }
    for (const x of fallbackScored) {
      const pct = Math.min(99, Math.max(1, Math.round(x.score * 100)));
      merged.push({ item: x.item, score: x.score, pct, topReason: x.topReason });
    }

    merged.sort((a, b) => b.score - a.score || b.item.mtime - a.item.mtime);
    const finalOthers = merged.slice(0, maxOthers);
    for (const x of finalOthers) {
      const baseHit = baseSearch?.hits.get(x.item.id);
      const reasons = [`逼近·${x.pct}%`];
      if (x.topReason) reasons.push(x.topReason);
      hits.set(x.item.id, {
        score: x.score,
        matchedTags: baseHit?.matchedTags ?? [],
        reasons,
      });
    }

    return {
      items: [...pinnedPositives, ...finalOthers.map((x) => x.item)],
      hits,
    };
  }

  // ---- 路径 2：无向量兜底（10 路多信号加权） ----
  const fallback: Array<{
    item: LibraryIndexItem;
    score: number;
    topReason: string | null;
  }> = [];
  const netFallbackFloor =
    parsedNeg.length > 0 ? fallbackFloor * 0.45 : fallbackFloor;
  for (const c of candidates) {
    if (negIdSet.has(c.id) || posIdSet.has(c.id)) continue;
    const posRes = avgMultiSignal(parsedPos, c);
    const negRes = parsedNeg.length > 0 ? avgMultiSignal(parsedNeg, c).score : 0;
    const score = posRes.score - 0.6 * negRes;
    if (posRes.score >= fallbackFloor * 0.85 && score >= netFallbackFloor) {
      fallback.push({ item: c, score, topReason: posRes.topReason });
    }
  }
  fallback.sort((a, b) => b.score - a.score || b.item.mtime - a.item.mtime);
  const finalOthers = fallback.slice(0, maxOthers);
  for (const x of finalOthers) {
    const baseHit = baseSearch?.hits.get(x.item.id);
    const pct = Math.min(99, Math.max(1, Math.round(x.score * 100)));
    const reasons = [`逼近·${pct}%`];
    if (x.topReason) reasons.push(x.topReason);
    hits.set(x.item.id, {
      score: x.score,
      matchedTags: baseHit?.matchedTags ?? [],
      reasons,
    });
  }

  return {
    items: [...pinnedPositives, ...finalOthers.map((x) => x.item)],
    hits,
  };
}

/* ============================================================
   模块 D：搜索链差异化关键词联想引擎（suggestRefineKeywords）
   ============================================================ */

export type RefineKeywordCategory =
  | "tag"
  | "scene"
  | "lighting"
  | "mood"
  | "camera";

export type CameraFieldKey = "shot" | "angle" | "composition";

export interface RefineSuggestion {
  text: string;
  category: RefineKeywordCategory;
  /** 仅 camera 维度携带，点击可直接挂到对应视觉筛选器 */
  fieldKey?: CameraFieldKey;
  /** 当前全库含该词项的条目数 */
  df: number;
  score: number;
}

export interface SuggestKeywordsInput {
  /** 全库条目（用于计算/读取缓存的全库 DF） */
  allItems: readonly LibraryIndexItem[];
  /** 当前展示/命中的排序结果 */
  resultItems: readonly LibraryIndexItem[];
  /** 正样本条目（逼近态非空） */
  positives: readonly LibraryIndexItem[];
  /** 负样本条目 */
  negatives: readonly LibraryIndexItem[];
  /** 用户当前已激活的检索与筛选（自动排除，不重复推荐） */
  searchQuery: string;
  activeTags: readonly string[];
  shotFilter: readonly string[];
  angleFilter: readonly string[];
  compositionFilter: readonly string[];
}

interface ExtractedTerm {
  text: string;
  category: RefineKeywordCategory;
  fieldKey?: CameraFieldKey;
}

/** 切分中文/标点短语（scene / lighting / color_mood / mood_style 通用） */
const PHRASE_SPLIT_RE = /[,，、;；+＋/／\s。！？·|｜()（）【】[\]「」]+/;
/** 过滤纯数字、单字符标点或纯符号噪声 */
const NOISE_TERM_RE = /^[\d\s._\-+%~@#^*=]+$/;

function splitPhrases(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const parts = trimmed.split(PHRASE_SPLIT_RE);
  const out: string[] = [];
  for (const part of parts) {
    const t = part.trim();
    if (t.length < 2 || t.length > 10) continue;
    if (NOISE_TERM_RE.test(t)) continue;
    out.push(t);
  }
  return out;
}

const CAMERA_KEYS: readonly CameraFieldKey[] = ["angle", "composition", "shot"];

/** 单条目提取 5 维度词项并按条目去重（优先保留可直挂结构化筛选的 camera 归类） */
function extractItemTerms(item: LibraryIndexItem): ExtractedTerm[] {
  const seen = new Map<string, ExtractedTerm>();
  const add = (
    text: string,
    category: RefineKeywordCategory,
    fieldKey?: CameraFieldKey,
  ) => {
    const key = text.toLowerCase();
    if (seen.has(key)) return;
    seen.set(key, { text, category, fieldKey });
  };

  // 1. camera（conf >= 0.5 枚举词优先，便于点选直挂视觉筛选器）
  for (const fk of CAMERA_KEYS) {
    for (const term of highConfTermsOf(item, fk, 0.5)) {
      add(term, "camera", fk);
    }
  }

  // 2. lighting（光线 + 色彩倾向）
  for (const phrase of splitPhrases(item.fields.lighting)) add(phrase, "lighting");
  for (const phrase of splitPhrases(item.fields.color_mood)) add(phrase, "lighting");

  // 3. mood（情绪与艺术风格）
  for (const phrase of splitPhrases(item.fields.mood_style)) add(phrase, "mood");

  // 4. scene（场景短语）
  for (const phrase of splitPhrases(item.fields.scene)) add(phrase, "scene");

  // 5. tag（主体/元素标签）
  for (const tag of item.tags) {
    const t = tag.text.trim();
    if (t.length < 2 || t.length > 14 || NOISE_TERM_RE.test(t)) continue;
    add(t, "tag");
  }

  return [...seen.values()];
}

/** 全库 DF 缓存：WeakMap 绑定 items 数组引用，增量查询零重复扫描 */
const dfCache = new WeakMap<readonly LibraryIndexItem[], Map<string, number>>();
let lastDfSig = "";
let lastDfMap: Map<string, number> | null = null;

function getLibraryDf(allItems: readonly LibraryIndexItem[]): Map<string, number> {
  const cached = dfCache.get(allItems);
  if (cached) return cached;
  const sig = `${allItems.length}|${allItems[0]?.id ?? ""}|${allItems[allItems.length - 1]?.id ?? ""}`;
  if (sig === lastDfSig && lastDfMap) {
    dfCache.set(allItems, lastDfMap);
    return lastDfMap;
  }

  const df = new Map<string, number>();
  for (const item of allItems) {
    const terms = extractItemTerms(item);
    for (const term of terms) {
      const k = term.text.toLowerCase();
      df.set(k, (df.get(k) ?? 0) + 1);
    }
  }
  dfCache.set(allItems, df);
  lastDfSig = sig;
  lastDfMap = df;
  return df;
}

const MAX_PER_CATEGORY = 4;
const MAX_TOTAL_SUGGESTIONS = 12;

/**
 * 基于全库 DF 反模板过滤 + 正负样本对比度打分，
 * 产出最多 12 个跨维度的高区分度联想锚定词。
 */
export function suggestRefineKeywords(
  input: SuggestKeywordsInput,
): RefineSuggestion[] {
  const {
    allItems,
    resultItems,
    positives,
    negatives,
    searchQuery,
    activeTags,
    shotFilter,
    angleFilter,
    compositionFilter,
  } = input;

  const totalN = allItems.length;
  if (totalN === 0) return [];

  const isRefineMode = positives.length > 0 || negatives.length > 0;
  // 纯搜索/筛选态命中不足 6 张时无需发散联想
  if (!isRefineMode && resultItems.length < 6) return [];

  const dfMap = getLibraryDf(allItems);
  const queryLower = searchQuery.trim().toLowerCase();
  const excluded = new Set<string>();
  for (const t of activeTags) excluded.add(t.toLowerCase());
  for (const t of shotFilter) excluded.add(t.toLowerCase());
  for (const t of angleFilter) excluded.add(t.toLowerCase());
  for (const t of compositionFilter) excluded.add(t.toLowerCase());

  const stats = new Map<
    string,
    {
      text: string;
      category: RefineKeywordCategory;
      fieldKey?: CameraFieldKey;
      weight: number;
    }
  >();

  const accumulate = (item: LibraryIndexItem, delta: number) => {
    for (const term of extractItemTerms(item)) {
      const key = term.text.toLowerCase();
      const cur = stats.get(key);
      if (cur) {
        cur.weight += delta;
        // camera 类别保留更强的交互语义
        if (term.category === "camera" && cur.category !== "camera") {
          cur.category = "camera";
          cur.fieldKey = term.fieldKey;
        }
      } else {
        stats.set(key, {
          text: term.text,
          category: term.category,
          fieldKey: term.fieldKey,
          weight: delta,
        });
      }
    }
  };

  if (isRefineMode) {
    const posSet = new Set(positives.map((i) => i.id));
    const negSet = new Set(negatives.map((i) => i.id));
    for (const p of positives) accumulate(p, 2.5);
    for (const n of negatives) accumulate(n, -2.0);
    let neighborCount = 0;
    for (const item of resultItems) {
      if (posSet.has(item.id) || negSet.has(item.id)) continue;
      accumulate(item, 0.35);
      neighborCount += 1;
      if (neighborCount >= 24) break;
    }
  } else {
    const limit = Math.min(30, resultItems.length);
    for (let i = 0; i < limit; i += 1) {
      accumulate(resultItems[i], i < 10 ? 1.0 : 0.4);
    }
  }

  const minDf = totalN >= 20 ? 2 : 1;
  const maxDfRatio = totalN >= 20 ? 0.3 : 0.6;

  const candidates: RefineSuggestion[] = [];
  for (const [key, entry] of stats) {
    if (entry.weight <= 0) continue;
    if (excluded.has(key)) continue;
    if (queryLower && queryLower.includes(key)) continue;
    const df = dfMap.get(key) ?? 0;
    if (df < minDf) continue;
    if (df / totalN > maxDfRatio) continue;
    const idf = Math.log((totalN + 1) / (df + 2));
    const score = entry.weight * idf;
    if (score <= 0) continue;
    candidates.push({
      text: entry.text,
      category: entry.category,
      fieldKey: entry.fieldKey,
      df,
      score,
    });
  }

  candidates.sort((a, b) => b.score - a.score || b.df - a.df);

  // 维度多样性控制：每类最多 4 个，总计最多 12 个，并跳过近似重复子串
  const picked: RefineSuggestion[] = [];
  const catCount = new Map<RefineKeywordCategory, number>();
  for (const cand of candidates) {
    if (picked.length >= MAX_TOTAL_SUGGESTIONS) break;
    const used = catCount.get(cand.category) ?? 0;
    if (used >= MAX_PER_CATEGORY) continue;
    if (cand.category !== "camera") {
      const lower = cand.text.toLowerCase();
      const dup = picked.some((p) => {
        if (p.category === "camera") return false;
        const pl = p.text.toLowerCase();
        return (
          Math.abs(pl.length - lower.length) <= 2 &&
          (pl.includes(lower) || lower.includes(pl))
        );
      });
      if (dup) continue;
    }
    picked.push(cand);
    catCount.set(cand.category, used + 1);
  }

  return picked;
}

/* ============================================================================
 * 同角色兜底捞图引擎（「标 1~2 张 → 一键捞出同角色候选图 → 勾选批量打标」）
 * 优先走 SigLIP 2 视觉图像向量（权重 0.80），无视觉向量时平滑降级到文本向量/多信号。
 * ========================================================================== */

export interface CharacterRescueInput {
  items: LibraryIndexItem[];
  seeds: LibraryIndexItem[];
  excludes?: LibraryIndexItem[];
  limit?: number;
  visualVectorSource?: VisualVectorSource | null;
  getTextVector?: (itemId: string) => Float32Array | null;
}

export interface CharacterRescueCandidate {
  item: LibraryIndexItem;
  score: number;
  /** 直观匹配度百分比 [1, 99] */
  pct: number;
  /** 是否处于推荐自动勾选的高置信度区 */
  highConfidence: boolean;
}

export interface CharacterRescueResult {
  usedVisualVectors: boolean;
  candidates: CharacterRescueCandidate[];
}

export function rankCharacterCandidates(
  input: CharacterRescueInput,
): CharacterRescueResult {
  const { items, seeds, excludes = [], limit = 60, visualVectorSource, getTextVector } = input;
  if (seeds.length === 0) {
    return { usedVisualVectors: false, candidates: [] };
  }

  const seedSet = new Set(seeds.map((s) => s.id));
  const exclSet = new Set(excludes.map((e) => e.id));

  // 1. 构造视觉原型（SigLIP 2 中心化向量）
  let visTarget: Float32Array | null = null;
  if (visualVectorSource) {
    const posVis: Float32Array[] = [];
    const negVis: Float32Array[] = [];
    for (const s of seeds) {
      const v = visualVectorSource.getVisualVector(s.id);
      if (v) posVis.push(v);
    }
    for (const e of excludes) {
      const v = visualVectorSource.getVisualVector(e.id);
      if (v) negVis.push(v);
    }
    const posMean = meanOfVecs(posVis);
    const negMean = meanOfVecs(negVis);
    if (posMean) {
      visTarget = buildRocchioTarget(posMean, negMean, null, 0);
    }
  }

  // 2. 构造文本原型（bge-m3 中心化向量，作辅分或降级）
  let txtTarget: Float32Array | null = null;
  if (getTextVector) {
    const posTxt: Float32Array[] = [];
    const negTxt: Float32Array[] = [];
    for (const s of seeds) {
      const v = getTextVector(s.id);
      if (v) posTxt.push(v);
    }
    for (const e of excludes) {
      const v = getTextVector(e.id);
      if (v) negTxt.push(v);
    }
    const posMean = meanOfVecs(posTxt);
    const negMean = meanOfVecs(negTxt);
    if (posMean) {
      txtTarget = buildRocchioTarget(posMean, negMean, null, 0);
    }
  }

  const parsedSeeds = seeds.map(prepareSimilarTarget);
  const parsedExcl = excludes.map(prepareSimilarTarget);

  const scored: Array<{ item: LibraryIndexItem; score: number; usedVis: boolean }> = [];
  let visualHitCount = 0;

  for (const item of items) {
    if (seedSet.has(item.id) || exclSet.has(item.id)) continue;
    const vImg = visTarget && visualVectorSource ? visualVectorSource.getVisualVector(item.id) : null;
    const vTxt = txtTarget && getTextVector ? getTextVector(item.id) : null;

    if (vImg && visTarget) {
      visualHitCount += 1;
      const visSim = dotProduct(visTarget, vImg);
      const aux =
        vTxt && txtTarget
          ? dotProduct(txtTarget, vTxt)
          : avgMultiSignal(parsedSeeds, item).score;
      const score = 0.8 * visSim + 0.2 * aux;
      scored.push({ item, score, usedVis: true });
    } else if (vTxt && txtTarget) {
      const txtSim = dotProduct(txtTarget, vTxt);
      const aux = avgMultiSignal(parsedSeeds, item).score;
      scored.push({ item, score: 0.7 * txtSim + 0.3 * aux, usedVis: false });
    } else {
      const pos = avgMultiSignal(parsedSeeds, item).score;
      const neg = parsedExcl.length > 0 ? avgMultiSignal(parsedExcl, item).score : 0;
      scored.push({ item, score: pos - 0.55 * neg, usedVis: false });
    }
  }

  scored.sort((a, b) => b.score - a.score || b.item.mtime - a.item.mtime);
  const top = scored.slice(0, Math.max(1, limit));
  const usedVisualVectors = visTarget !== null && visualHitCount > 0;

  // 高置信度阈值：视觉向量中心化余弦通常 >= 0.35 为极强同角色聚集；多信号 >= 0.50
  const hiThresh = usedVisualVectors ? 0.35 : txtTarget ? 0.38 : 0.5;
  const candidates: CharacterRescueCandidate[] = top.map((x) => {
    const pct = x.usedVis
      ? Math.min(99, Math.max(10, Math.round(50 + x.score * 75)))
      : Math.min(99, Math.max(1, Math.round(x.score * 100)));
    return {
      item: x.item,
      score: x.score,
      pct,
      highConfidence: x.score >= hiThresh,
    };
  });

  return { usedVisualVectors, candidates };
}
