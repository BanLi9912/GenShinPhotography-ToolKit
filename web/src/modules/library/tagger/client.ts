/**
 * M3 本地 ONNX 推理客户端（浏览器预处理 + HTTP 通信 + 隔离双写工具）。
 *
 * - 图像缩放与 Letterbox 居中填充全部在浏览器 Canvas 完成，输出紧凑原始 RGB Uint8Array；
 * - 写入索引严守双写隔离铁律：小模型写回只更新 fields.characters / fields.copyrights /
 *   taggerAt / taggerVersion 与 source="tagger" 标签，绝对不动 VLM description、
 *   VLM 其他 fields、source="auto" 与 source="manual" 标签。
 */
import type { LibraryIndexItem, LibraryTag } from "../index/indexFile";
import {
  ensureAliasDictLoaded,
  resolveCharacterPrediction,
  resolveCopyrightPrediction,
  resolveGeneralPredictions,
} from "./aliasDict";
import {
  TAGGER_VERSION,
  type CharacterTagEntry,
  type CopyrightTagEntry,
  type LocalModelStatus,
  type ResolvedTaggerOutput,
  type TaggerGlobalSettings,
  type TaggerInferResponse,
  type VisualEmbedResponse,
} from "./types";

const STATUS_TIMEOUT_MS = 3000;
const INFER_TIMEOUT_MS = 30_000;

/** 查询本地 ONNX 模型状态（中间件不可达时返回 null，绝不抛错） */
export async function fetchLocalModelStatus(
  signal?: AbortSignal,
): Promise<LocalModelStatus | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), STATUS_TIMEOUT_MS);
  try {
    const merged = signal ? AbortSignal.any([ctrl.signal, signal]) : ctrl.signal;
    const res = await fetch("/api/local-models/status", { signal: merged });
    const ct = res.headers.get("content-type") ?? "";
    if (!res.ok || !ct.includes("application/json")) return null;
    const data = (await res.json()) as { ok?: boolean } & LocalModelStatus;
    return data.ok ? data : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 主动卸载本地 ONNX 模型以释放显存/内存 */
export async function unloadLocalModels(
  target?: "animeTagger" | "visualEncoder",
): Promise<void> {
  try {
    await fetch("/api/local-models/unload", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(target ? { target } : {}),
    });
  } catch {
    /* 静默忽略 */
  }
}

/**
 * 浏览器侧图像等比缩放 + Letterbox 居中填充 → 原始 RGB Uint8Array。
 * 使用中性灰 (128,128,128) 填充留边（对 ImageNet 与 SigLIP 均值均温和无偏）。
 */
export async function blobToLetterboxRgb(
  blob: Blob,
  size: number,
  padColor = "#808080",
): Promise<{ rgb: Uint8Array; width: number; height: number }> {
  const bitmap = await createImageBitmap(blob);
  try {
    const srcW = bitmap.width;
    const srcH = bitmap.height;
    const scale = Math.min(size / srcW, size / srcH);
    const drawW = Math.max(1, Math.round(srcW * scale));
    const drawH = Math.max(1, Math.round(srcH * scale));
    const dx = Math.floor((size - drawW) / 2);
    const dy = Math.floor((size - drawH) / 2);

    const canvas =
      typeof OffscreenCanvas !== "undefined"
        ? new OffscreenCanvas(size, size)
        : document.createElement("canvas");
    if (!(canvas instanceof OffscreenCanvas)) {
      canvas.width = size;
      canvas.height = size;
    }
    const ctx = canvas.getContext("2d", { willReadFrequently: true }) as
      | CanvasRenderingContext2D
      | OffscreenCanvasRenderingContext2D
      | null;
    if (!ctx) throw new Error("Canvas 2D 上下文不可用");

    ctx.fillStyle = padColor;
    ctx.fillRect(0, 0, size, size);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bitmap, dx, dy, drawW, drawH);

    const rgba = ctx.getImageData(0, 0, size, size).data;
    const pixels = size * size;
    const rgb = new Uint8Array(pixels * 3);
    for (let i = 0; i < pixels; i += 1) {
      const s = i * 4;
      const d = i * 3;
      rgb[d] = rgba[s];
      rgb[d + 1] = rgba[s + 1];
      rgb[d + 2] = rgba[s + 2];
    }
    return { rgb, width: size, height: size };
  } finally {
    bitmap.close();
  }
}

