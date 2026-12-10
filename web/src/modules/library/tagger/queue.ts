/**
 * M3 本地二次元角色小模型独立批量补标队列（零云端 API 费用）。
 *
 * - 支持全库未标补标、多选批量重标、单图即点即跑；
 * - 严守双写隔离铁律：只更新 fields.characters / fields.copyrights / taggerAt /
 *   taggerVersion 与 source="tagger" 标签，完全不动 VLM 描述与 auto/manual 标签；
 * - 若同时已安装 SigLIP 2 且开启 syncVisualOnTag，同一次读图顺手补齐视觉图像向量；
 * - 结束时自动 flush 索引并触发 bge-m3 增量重嵌（若向量引擎在线）。
 */
import { readFileBlob } from "../../../core/storage/fsa";
import {
  currentGeneration,
  flush,
  getItem,
  listItems,
  updateItem,
} from "../index/indexFile";
import type { LibraryIndexItem } from "../index/indexFile";
import * as vectorStore from "../search/vector/store";
import {
  flushVisualVectors,
  hasFreshVisualVector,
  putVisualVector,
} from "../search/visual/store";
import { loadVisionGlobal } from "../vision/settings";
import {
  buildTaggerItemPatch,
  fetchLocalModelStatus,
  inferAnimeTagger,
  inferVisualVector,
} from "./client";
import { TAGGER_VERSION } from "./types";

export interface TaggerQueueProgress {
  running: boolean;
  total: number;
  done: number;
  failed: number;
  /** 识别出至少 1 个角色/作品的张数 */
  tagged: number;
  currentPath: string;
  activeEp: "dml" | "cpu" | null;
  error: string | null;
  aborted: boolean;
}

export function initialTaggerProgress(): TaggerQueueProgress {
  return {
    running: false,
    total: 0,
    done: 0,
    failed: 0,
    tagged: 0,
    currentPath: "",
    activeEp: null,
    error: null,
    aborted: false,
  };
}

/** 待角色识别判定：未跑 / 版本旧 / 文件已修改（跳过 -1 防自动循环，手动指定可覆盖） */
export function isTaggerPending(item: LibraryIndexItem): boolean {
  const v = item.taggerVersion ?? 0;
  if (v === -1) return false;
  return v < TAGGER_VERSION || (item.taggerAt ?? 0) < item.mtime;
}

let activeController: AbortController | null = null;
let running = false;

export function abortTaggerQueue(): void {
  activeController?.abort();
}

export function isTaggerQueueRunning(): boolean {
  return running;
}

/** 运行本地角色识别批量队列 */
export async function runTaggerQueue(
  dir: FileSystemDirectoryHandle,
  callbacks: {
    onProgress: (p: TaggerQueueProgress) => void;
    onItemUpdated?: (itemId: string) => void;
  },
  opts?: {
    /** 指定条目 id（多选批量 / 单图重标）；缺省 = 全库待补标条目 */
    itemIds?: string[];
  },
): Promise<{
  done: number;
  failed: number;
  tagged: number;
  blockedReason: string | null;
}> {
  if (running) {
    return { done: 0, failed: 0, tagged: 0, blockedReason: "本地角色识别队列正在运行中" };
  }

  const status = await fetchLocalModelStatus();
  if (!status) {
    return {
      done: 0,
      failed: 0,
      tagged: 0,
      blockedReason: "本地推理服务未连接（请通过 scripts/start-web.bat 启动）",
    };
  }
  if (!status.animeTagger.installed) {
    return {
      done: 0,
      failed: 0,
      tagged: 0,
      blockedReason: "尚未安装角色识别模型（Camie Tagger v2），请先到「设置 → 通用 → 模块组件」一键安装",
    };
  }

  const global = await loadVisionGlobal();
  const settings = global.tagger;
  const taggerInputSize = status.animeTagger.inputSize || 512;
  const canVisual = settings.syncVisualOnTag && status.visualEncoder.installed;
  const visualInputSize = status.visualEncoder.inputSize || 384;

  const targetItems = opts?.itemIds
    ? opts.itemIds
        .map((id) => getItem(id))
        .filter((it): it is LibraryIndexItem => !!it)
    : listItems().filter(isTaggerPending);

  if (targetItems.length === 0) {
    return { done: 0, failed: 0, tagged: 0, blockedReason: null };
  }

  running = true;
  const ctrl = new AbortController();
  activeController = ctrl;
  const gen = currentGeneration();

  const state: TaggerQueueProgress = {
    running: true,
    total: targetItems.length,
    done: 0,
    failed: 0,
    tagged: 0,
    currentPath: "",
    activeEp: status.animeTagger.activeEp,
    error: null,
    aborted: false,
  };
  callbacks.onProgress({ ...state });

  try {
    for (let i = 0; i < targetItems.length; i += 1) {
      if (ctrl.signal.aborted || currentGeneration() !== gen) {
        state.aborted = true;
        break;
      }
      const item = targetItems[i];
      state.currentPath = item.relPath;
      callbacks.onProgress({ ...state });

      try {
        const blob = await readFileBlob(dir, item.relPath);
        if (!blob) throw new Error("原图文件不存在");

        const result = await inferAnimeTagger(blob, settings, {
          inputSize: taggerInputSize,
          signal: ctrl.signal,
        });
        if (ctrl.signal.aborted || currentGeneration() !== gen) {
          state.aborted = true;
          break;
        }
        state.activeEp = result.ep ?? state.activeEp;

        // 读取最新条目再做隔离合并，防并发编辑覆盖
        const fresh = getItem(item.id) ?? item;
        const patch = buildTaggerItemPatch(fresh, result);
        updateItem(item.id, patch);
        callbacks.onItemUpdated?.(item.id);

        if (result.characters.length > 0 || result.copyrights.length > 0) {
          state.tagged += 1;
        }

        // 顺手提取 SigLIP 2 视觉向量（同一次读图完成两件事，异常不阻塞打标）
        if (canVisual && !hasFreshVisualVector(fresh)) {
          try {
            const vis = await inferVisualVector(blob, {
              inputSize: visualInputSize,
              device: settings.device,
              signal: ctrl.signal,
            });
            putVisualVector(item.id, fresh.mtime, vis.vector, vis.modelId);
          } catch {
            /* 视觉向量顺手提取失败不影响角色打标主流程 */
          }
        }

        state.done += 1;
        if (state.done % 50 === 0) {
          await flush();
          if (canVisual) await flushVisualVectors();
        }
      } catch (err) {
        if (ctrl.signal.aborted) {
          state.aborted = true;
          break;
        }
        state.failed += 1;
        state.error = err instanceof Error ? err.message : String(err);
      }
      callbacks.onProgress({ ...state });
    }

    await flush();
    if (canVisual) await flushVisualVectors();
    // 新增角色名/作品名已进入 buildDoc，若向量模式在线则静默触发增量重嵌
    if (state.done > 0 && currentGeneration() === gen) {
      void vectorStore.syncEmbeddings(listItems());
    }

    return {
      done: state.done,
      failed: state.failed,
      tagged: state.tagged,
      blockedReason: null,
    };
  } finally {
    running = false;
    activeController = null;
    state.running = false;
    state.currentPath = "";
    callbacks.onProgress({ ...state });
  }
}
