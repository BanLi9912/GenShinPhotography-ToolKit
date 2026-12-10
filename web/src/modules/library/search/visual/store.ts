/**
 * M3 视觉图像向量存储（SigLIP 2 Vision · .ystk/visual-vectors.bin）与增量同步。
 *
 * - 二进制格式：Magic "YSVV"(4B) + version u16 + dims u16 + modelIdLen u16 + modelId UTF-8
 *   + count u32 + count × [idLen u16 + id UTF-8 + mtime f64 + Float32Array(dims)]；
 * - 激活图库时加载，惰性计算库级均值 μ_vis 与中心化单位向量 norm(v - μ_vis)；
 * - 自动通过 registerVisualVectorSource 注册到 search/vector/store.ts 预留槽位，
 *   供多轮视觉逼近双轨融合与「标 1~2 张一键捞同角色」工作台实时读取。
 */
import { readFileBlob, writeBlobAtomic } from "../../../../core/storage/fsa";
import * as indexFile from "../../index/indexFile";
import type { LibraryIndexItem } from "../../index/indexFile";
import { fetchLocalModelStatus, inferVisualVector } from "../../tagger/client";
import { loadVisionGlobal } from "../../vision/settings";
import { registerVisualVectorSource, type VisualVectorSource } from "../vector/store";

const MAGIC = "YSVV";
const FILE_VERSION = 1;
const FILE_PATH = ".ystk/visual-vectors.bin";

interface VisualEntry {
  mtime: number;
  vec: Float32Array;
}

export interface VisualVectorStatus {
  embedded: number;
  total: number;
  dims: number;
  modelId: string;
  syncing: boolean;
  done: number;
  pending: number;
  failed: number;
  error?: string;
  version: number;
}

let activeDir: FileSystemDirectoryHandle | null = null;
let entries = new Map<string, VisualEntry>();
let modelId = "";
let dims = 0;
let dirtySave = false;
let saveTimer: ReturnType<typeof setTimeout> | null = null;

// 中心化缓存（惰性计算）
let centeredDirty = true;
let centeredMap = new Map<string, Float32Array>();

// 同步状态
let syncing = false;
let syncAbort: AbortController | null = null;
let syncDone = 0;
let syncPending = 0;
let syncFailed = 0;
let lastError: string | undefined;
let statusVersion = 0;
let statusSnapshot: VisualVectorStatus = buildStatusSnapshot();
const listeners = new Set<() => void>();

function buildStatusSnapshot(): VisualVectorStatus {
  const total = indexFile.listItems().length;
  return {
    embedded: entries.size,
    total,
    dims,
    modelId,
    syncing,
    done: syncDone,
    pending: syncPending,
    failed: syncFailed,
    error: lastError,
    version: statusVersion,
  };
}

function emitStatus(): void {
  statusVersion += 1;
  statusSnapshot = buildStatusSnapshot();
  for (const fn of listeners) fn();
}

export function subscribeVisualStatus(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getVisualStatus(): VisualVectorStatus {
  return statusSnapshot;
}

function normalize(v: Float32Array): Float32Array {
  let sq = 0;
  for (let i = 0; i < v.length; i += 1) sq += v[i] * v[i];
  const inv = sq > 1e-12 ? 1 / Math.sqrt(sq) : 1;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i += 1) out[i] = v[i] * inv;
  return out;
}

function ensureCenteredCache(): void {
  if (!centeredDirty) return;
  centeredDirty = false;
  centeredMap = new Map<string, Float32Array>();
  const count = entries.size;
  if (count === 0 || dims <= 0) return;

  // 条目数 < 8 时不做均值减法，直接用 L2 归一化原向量
  if (count < 8) {
    for (const [id, e] of entries) {
      if (e.vec.length === dims) centeredMap.set(id, normalize(e.vec));
    }
    return;
  }

  const acc = new Float64Array(dims);
  let valid = 0;
  for (const e of entries.values()) {
    if (e.vec.length !== dims) continue;
    for (let i = 0; i < dims; i += 1) acc[i] += e.vec[i];
    valid += 1;
  }
  if (valid === 0) return;
  const mean = new Float32Array(dims);
  const invN = 1 / valid;
  for (let i = 0; i < dims; i += 1) mean[i] = acc[i] * invN;

  const tmp = new Float32Array(dims);
  for (const [id, e] of entries) {
    if (e.vec.length !== dims) continue;
    for (let i = 0; i < dims; i += 1) tmp[i] = e.vec[i] - mean[i];
    centeredMap.set(id, normalize(tmp));
  }
}

