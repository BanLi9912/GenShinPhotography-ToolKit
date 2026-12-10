/**
 * 本地 ONNX 推理管理器（onnxruntime-node · DirectML GPU 优先 / CPU 自动回退）
 * 与可选模型流式下载器（Camie Tagger v2 角色识别 + SigLIP 2 视觉图像向量）。
 *
 * 架构口径：
 * - 模型权重落 web/local-models/（已进 .gitignore，绝不入库）；
 * - 图像解码与等比 Letterbox 缩放由浏览器 Canvas 完成，通过 application/octet-stream
 *   发送原始 RGB Uint8Array（~440–768 KB），Node 侧直接做 Float32 归一化喂入 ONNX，
 *   彻底零 Python、零 sharp 原生依赖；
 * - Session 懒加载 + 5 分钟空闲自动释放，支持显式 /api/local-models/unload。
 */
import { createWriteStream, existsSync, statSync } from "node:fs";
import { mkdir, readFile, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type * as OrtNode from "onnxruntime-node";

export type LocalModelTarget = "animeTagger" | "visualEncoder";
export type InferenceDevice = "auto" | "cpu";
export type ActiveExecutionProvider = "dml" | "cpu" | null;

export interface ModelInstallProgress {
  running: boolean;
  file: string;
  fileIndex: number;
  fileCount: number;
  receivedBytes: number;
  totalBytes: number;
  percent: number;
  stage: string;
  error: string | null;
  updatedAt: number;
}

export interface LocalModelStatusReport {
  ortAvailable: boolean;
  ortError?: string;
  modelsDir: string;
  animeTagger: {
    installed: boolean;
    loaded: boolean;
    activeEp: ActiveExecutionProvider;
    inputSize: number;
    tagCount: number;
    missing: string[];
    modelBytes: number;
  };
  visualEncoder: {
    installed: boolean;
    loaded: boolean;
    activeEp: ActiveExecutionProvider;
    inputSize: number;
    dims: number;
    modelFile: string | null;
    missing: string[];
    modelBytes: number;
  };
  install: Record<LocalModelTarget, ModelInstallProgress>;
}

export interface RawTagPrediction {
  tag: string;
  conf: number;
}

export interface TaggerInferResult {
  ok: true;
  ep: ActiveExecutionProvider;
  durationMs: number;
  inputSize: number;
  characters: RawTagPrediction[];
  copyrights: RawTagPrediction[];
  generals: RawTagPrediction[];
  rating: RawTagPrediction | null;
}

export interface VisualEmbedResult {
  ok: true;
  ep: ActiveExecutionProvider;
  durationMs: number;
  inputSize: number;
  dims: number;
  modelId: string;
  vector: number[];
}

interface ParsedTagMeta {
  tagCount: number;
  idxToTag: string[];
  idxToCategory: Array<"character" | "copyright" | "general" | "rating" | "artist" | "meta" | "year" | "other">;
}

interface LoadedSession {
  session: OrtNode.InferenceSession;
  ep: "dml" | "cpu";
  deviceMode: InferenceDevice;
  inputName: string;
  inputSize: number;
  isNhwc: boolean;
  inputType: "float32" | "float16";
  outputNames: readonly string[];
  lastUsedAt: number;
}

const HF_MIRROR = "https://hf-mirror.com";
const HF_OFFICIAL = "https://huggingface.co";
const IDLE_UNLOAD_MS = 5 * 60 * 1000;
const DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000; // 大模型流式下载宽裕超时

const CAMIE_MODEL_FILE = "camie-tagger-v2.onnx";
const CAMIE_META_FILE = "camie-tagger-v2-metadata.json";
const CAMIE_MODEL_MIN_BYTES = 200_000_000;
const CAMIE_META_MIN_BYTES = 50_000;

const SIGLIP_FP16_FILE = "vision_model_fp16.onnx";
const SIGLIP_FP32_FILE = "vision_model.onnx";
const SIGLIP_FP16_MIN_BYTES = 100_000_000;
const SIGLIP_FP32_MIN_BYTES = 200_000_000;

const IMAGENET_MEAN = [0.485, 0.456, 0.406] as const;
const IMAGENET_STD = [0.229, 0.224, 0.225] as const;

function emptyInstallProgress(): ModelInstallProgress {
  return {
    running: false,
    file: "",
    fileIndex: 0,
    fileCount: 0,
    receivedBytes: 0,
    totalBytes: 0,
    percent: 0,
    stage: "",
    error: null,
    updatedAt: 0,
  };
}

function fileSizeOf(path: string): number {
  try {
    const st = statSync(path);
    return st.isFile() ? st.size : 0;
  } catch {
    return 0;
  }
}

function normalizeCategory(
  raw: unknown,
): ParsedTagMeta["idxToCategory"][number] {
  if (typeof raw === "number") {
    // Danbooru / WD14 数值分类兜底：0 general, 1 artist, 3 copyright, 4 character, 5 meta, 9 rating
    if (raw === 4) return "character";
    if (raw === 3) return "copyright";
    if (raw === 0) return "general";
    if (raw === 9) return "rating";
    if (raw === 1) return "artist";
    if (raw === 5) return "meta";
    return "other";
  }
  const s = String(raw ?? "").trim().toLowerCase();
  if (s === "character" || s === "characters") return "character";
  if (s === "copyright" || s === "copyrights" || s === "series") return "copyright";
  if (s === "general") return "general";
  if (s === "rating") return "rating";
  if (s === "artist" || s === "artists") return "artist";
  if (s === "meta") return "meta";
  if (s === "year") return "year";
  return "other";
}

/** 宽容解析 Camie Tagger v2 metadata.json（兼容 dataset_info.tag_mapping 与扁平字典格式） */
function parseCamieMetadata(raw: unknown): ParsedTagMeta {
  const root = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const datasetInfo = (
    root.dataset_info && typeof root.dataset_info === "object"
      ? root.dataset_info
      : {}
  ) as Record<string, unknown>;
  const mapping = (
    datasetInfo.tag_mapping && typeof datasetInfo.tag_mapping === "object"
      ? datasetInfo.tag_mapping
      : root.tag_mapping && typeof root.tag_mapping === "object"
        ? root.tag_mapping
        : root
  ) as Record<string, unknown>;

  const idxToTagRaw = mapping.idx_to_tag as Record<string, unknown> | string[] | undefined;
  const tagToCatRaw = (mapping.tag_to_category ?? root.tag_to_category ?? {}) as Record<
    string,
    unknown
  >;

  let maxIdx = -1;
  const entries: Array<[number, string]> = [];
  if (Array.isArray(idxToTagRaw)) {
    for (let i = 0; i < idxToTagRaw.length; i += 1) {
      if (typeof idxToTagRaw[i] === "string") {
        entries.push([i, idxToTagRaw[i]]);
        if (i > maxIdx) maxIdx = i;
      }
    }
  } else if (idxToTagRaw && typeof idxToTagRaw === "object") {
    for (const [k, v] of Object.entries(idxToTagRaw)) {
      const idx = Number(k);
      if (Number.isInteger(idx) && idx >= 0 && typeof v === "string") {
        entries.push([idx, v]);
        if (idx > maxIdx) maxIdx = idx;
      }
    }
  } else if (Array.isArray(root.tags)) {
    for (let i = 0; i < root.tags.length; i += 1) {
      const item = root.tags[i] as Record<string, unknown> | string;
      if (typeof item === "string") {
        entries.push([i, item]);
        maxIdx = i;
      } else if (item && typeof item === "object" && typeof item.name === "string") {
        entries.push([i, item.name]);
        if (item.category !== undefined) tagToCatRaw[item.name] = item.category;
        maxIdx = i;
      }
    }
  }

  if (maxIdx < 0) {
    throw new Error("camie-tagger-v2-metadata.json 缺少有效的 idx_to_tag 映射");
  }

  const tagCount = maxIdx + 1;
  const idxToTag = new Array<string>(tagCount).fill("");
  const idxToCategory = new Array<ParsedTagMeta["idxToCategory"][number]>(tagCount).fill("other");

  for (const [idx, tag] of entries) {
    idxToTag[idx] = tag;
    idxToCategory[idx] = normalizeCategory(tagToCatRaw[tag]);
  }
  return { tagCount, idxToTag, idxToCategory };
}

/** Float32 → IEEE-754 Float16（Uint16）编码，仅在极少数 fp16 输入节点时启用 */
function float32ToFloat16Array(src: Float32Array): Uint16Array {
  const dst = new Uint16Array(src.length);
  const f32 = new Float32Array(1);
  const u32 = new Uint32Array(f32.buffer);
  for (let i = 0; i < src.length; i += 1) {
    f32[0] = src[i];
    const x = u32[0];
    const sign = (x >>> 16) & 0x8000;
    const exp = ((x >>> 23) & 0xff) - 127 + 15;
    let mant = (x >>> 13) & 0x03ff;
    if (exp <= 0) {
      dst[i] = sign;
    } else if (exp >= 31) {
      dst[i] = sign | 0x7c00;
    } else {
      dst[i] = sign | (exp << 10) | mant;
    }
  }
  return dst;
}

/** IEEE-754 Float16（Uint16）→ Float32 解码 */
function float16ToFloat32Array(src: Uint16Array): Float32Array {
  const dst = new Float32Array(src.length);
  for (let i = 0; i < src.length; i += 1) {
    const h = src[i];
    const sign = (h & 0x8000) !== 0 ? -1 : 1;
    const exp = (h >>> 10) & 0x1f;
    const mant = h & 0x03ff;
    if (exp === 0) {
      dst[i] = sign * Math.pow(2, -14) * (mant / 1024);
    } else if (exp === 31) {
      dst[i] = mant === 0 ? sign * Infinity : NaN;
    } else {
      dst[i] = sign * Math.pow(2, exp - 15) * (1 + mant / 1024);
    }
  }
  return dst;
}

function tensorDataAsFloat32(tensor: OrtNode.Tensor): Float32Array {
  if (tensor.data instanceof Float32Array) return tensor.data;
  if (tensor.type === "float16" && tensor.data instanceof Uint16Array) {
    return float16ToFloat32Array(tensor.data);
  }
  return Float32Array.from(tensor.data as ArrayLike<number>);
}

function l2Normalize(vec: Float32Array): Float32Array {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i += 1) sumSq += vec[i] * vec[i];
  const inv = sumSq > 1e-12 ? 1 / Math.sqrt(sumSq) : 1;
  const out = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i += 1) out[i] = vec[i] * inv;
  return out;
}