/** 将服务端原始 Camie Tagger 预测解析为中文角色/作品/特征词 */
export async function resolveTaggerResponse(
  raw: TaggerInferResponse,
  settings: Pick<TaggerGlobalSettings, "includeGeneralTags" | "generalLimit">,
): Promise<ResolvedTaggerOutput> {
  await ensureAliasDictLoaded();
  const copyrights: CopyrightTagEntry[] = [];
  const seenCopy = new Set<string>();
  for (const c of raw.copyrights) {
    const resolved = resolveCopyrightPrediction(c);
    if (!seenCopy.has(resolved.name)) {
      seenCopy.add(resolved.name);
      copyrights.push(resolved);
    }
  }
  const topCopyright = copyrights.find((c) => c.name !== "原创")?.name;

  const characters: CharacterTagEntry[] = [];
  const seenChar = new Set<string>();
  for (const ch of raw.characters) {
    const resolved = resolveCharacterPrediction(ch, topCopyright);
    if (!seenChar.has(resolved.name)) {
      seenChar.add(resolved.name);
      characters.push(resolved);
    }
  }
  // 若角色推导出了作品名但 copyrights 漏掉，顺手补进 copyrights
  for (const ch of characters) {
    if (ch.copyright && !seenCopy.has(ch.copyright)) {
      seenCopy.add(ch.copyright);
      copyrights.push({
        tag: `inferred:${ch.copyright}`,
        name: ch.copyright,
        conf: Math.round(ch.conf * 0.9 * 1000) / 1000,
      });
    }
  }

  const generalTags = settings.includeGeneralTags
    ? resolveGeneralPredictions(raw.generals, settings.generalLimit)
    : [];

  return {
    characters,
    copyrights,
    generalTags,
    ep: raw.ep,
    durationMs: raw.durationMs,
  };
}

/** 调用本地 Camie Tagger v2 推理单张图片 */
export async function inferAnimeTagger(
  blob: Blob,
  settings: TaggerGlobalSettings,
  opts?: { inputSize?: number; timeoutMs?: number; signal?: AbortSignal },
): Promise<ResolvedTaggerOutput> {
  const inputSize = opts?.inputSize ?? 512;
  const { rgb, width, height } = await blobToLetterboxRgb(blob, inputSize);

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts?.timeoutMs ?? INFER_TIMEOUT_MS);
  try {
    const signal = opts?.signal
      ? AbortSignal.any([ctrl.signal, opts.signal])
      : ctrl.signal;
    const res = await fetch("/api/tagger/infer", {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "x-img-width": String(width),
        "x-img-height": String(height),
        "x-device": settings.device,
        "x-char-threshold": String(settings.charThreshold),
        "x-copy-threshold": String(settings.copyThreshold),
        "x-gen-threshold": String(settings.generalThreshold),
        "x-gen-limit": String(
          settings.includeGeneralTags ? Math.max(12, settings.generalLimit * 2) : 0,
        ),
      },
      body: rgb.buffer as ArrayBuffer,
      signal,
    });
    const data = (await res.json()) as TaggerInferResponse | { ok: false; error?: string };
    if (!res.ok || !data.ok) {
      throw new Error((data as { error?: string }).error ?? `HTTP ${res.status}`);
    }
    return await resolveTaggerResponse(data, settings);
  } finally {
    clearTimeout(timer);
  }
}

/** 调用本地 SigLIP 2 视觉模型提取 768 维归一化图像向量 */
export async function inferVisualVector(
  blob: Blob,
  opts?: {
    inputSize?: number;
    device?: "auto" | "cpu";
    timeoutMs?: number;
    signal?: AbortSignal;
  },
): Promise<{ vector: Float32Array; dims: number; modelId: string; ep: "dml" | "cpu" | null; durationMs: number }> {
  const inputSize = opts?.inputSize ?? 384;
  const { rgb, width, height } = await blobToLetterboxRgb(blob, inputSize);

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts?.timeoutMs ?? INFER_TIMEOUT_MS);
  try {
    const signal = opts?.signal
      ? AbortSignal.any([ctrl.signal, opts.signal])
      : ctrl.signal;
    const res = await fetch("/api/visual-embed/infer", {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "x-img-width": String(width),
        "x-img-height": String(height),
        "x-device": opts?.device ?? "auto",
      },
      body: rgb.buffer as ArrayBuffer,
      signal,
    });
    const data = (await res.json()) as VisualEmbedResponse | { ok: false; error?: string };
    if (!res.ok || !data.ok) {
      throw new Error((data as { error?: string }).error ?? `HTTP ${res.status}`);
    }
    return {
      vector: new Float32Array(data.vector),
      dims: data.dims,
      modelId: data.modelId,
      ep: data.ep,
      durationMs: data.durationMs,
    };
  } finally {
    clearTimeout(timer);
  }
}

/** 读取条目中结构化的角色列表（宽容解析，非法形状返回 []） */
export function readItemCharacters(item: LibraryIndexItem): CharacterTagEntry[] {
  const raw = item.fields?.characters;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (x): x is CharacterTagEntry =>
      !!x && typeof x === "object" && typeof (x as CharacterTagEntry).name === "string",
  );
}

/** 读取条目中结构化的作品列表（宽容解析） */
export function readItemCopyrights(item: LibraryIndexItem): CopyrightTagEntry[] {
  const raw = item.fields?.copyrights;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (x): x is CopyrightTagEntry =>
      !!x && typeof x === "object" && typeof (x as CopyrightTagEntry).name === "string",
  );
}

/**
 * 双写隔离合并（核心铁律）：
 * - 保留全部 source==="manual" 和 source==="auto"（VLM）标签；
 * - 仅替换旧 source==="tagger" 标签；
 * - fields.characters 保留用户手动兜底的 source==="manual" 角色；
 * - 绝不触碰 item.description、VLM 其他 fields。
 */