/** 二进制序列化（导出供单测往返验证） */
export function serializeVisualVectors(
  map: Map<string, VisualEntry>,
  vecDims: number,
  vecModelId: string,
): Uint8Array {
  const enc = new TextEncoder();
  const modelBytes = enc.encode(vecModelId);
  const encodedRecords: Array<{ idBytes: Uint8Array; mtime: number; vec: Float32Array }> = [];
  let bodyBytes = 0;

  for (const [id, entry] of map) {
    if (entry.vec.length !== vecDims) continue;
    const idBytes = enc.encode(id);
    if (idBytes.byteLength > 65535) continue;
    encodedRecords.push({ idBytes, mtime: entry.mtime, vec: entry.vec });
    bodyBytes += 2 + idBytes.byteLength + 8 + vecDims * 4;
  }

  const headerBytes = 4 + 2 + 2 + 2 + modelBytes.byteLength + 4;
  const buf = new ArrayBuffer(headerBytes + bodyBytes);
  const view = new DataView(buf);
  const u8 = new Uint8Array(buf);
  let off = 0;

  for (let i = 0; i < 4; i += 1) u8[off++] = MAGIC.charCodeAt(i);
  view.setUint16(off, FILE_VERSION, true);
  off += 2;
  view.setUint16(off, vecDims, true);
  off += 2;
  view.setUint16(off, modelBytes.byteLength, true);
  off += 2;
  u8.set(modelBytes, off);
  off += modelBytes.byteLength;
  view.setUint32(off, encodedRecords.length, true);
  off += 4;

  for (const rec of encodedRecords) {
    view.setUint16(off, rec.idBytes.byteLength, true);
    off += 2;
    u8.set(rec.idBytes, off);
    off += rec.idBytes.byteLength;
    view.setFloat64(off, rec.mtime, true);
    off += 8;
    const vecBytes = new Uint8Array(rec.vec.buffer, rec.vec.byteOffset, vecDims * 4);
    u8.set(vecBytes, off);
    off += vecDims * 4;
  }
  return u8;
}

/** 二进制反序列化（导出供单测往返验证） */
export function deserializeVisualVectors(buf: ArrayBuffer): {
  modelId: string;
  dims: number;
  entries: Map<string, VisualEntry>;
} | null {
  if (buf.byteLength < 14) return null;
  const view = new DataView(buf);
  const u8 = new Uint8Array(buf);
  const dec = new TextDecoder();
  let off = 0;

  const magic = String.fromCharCode(u8[0], u8[1], u8[2], u8[3]);
  if (magic !== MAGIC) return null;
  off += 4;
  const ver = view.getUint16(off, true);
  off += 2;
  if (ver !== FILE_VERSION) return null;
  const vecDims = view.getUint16(off, true);
  off += 2;
  const modelLen = view.getUint16(off, true);
  off += 2;
  if (off + modelLen + 4 > buf.byteLength || vecDims === 0) return null;
  const parsedModel = dec.decode(u8.subarray(off, off + modelLen));
  off += modelLen;
  const count = view.getUint32(off, true);
  off += 4;

  const out = new Map<string, VisualEntry>();
  const vecByteLen = vecDims * 4;
  for (let i = 0; i < count; i += 1) {
    if (off + 2 > buf.byteLength) break;
    const idLen = view.getUint16(off, true);
    off += 2;
    if (off + idLen + 8 + vecByteLen > buf.byteLength) break;
    const id = dec.decode(u8.subarray(off, off + idLen));
    off += idLen;
    const mtime = view.getFloat64(off, true);
    off += 8;
    // 复制对齐后的 Float32Array，避免 DataView 字节偏移非 4 倍数报错
    const copy = new Uint8Array(vecByteLen);
    copy.set(u8.subarray(off, off + vecByteLen));
    const vec = new Float32Array(copy.buffer);
    off += vecByteLen;
    out.set(id, { mtime, vec });
  }
  return { modelId: parsedModel, dims: vecDims, entries: out };
}

/** 供 search/vector/store.ts 注册的视觉向量源实现 */
const visualSourceImpl: VisualVectorSource = {
  getVisualVector(itemId: string): Float32Array | null {
    if (entries.size === 0) return null;
    ensureCenteredCache();
    return centeredMap.get(itemId) ?? null;
  },
};

function scheduleSave(): void {
  dirtySave = true;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void flushVisualVectors();
  }, 1000);
}

/** 强制原子落盘 visual-vectors.bin */
export async function flushVisualVectors(): Promise<void> {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (!dirtySave || !activeDir || dims <= 0) return;
  dirtySave = false;
  try {
    const bytes = serializeVisualVectors(entries, dims, modelId);
    await writeBlobAtomic(
      activeDir,
      FILE_PATH,
      new Blob([bytes.buffer as ArrayBuffer], { type: "application/octet-stream" }),
    );
  } catch (err) {
    dirtySave = true;
    console.warn("[visual-vectors] 落盘失败：", err);
  }
}

/** 写入单条视觉向量（供 tagger/queue.ts 顺手写入或增量同步调用） */
export function putVisualVector(
  itemId: string,
  mtime: number,
  vec: Float32Array,
  nextModelId: string,
): void {
  if (dims > 0 && vec.length !== dims) {
    entries.clear();
  }
  if (modelId && nextModelId && modelId !== nextModelId) {
    entries.clear();
  }
  dims = vec.length;
  modelId = nextModelId;
  entries.set(itemId, { mtime, vec });
  centeredDirty = true;
  registerVisualVectorSource(visualSourceImpl);
  scheduleSave();
  emitStatus();
}