/** 流式下载单个文件到临时路径再原子改名（避免大文件撑爆 Node 内存） */
async function streamDownloadFile(
  urls: string[],
  destPath: string,
  minBytes: number,
  onProgress: (received: number, total: number, url: string) => void,
): Promise<void> {
  await mkdir(dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.tmp`;
  let lastErr = "下载失败";

  for (const url of urls) {
    try {
      await rm(tmpPath, { force: true }).catch(() => {});
      const res = await fetch(url, {
        redirect: "follow",
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      });
      if (!res.ok || !res.body) {
        throw new Error(`HTTP ${res.status}`);
      }
      const total = Number(res.headers.get("content-length") ?? 0);
      const reader = res.body.getReader();
      const ws = createWriteStream(tmpPath);
      let received = 0;
      let lastReport = 0;

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            received += value.byteLength;
            if (!ws.write(Buffer.from(value.buffer, value.byteOffset, value.byteLength))) {
              await new Promise<void>((r) => ws.once("drain", r));
            }
            const now = Date.now();
            if (now - lastReport >= 250) {
              lastReport = now;
              onProgress(received, total, url);
            }
          }
        }
        await new Promise<void>((resClose, rejClose) => {
          ws.on("finish", () => resClose());
          ws.on("error", rejClose);
          ws.end();
        });
      } catch (streamErr) {
        ws.destroy();
        await rm(tmpPath, { force: true }).catch(() => {});
        throw streamErr;
      }

      const finalSize = fileSizeOf(tmpPath);
      if (finalSize < minBytes) {
        await rm(tmpPath, { force: true }).catch(() => {});
        throw new Error(`文件体积异常（${finalSize} < ${minBytes}）`);
      }
      onProgress(finalSize, total || finalSize, url);
      await rename(tmpPath, destPath);
      return;
    } catch (err) {
      lastErr = `${url} -> ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  throw new Error(`全部下载源均失败：${lastErr}`);
}

export function createLocalInferenceManager(webRoot: string) {
  const modelsDir = resolve(webRoot, "local-models");
  const camieDir = join(modelsDir, "camie-tagger-v2");
  const siglipDir = join(modelsDir, "siglip2-vision");

  let ortModule: typeof OrtNode | null = null;
  let ortLoadError: string | undefined;
  let ortChecked = false;

  let taggerLoaded: LoadedSession | null = null;
  let taggerMeta: ParsedTagMeta | null = null;
  let visualLoaded: LoadedSession | null = null;
  let visualModelFile: string | null = null;
  let visualDims = 768;

  // 同模型串行队列，避免并发推理引发 DirectML 显存竞争
  let taggerChain: Promise<unknown> = Promise.resolve();
  let visualChain: Promise<unknown> = Promise.resolve();

  const installStates: Record<LocalModelTarget, ModelInstallProgress> = {
    animeTagger: emptyInstallProgress(),
    visualEncoder: emptyInstallProgress(),
  };

  let idleTimer: ReturnType<typeof setInterval> | null = null;

  function ensureIdleWatcher(): void {
    if (idleTimer) return;
    idleTimer = setInterval(() => {
      const now = Date.now();
      if (taggerLoaded && now - taggerLoaded.lastUsedAt > IDLE_UNLOAD_MS) {
        void unloadModel("animeTagger");
      }
      if (visualLoaded && now - visualLoaded.lastUsedAt > IDLE_UNLOAD_MS) {
        void unloadModel("visualEncoder");
      }
      if (!taggerLoaded && !visualLoaded && idleTimer) {
        clearInterval(idleTimer);
        idleTimer = null;
      }
    }, 60_000);
    idleTimer.unref?.();
  }

  async function ensureOrt(): Promise<typeof OrtNode> {
    if (ortModule) return ortModule;
    try {
      const mod = await import("onnxruntime-node");
      ortModule = mod;
      ortLoadError = undefined;
      ortChecked = true;
      return mod;
    } catch (err) {
      ortChecked = true;
      ortLoadError = err instanceof Error ? err.message : String(err);
      throw new Error(`onnxruntime-node 加载失败：${ortLoadError}`);
    }
  }

  function detectCamieFiles() {
    const modelPath = join(camieDir, CAMIE_MODEL_FILE);
    const metaPath = join(camieDir, CAMIE_META_FILE);
    const modelBytes = fileSizeOf(modelPath);
    const metaBytes = fileSizeOf(metaPath);
    const missing: string[] = [];
    if (modelBytes < CAMIE_MODEL_MIN_BYTES) missing.push(CAMIE_MODEL_FILE);
    if (metaBytes < CAMIE_META_MIN_BYTES) missing.push(CAMIE_META_FILE);
    return {
      installed: missing.length === 0,
      modelPath,
      metaPath,
      modelBytes,
      missing,
    };
  }

  function detectVisualFiles() {
    const fp16Path = join(siglipDir, SIGLIP_FP16_FILE);
    const fp32Path = join(siglipDir, SIGLIP_FP32_FILE);
    const fp16Size = fileSizeOf(fp16Path);
    if (fp16Size >= SIGLIP_FP16_MIN_BYTES) {
      return {
        installed: true,
        modelPath: fp16Path,
        modelFile: SIGLIP_FP16_FILE,
        modelBytes: fp16Size,
        missing: [] as string[],
      };
    }
    const fp32Size = fileSizeOf(fp32Path);
    if (fp32Size >= SIGLIP_FP32_MIN_BYTES) {
      return {
        installed: true,
        modelPath: fp32Path,
        modelFile: SIGLIP_FP32_FILE,
        modelBytes: fp32Size,
        missing: [] as string[],
      };
    }
    return {
      installed: false,
      modelPath: fp16Path,
      modelFile: null,
      modelBytes: 0,
      missing: [SIGLIP_FP16_FILE],
    };
  }

  async function createSessionWithFallback(
    modelPath: string,
    device: InferenceDevice,
    defaultInputSize: number,
  ): Promise<LoadedSession> {
    const ort = await ensureOrt();
    const candidates: Array<"dml" | "cpu"> =
      device === "cpu" ? ["cpu"] : ["dml", "cpu"];

    let session: OrtNode.InferenceSession | null = null;
    let activeEp: "dml" | "cpu" = "cpu";
    let lastError = "";

    for (const ep of candidates) {
      try {
        session = await ort.InferenceSession.create(modelPath, {
          executionProviders: [ep],
          graphOptimizationLevel: "all",
        });
        activeEp = ep;
        break;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }
    if (!session) {
      throw new Error(`ONNX Session 创建失败：${lastError}`);
    }

    const inputName = session.inputNames[0] ?? "input";
    let inputSize = defaultInputSize;
    let isNhwc = false;
    let inputType: "float32" | "float16" = "float32";

    try {
      const metas = (
        session as unknown as {
          inputMetadata?: Array<{
            name?: string;
            type?: string;
            shape?: ReadonlyArray<number | string>;
          }>;
        }
      ).inputMetadata;
      const meta = Array.isArray(metas) ? metas[0] : undefined;
      if (meta?.type === "float16") inputType = "float16";
      const shape = meta?.shape;
      if (Array.isArray(shape) && shape.length === 4) {
        const d1 = typeof shape[1] === "number" ? shape[1] : -1;
        const d2 = typeof shape[2] === "number" ? shape[2] : -1;
        const d3 = typeof shape[3] === "number" ? shape[3] : -1;
        if (d3 === 3 && d1 > 32) {
          isNhwc = true;
          inputSize = d1;
        } else if (d1 === 3 && d2 > 32) {
          isNhwc = false;
          inputSize = d2;
        } else if (d2 > 32 && d2 === d3) {
          inputSize = d2;
        }
      }
    } catch {
      /* 某些导出模型不暴露完整 inputMetadata，安全沿用默认尺寸 */
    }

    ensureIdleWatcher();
    return {
      session,
      ep: activeEp,
      deviceMode: device,
      inputName,
      inputSize,
      isNhwc,
      inputType,
      outputNames: session.outputNames,
      lastUsedAt: Date.now(),
    };
  }

  async function unloadModel(target?: LocalModelTarget): Promise<void> {
    if (!target || target === "animeTagger") {
      const s = taggerLoaded;
      taggerLoaded = null;
      if (s) await s.session.release().catch(() => {});
    }
    if (!target || target === "visualEncoder") {
      const s = visualLoaded;
      visualLoaded = null;
      if (s) await s.session.release().catch(() => {});
    }
  }

  async function ensureTaggerLoaded(device: InferenceDevice): Promise<{
    loaded: LoadedSession;
    meta: ParsedTagMeta;
  }> {
    const files = detectCamieFiles();
    if (!files.installed) {
      throw new Error(`角色识别模型未安装（缺少：${files.missing.join(", ")}）`);
    }
    if (!taggerMeta) {
      const rawText = await readFile(files.metaPath, "utf8");
      taggerMeta = parseCamieMetadata(JSON.parse(rawText));
    }
    if (taggerLoaded && taggerLoaded.deviceMode !== device) {
      await unloadModel("animeTagger");
    }
    if (!taggerLoaded) {
      taggerLoaded = await createSessionWithFallback(files.modelPath, device, 512);
    }
    taggerLoaded.lastUsedAt = Date.now();
    return { loaded: taggerLoaded, meta: taggerMeta };
  }

  async function ensureVisualLoaded(device: InferenceDevice): Promise<LoadedSession> {
    const files = detectVisualFiles();
    if (!files.installed) {
      throw new Error(`视觉图像向量模型未安装（缺少：${files.missing.join(", ")}）`);
    }
    if (visualLoaded && visualLoaded.deviceMode !== device) {
      await unloadModel("visualEncoder");
    }
    if (!visualLoaded) {
      visualLoaded = await createSessionWithFallback(files.modelPath, device, 384);
      visualModelFile = files.modelFile;
    }
    visualLoaded.lastUsedAt = Date.now();
    return visualLoaded;
  }

  function buildInputTensor(
    ort: typeof OrtNode,
    rgb: Uint8Array,
    width: number,
    height: number,
    isNhwc: boolean,
    inputType: "float32" | "float16",
    mean: readonly [number, number, number],
    std: readonly [number, number, number],
  ): OrtNode.Tensor {
    const hw = width * height;
    if (rgb.byteLength !== hw * 3) {
      throw new Error(
        `图像字节长度不匹配：收到 ${rgb.byteLength}，期望 ${hw * 3}（${width}×${height}×3）`,
      );
    }
    const f32 = new Float32Array(hw * 3);
    const inv255 = 1 / 255;
    const m0 = mean[0];
    const m1 = mean[1];
    const m2 = mean[2];
    const is0 = 1 / std[0];
    const is1 = 1 / std[1];
    const is2 = 1 / std[2];

    if (isNhwc) {
      for (let i = 0; i < hw; i += 1) {
        const base = i * 3;
        f32[base] = (rgb[base] * inv255 - m0) * is0;
        f32[base + 1] = (rgb[base + 1] * inv255 - m1) * is1;
        f32[base + 2] = (rgb[base + 2] * inv255 - m2) * is2;
      }
    } else {
      const plane1 = hw;
      const plane2 = hw * 2;
      for (let i = 0; i < hw; i += 1) {
        const base = i * 3;
        f32[i] = (rgb[base] * inv255 - m0) * is0;
        f32[plane1 + i] = (rgb[base + 1] * inv255 - m1) * is1;
        f32[plane2 + i] = (rgb[base + 2] * inv255 - m2) * is2;
      }
    }

    const dims = isNhwc ? [1, height, width, 3] : [1, 3, height, width];
    if (inputType === "float16") {
      return new ort.Tensor("float16", float32ToFloat16Array(f32), dims);
    }
    return new ort.Tensor("float32", f32, dims);
  }

  /** 执行单张 Camie Tagger v2 推理（同模型内部串行，防显存并发冲突） */
  function inferAnimeTags(
    rgb: Uint8Array,
    width: number,
    height: number,
    opts?: {
      device?: InferenceDevice;
      charThreshold?: number;
      copyThreshold?: number;
      genThreshold?: number;
      genLimit?: number;
    },
  ): Promise<TaggerInferResult> {
    const run = taggerChain.then(async (): Promise<TaggerInferResult> => {
      const started = Date.now();
      const device = opts?.device ?? "auto";
      const charThreshold = opts?.charThreshold ?? 0.55;
      const copyThreshold = opts?.copyThreshold ?? 0.55;
      const genThreshold = opts?.genThreshold ?? 0.65;
      const genLimit = opts?.genLimit ?? 16;

      const ort = await ensureOrt();
      const { loaded, meta } = await ensureTaggerLoaded(device);
      const tensor = buildInputTensor(
        ort,
        rgb,
        width,
        height,
        loaded.isNhwc,
        loaded.inputType,
        IMAGENET_MEAN,
        IMAGENET_STD,
      );

      const outputs = await loaded.session.run({ [loaded.inputName]: tensor });
      loaded.lastUsedAt = Date.now();

      // 优先选择 refined 输出；否则选最后一个维度匹配 tagCount 的输出张量
      let chosen: OrtNode.Tensor | null = null;
      for (const name of loaded.outputNames) {
        if (name.toLowerCase().includes("refined") && outputs[name]) {
          chosen = outputs[name];
          break;
        }
      }
      if (!chosen) {
        for (let i = loaded.outputNames.length - 1; i >= 0; i -= 1) {
          const t = outputs[loaded.outputNames[i]];
          if (t && t.data.length >= meta.tagCount) {
            chosen = t;
            break;
          }
        }
      }
      if (!chosen) {
        chosen = outputs[loaded.outputNames[0]];
      }
      if (!chosen) {
        throw new Error("Camie Tagger 输出张量为空");
      }

      const rawValues = tensorDataAsFloat32(chosen);
      const len = Math.min(rawValues.length, meta.tagCount);
      // 自动检测输出是 raw logits 还是已 sigmoid 概率
      let needsSigmoid = false;
      for (let i = 0; i < Math.min(len, 512); i += 1) {
        const v = rawValues[i];
        if (v < 0 || v > 1) {
          needsSigmoid = true;
          break;
        }
      }

      const characters: RawTagPrediction[] = [];
      const copyrights: RawTagPrediction[] = [];
      const generals: RawTagPrediction[] = [];
      let bestRating: RawTagPrediction | null = null;

      for (let i = 0; i < len; i += 1) {
        const cat = meta.idxToCategory[i];
        if (
          cat !== "character" &&
          cat !== "copyright" &&
          cat !== "general" &&
          cat !== "rating"
        ) {
          continue;
        }
        const raw = rawValues[i];
        const prob = needsSigmoid ? 1 / (1 + Math.exp(-raw)) : raw;
        const tag = meta.idxToTag[i];
        if (!tag) continue;

        if (cat === "character") {
          if (prob >= charThreshold) characters.push({ tag, conf: Math.round(prob * 1000) / 1000 });
        } else if (cat === "copyright") {
          if (prob >= copyThreshold) copyrights.push({ tag, conf: Math.round(prob * 1000) / 1000 });
        } else if (cat === "general") {
          if (prob >= genThreshold) generals.push({ tag, conf: Math.round(prob * 1000) / 1000 });
        } else if (cat === "rating") {
          if (!bestRating || prob > bestRating.conf) {
            bestRating = { tag, conf: Math.round(prob * 1000) / 1000 };
          }
        }
      }

      characters.sort((a, b) => b.conf - a.conf);
      copyrights.sort((a, b) => b.conf - a.conf);
      generals.sort((a, b) => b.conf - a.conf);

      return {
        ok: true,
        ep: loaded.ep,
        durationMs: Date.now() - started,
        inputSize: loaded.inputSize,
        characters: characters.slice(0, 8),
        copyrights: copyrights.slice(0, 5),
        generals: generals.slice(0, Math.max(0, Math.min(32, genLimit))),
        rating: bestRating,
      };
    });
    taggerChain = run.catch(() => {});
    return run;
  }

  /** 执行单张 SigLIP 2 视觉图像向量推理（输出 L2 归一化 768 维向量） */
  function inferVisualEmbedding(
    rgb: Uint8Array,
    width: number,
    height: number,
    opts?: { device?: InferenceDevice },
  ): Promise<VisualEmbedResult> {
    const run = visualChain.then(async (): Promise<VisualEmbedResult> => {
      const started = Date.now();
      const device = opts?.device ?? "auto";
      const ort = await ensureOrt();
      const loaded = await ensureVisualLoaded(device);
      const tensor = buildInputTensor(
        ort,
        rgb,
        width,
        height,
        loaded.isNhwc,
        loaded.inputType,
        [0.5, 0.5, 0.5],
        [0.5, 0.5, 0.5],
      );

      const outputs = await loaded.session.run({ [loaded.inputName]: tensor });
      loaded.lastUsedAt = Date.now();

      // 优先 pooler_output / image_embeds（2D [1, D]），否则对 3D [1, seq, D] 做均值池化
      let chosen: OrtNode.Tensor | null = null;
      for (const prefer of ["image_embeds", "pooler_output", "pooled_output"]) {
        if (outputs[prefer]) {
          chosen = outputs[prefer];
          break;
        }
      }
      if (!chosen) {
        for (const name of loaded.outputNames) {
          const t = outputs[name];
          if (t && t.dims.length === 2) {
            chosen = t;
            break;
          }
        }
      }
      if (!chosen) {
        chosen = outputs[loaded.outputNames[0]];
      }
      if (!chosen) {
        throw new Error("SigLIP 2 输出张量为空");
      }

      const raw = tensorDataAsFloat32(chosen);
      let vec: Float32Array;
      if (chosen.dims.length === 3) {
        const seq = Number(chosen.dims[1]);
        const d = Number(chosen.dims[2]);
        const pooled = new Float32Array(d);
        for (let s = 0; s < seq; s += 1) {
          const off = s * d;
          for (let j = 0; j < d; j += 1) pooled[j] += raw[off + j];
        }
        const invSeq = seq > 0 ? 1 / seq : 1;
        for (let j = 0; j < d; j += 1) pooled[j] *= invSeq;
        vec = l2Normalize(pooled);
      } else {
        vec = l2Normalize(raw);
      }
      visualDims = vec.length;

      return {
        ok: true,
        ep: loaded.ep,
        durationMs: Date.now() - started,
        inputSize: loaded.inputSize,
        dims: vec.length,
        modelId: `siglip2-base-patch16-384:${visualModelFile ?? "vision"}`,
        vector: Array.from(vec),
      };
    });
    visualChain = run.catch(() => {});
    return run;
  }

  /** 启动后台流式下载指定模型（HF 镜像优先，失败回落官方） */
  function startInstall(target: LocalModelTarget): { started: boolean; error?: string } {
    if (installStates[target].running) {
      return { started: false, error: "该模型正在下载中" };
    }
    const state = installStates[target];
    state.running = true;
    state.error = null;
    state.percent = 0;
    state.receivedBytes = 0;
    state.totalBytes = 0;
    state.updatedAt = Date.now();

    void (async () => {
      try {
        if (target === "animeTagger") {
          state.fileCount = 2;
          // 1. metadata.json（轻量，先拉）
          state.fileIndex = 1;
          state.file = CAMIE_META_FILE;
          state.stage = "下载标签词表 (1/2)";
          state.updatedAt = Date.now();
          await streamDownloadFile(
            [
              `${HF_MIRROR}/Camais03/camie-tagger-v2/resolve/main/${CAMIE_META_FILE}`,
              `${HF_OFFICIAL}/Camais03/camie-tagger-v2/resolve/main/${CAMIE_META_FILE}`,
            ],
            join(camieDir, CAMIE_META_FILE),
            CAMIE_META_MIN_BYTES,
            (received, total) => {
              state.receivedBytes = received;
              state.totalBytes = total;
              state.percent = total > 0 ? Math.min(5, Math.round((received / total) * 5)) : 2;
              state.updatedAt = Date.now();
            },
          );
          // 2. camie-tagger-v2.onnx（约 789 MB）
          state.fileIndex = 2;
          state.file = CAMIE_MODEL_FILE;
          state.stage = "下载角色识别模型 (2/2)";
          state.updatedAt = Date.now();
          await streamDownloadFile(
            [
              `${HF_MIRROR}/Camais03/camie-tagger-v2/resolve/main/${CAMIE_MODEL_FILE}`,
              `${HF_OFFICIAL}/Camais03/camie-tagger-v2/resolve/main/${CAMIE_MODEL_FILE}`,
            ],
            join(camieDir, CAMIE_MODEL_FILE),
            CAMIE_MODEL_MIN_BYTES,
            (received, total) => {
              state.receivedBytes = received;
              state.totalBytes = total;
              state.percent =
                total > 0 ? Math.min(99, 5 + Math.round((received / total) * 94)) : 50;
              state.updatedAt = Date.now();
            },
          );
          taggerMeta = null;
          await unloadModel("animeTagger");
        } else {
          state.fileCount = 1;
          state.fileIndex = 1;
          state.file = SIGLIP_FP16_FILE;
          state.stage = "下载 SigLIP 2 视觉向量模型 (FP16)";
          state.updatedAt = Date.now();
          try {
            await streamDownloadFile(
              [
                `${HF_MIRROR}/onnx-community/siglip2-base-patch16-384-ONNX/resolve/main/onnx/${SIGLIP_FP16_FILE}`,
                `${HF_OFFICIAL}/onnx-community/siglip2-base-patch16-384-ONNX/resolve/main/onnx/${SIGLIP_FP16_FILE}`,
              ],
              join(siglipDir, SIGLIP_FP16_FILE),
              SIGLIP_FP16_MIN_BYTES,
              (received, total) => {
                state.receivedBytes = received;
                state.totalBytes = total;
                state.percent =
                  total > 0 ? Math.min(99, Math.round((received / total) * 99)) : 50;
                state.updatedAt = Date.now();
              },
            );
          } catch {
            // FP16 不可达时自动回落 FP32 版
            state.file = SIGLIP_FP32_FILE;
            state.stage = "FP16 不可用，回退下载 FP32 版";
            state.updatedAt = Date.now();
            await streamDownloadFile(
              [
                `${HF_MIRROR}/onnx-community/siglip2-base-patch16-384-ONNX/resolve/main/onnx/${SIGLIP_FP32_FILE}`,
                `${HF_OFFICIAL}/onnx-community/siglip2-base-patch16-384-ONNX/resolve/main/onnx/${SIGLIP_FP32_FILE}`,
              ],
              join(siglipDir, SIGLIP_FP32_FILE),
              SIGLIP_FP32_MIN_BYTES,
              (received, total) => {
                state.receivedBytes = received;
                state.totalBytes = total;
                state.percent =
                  total > 0 ? Math.min(99, Math.round((received / total) * 99)) : 50;
                state.updatedAt = Date.now();
              },
            );
          }
          await unloadModel("visualEncoder");
        }

        state.percent = 100;
        state.stage = "安装完成";
        state.error = null;
      } catch (err) {
        state.error = err instanceof Error ? err.message : String(err);
        state.stage = "安装失败";
      } finally {
        state.running = false;
        state.updatedAt = Date.now();
      }
    })();

    return { started: true };
  }

  function getStatus(): LocalModelStatusReport {
    const camie = detectCamieFiles();
    const visual = detectVisualFiles();
    const ortPkgExists = existsSync(
      resolve(webRoot, "node_modules", "onnxruntime-node", "package.json"),
    );
    return {
      ortAvailable: ortChecked ? ortModule !== null : ortPkgExists,
      ortError: ortLoadError,
      modelsDir,
      animeTagger: {
        installed: camie.installed,
        loaded: taggerLoaded !== null,
        activeEp: taggerLoaded?.ep ?? null,
        inputSize: taggerLoaded?.inputSize ?? 512,
        tagCount: taggerMeta?.tagCount ?? 70527,
        missing: camie.missing,
        modelBytes: camie.modelBytes,
      },
      visualEncoder: {
        installed: visual.installed,
        loaded: visualLoaded !== null,
        activeEp: visualLoaded?.ep ?? null,
        inputSize: visualLoaded?.inputSize ?? 384,
        dims: visualDims,
        modelFile: visual.modelFile,
        missing: visual.missing,
        modelBytes: visual.modelBytes,
      },
      install: {
        animeTagger: { ...installStates.animeTagger },
        visualEncoder: { ...installStates.visualEncoder },
      },
    };
  }

  return {
    getStatus,
    startInstall,
    unloadModel,
    inferAnimeTags,
    inferVisualEmbedding,
  };
}