export function buildTaggerItemPatch(
  item: LibraryIndexItem,
  output: ResolvedTaggerOutput,
): Partial<LibraryIndexItem> {
  const existingChars = readItemCharacters(item);
  const manualChars = existingChars.filter((c) => c.source === "manual");
  const manualCharNames = new Set(manualChars.map((c) => c.name));
  const mergedChars: CharacterTagEntry[] = [
    ...manualChars,
    ...output.characters.filter((c) => !manualCharNames.has(c.name)),
  ];

  const preservedTags: LibraryTag[] = item.tags.filter((t) => t.source !== "tagger");
  const existingTexts = new Set(preservedTags.map((t) => t.text));

  const newTaggerTags: LibraryTag[] = [];
  const pushTaggerTag = (text: string, conf?: number) => {
    const clean = text.trim();
    if (!clean || clean.length > 30 || existingTexts.has(clean)) return;
    existingTexts.add(clean);
    newTaggerTags.push({ text: clean, source: "tagger", confidence: conf });
  };

  for (const ch of output.characters) {
    pushTaggerTag(ch.name, ch.conf);
  }
  for (const cp of output.copyrights) {
    if (cp.name === "原创") continue;
    pushTaggerTag(cp.name, cp.conf);
  }
  for (const g of output.generalTags) {
    pushTaggerTag(g.name, g.conf);
  }

  return {
    fields: {
      ...item.fields,
      characters: mergedChars,
      copyrights: output.copyrights,
    },
    tags: [...preservedTags, ...newTaggerTags],
    taggerAt: Date.now(),
    taggerVersion: TAGGER_VERSION,
  };
}

/**
 * 兜底批量贴标（用于「标 1~2 张 → 一键捞同角色 → 批量打标」）：
 * 同时写入 fields.characters（source="manual", conf=1）和 source="manual" tag（去重），
 * 可选同步写入作品名，绝不破坏已有 VLM 描述和标签。
 */
export function buildManualCharacterPatch(
  item: LibraryIndexItem,
  characterName: string,
  copyrightName?: string,
): Partial<LibraryIndexItem> {
  const name = characterName.trim();
  const cp = copyrightName?.trim() || undefined;
  const existingChars = readItemCharacters(item);
  const hasChar = existingChars.some((c) => c.name === name);
  const nextChars: CharacterTagEntry[] = hasChar
    ? existingChars.map((c) =>
        c.name === name
          ? { ...c, copyright: cp ?? c.copyright, conf: 1, source: "manual" }
          : c,
      )
    : [
        {
          tag: `manual:${name}`,
          name,
          copyright: cp,
          conf: 1,
          source: "manual",
        },
        ...existingChars,
      ];

  const existingCopies = readItemCopyrights(item);
  const nextCopies: CopyrightTagEntry[] =
    cp && !existingCopies.some((c) => c.name === cp)
      ? [{ tag: `manual:${cp}`, name: cp, conf: 1 }, ...existingCopies]
      : existingCopies;

  const existingTexts = new Set(item.tags.map((t) => t.text));
  const nextTags: LibraryTag[] = [...item.tags];
  if (name && !existingTexts.has(name)) {
    nextTags.unshift({ text: name, source: "manual" });
    existingTexts.add(name);
  }
  if (cp && !existingTexts.has(cp)) {
    nextTags.push({ text: cp, source: "manual" });
  }

  return {
    fields: {
      ...item.fields,
      characters: nextChars,
      ...(nextCopies.length > 0 ? { copyrights: nextCopies } : {}),
    },
    tags: nextTags,
  };
}

/**
 * 构造注入云端 VLM 提示词的先验上下文段（无高置信度角色/作品时返回 undefined）。
 */
export function buildVlmPriorContext(
  output: ResolvedTaggerOutput,
): string | undefined {
  const chars = output.characters.slice(0, 4);
  const copies = output.copyrights.filter((c) => c.name !== "原创").slice(0, 3);
  if (chars.length === 0 && copies.length === 0) return undefined;

  const lines: string[] = [
    "参考先验（本地角色识别模型高置信度候选，仅供参考，请严格以画面实际为准）：",
  ];
  if (chars.length > 0) {
    const desc = chars
      .map((c) => {
        const parts: string[] = [];
        if (c.copyright) parts.push(c.copyright);
        if (c.aliases && c.aliases.length > 0) parts.push(`别名：${c.aliases.slice(0, 2).join("/")}`);
        parts.push(`置信度 ${c.conf.toFixed(2)}`);
        return `${c.name}（${parts.join("，")}）`;
      })
      .join("；");
    lines.push(`- 候选角色：${desc}`);
  }
  if (copies.length > 0) {
    lines.push(
      `- 候选作品：${copies.map((c) => `${c.name}（${c.conf.toFixed(2)}）`).join("；")}`,
    );
  }
  lines.push(
    "使用规则：若候选与画面人物明显吻合，请在 description、subject 与 tags 中直接使用上述规范中文角色名/作品名；若画面明显不符、为原创角色或非二次元人物，请完全忽略以上参考，禁止强行套用。",
  );
  return lines.join("\n");
}