/** 判断条目是否已有最新的视觉向量 */
export function hasFreshVisualVector(item: Pick<LibraryIndexItem, "id" | "mtime">): boolean {
  const e = entries.get(item.id);
  return !!e && e.mtime >= item.mtime;
}

/** 激活图库时加载 .ystk/visual-vectors.bin 并注册 VisualVectorSource */
export async function loadVisualVectors(dir: FileSystemDirectoryHandle): Promise<void> {
  abortVisualSync();
  await flushVisualVectors();
  activeDir = dir;
  entries = new Map();
  modelId = "";
  dims = 0;
  centeredDirty = true;
  centeredMap = new Map();
  dirtySave = false;
  lastError = undefined;

  try {
    const blob = await readFileBlob(dir, FILE_PATH);
    if (blob) {
      const buf = await blob.arrayBuffer();
      const parsed = deserializeVisualVectors(buf);
      if (parsed) {
        modelId = parsed.modelId;
        dims = parsed.dims;
        entries = parsed.entries;
        centeredDirty = true;
      }
    }
  } catch {
    /* 文件不存在或首次打开，安全按空处理 */
  }

  registerVisualVectorSource(entries.size > 0 ? visualSourceImpl : null);
  emitStatus();
}

/** 切换/关闭图库时卸载 */
export async function unloadVisualVectors(): Promise<void> {
  abortVisualSync();
  await flushVisualVectors();
  activeDir = null;
  entries = new Map();
  centeredMap = new Map();
  centeredDirty = true;
  dims = 0;
  modelId = "";
  registerVisualVectorSource(null);
  emitStatus();
}

/** 中止正在运行的视觉向量批量提取 */
export function abortVisualSync(): void {
  syncAbort?.abort();
  syncAbort = null;
}

/**
 * 增量提取当前图库缺失/过期的 SigLIP 2 视觉图像向量。
 * 并发=1（本地 ONNX 单模型吞吐最稳），每 50 条兜底落盘一次。
 */
export async function syncVisualEmbeddings(
  dir: FileSystemDirectoryHandle,
  opts?: { itemIds?: string[] },
): Promise<{ done: number; failed: number; error?: string }> {
  if (syncing) {
    return { done: syncDone, failed: syncFailed, error: "视觉向量提取进行中" };
  }
  const status = await fetchLocalModelStatus();
  if (!status?.visualEncoder.installed) {
    const msg = "视觉图像向量模型（SigLIP 2）尚未安装，请先在「设置 → 通用 → 模块组件」安装。";
    lastError = msg;
    emitStatus();
    return { done: 0, failed: 0, error: msg };
  }

  const global = await loadVisionGlobal();
  const device = global.tagger.device;
  const inputSize = status.visualEncoder.inputSize || 384;
  const gen = indexFile.currentGeneration();

  const allItems = indexFile.listItems();
  const idSet = opts?.itemIds ? new Set(opts.itemIds) : null;
  const pending = allItems.filter((it) => {
    if (idSet && !idSet.has(it.id)) return false;
    return !hasFreshVisualVector(it);
  });

  if (pending.length === 0) {
    lastError = undefined;
    emitStatus();
    return { done: 0, failed: 0 };
  }

  syncing = true;
  syncDone = 0;
  syncFailed = 0;
  syncPending = pending.length;
  lastError = undefined;
  const ctrl = new AbortController();
  syncAbort = ctrl;
  emitStatus();

  try {
    for (let i = 0; i < pending.length; i += 1) {
      if (ctrl.signal.aborted || indexFile.currentGeneration() !== gen) break;
      const item = pending[i];
      try {
        const blob = await readFileBlob(dir, item.relPath);
        if (!blob) throw new Error("文件不存在");
        const res = await inferVisualVector(blob, {
          inputSize,
          device,
          signal: ctrl.signal,
        });
        if (ctrl.signal.aborted || indexFile.currentGeneration() !== gen) break;
        putVisualVector(item.id, item.mtime, res.vector, res.modelId);
        syncDone += 1;
        if (syncDone % 50 === 0) {
          await flushVisualVectors();
        }
      } catch (err) {
        if (ctrl.signal.aborted) break;
        syncFailed += 1;
        lastError = err instanceof Error ? err.message : String(err);
      }
      emitStatus();
    }
    await flushVisualVectors();
    return { done: syncDone, failed: syncFailed, error: lastError };
  } finally {
    syncing = false;
    syncAbort = null;
    emitStatus();
  }
}

/** 供单测/脚本直接注入内存视觉向量 */
export function setVisualVectorsForTest(
  map: Map<string, Float32Array>,
  testDims: number,
): void {
  entries = new Map();
  for (const [id, vec] of map) {
    entries.set(id, { mtime: Date.now(), vec });
  }
  dims = testDims;
  modelId = "test-visual";
  centeredDirty = true;
  registerVisualVectorSource(entries.size > 0 ? visualSourceImpl : null);
}
