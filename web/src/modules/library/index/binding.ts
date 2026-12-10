/**
 * 任务 M3.1 · 图库绑定/恢复/权限续期/重绑定对位。
 * 句柄注册表存 IndexedDB `libraries` 表（可结构化克隆）；.ystk 磁盘文件
 * 由 indexFile.ts 读写。本文件只做注册表与绑定流程，不 import store
 * （store.ts 编排流程，避免循环依赖）。
 */

import {
  ensurePermission,
  pickDirectory,
  readJsonFile,
  readJsonFileEx,
  writeFileAtomic,
} from "../../../core/storage/fsa";
import { getDB, LIBRARIES_STORE } from "../../../core/storage/idb";
import { createDefaultMeta, type LibraryMeta } from "./indexFile";

/** 注册表记录（idb 直存；句柄可结构化克隆） */
export interface LibraryRegistryEntry {
  libraryId: string;
  name: string;
  /** FSA 不暴露完整路径，取目录名作提示 */
  pathHint: string;
  handle: FileSystemDirectoryHandle;
  createdAt: number;
  lastOpenedAt: number;
}

/** UI 摘要（无 handle）；itemCount 来自各库 meta.json 的 stats.files，读不到为 null */
export interface LibrarySummary {
  libraryId: string;
  name: string;
  pathHint: string;
  createdAt: number;
  lastOpenedAt: number;
  /** 图片数（meta.json stats.files）；未授权/目录失联读不到 meta 时为 null */
  itemCount: number | null;
}

/** 内存注册表（句柄只在内存 + idb，不进 zustand，避免无谓重渲染） */
const registry = new Map<string, LibraryRegistryEntry>();

/** 新图库 id（`lib_` + 8 位十六进制）；拆分生成的子库沿用同一格式 */
export function randomLibraryId(): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  return `lib_${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** 从 idb 载入注册表（init 时调用一次；重复调用幂等覆盖） */
export async function loadRegistry(): Promise<void> {
  const db = await getDB();
  const rows = await db.getAll(LIBRARIES_STORE);
  registry.clear();
  for (const row of rows as LibraryRegistryEntry[]) {
    if (row && typeof row.libraryId === "string") {
      registry.set(row.libraryId, row);
    }
  }
}

async function saveEntry(entry: LibraryRegistryEntry): Promise<LibraryRegistryEntry> {
  const db = await getDB();
  await db.put(LIBRARIES_STORE, entry, entry.libraryId);
  registry.set(entry.libraryId, entry);
  return entry;
}

export function listSummaries(): LibrarySummary[] {
  return [...registry.values()]
    .sort((a, b) => a.createdAt - b.createdAt)
    .map((entry) => ({
      libraryId: entry.libraryId,
      name: entry.name,
      pathHint: entry.pathHint,
      createdAt: entry.createdAt,
      lastOpenedAt: entry.lastOpenedAt,
      itemCount: null,
    }));
}

/**
 * 给「只为展示」的异步读加时限：启动链绝不许无限挂起。
 * 2026-11-24 实测：浏览器里句柄授权退回 prompt 后，Chromium 对无手势的句柄访问
 * 既不弹窗也不 reject，promise 永久 pending。过去这里没有任何时限，直接把启动链挂死。
 */
export function withTimeout<T>(task: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(label + ' 超时（' + Math.round(ms / 1000) + ' 秒无响应）')),
      ms,
    );
    task.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/** 补齐各库图片数（读 meta.json 的 stats.files，不打开图库/不扫盘） */
export async function refreshSummaries(): Promise<LibrarySummary[]> {
  const summaries = listSummaries();
  await Promise.all(
    summaries.map(async (summary) => {
      const entry = registry.get(summary.libraryId);
      if (!entry) return;
      // 未授权的句柄一律不碰文件系统：先 query（query 不弹窗、不会挂起），
      // 只有 granted 才读 meta；prompt / denied 时 itemCount 保持 null。
      let permission: PermissionState = "prompt";
      try {
        permission = await withTimeout(
          ensurePermission(entry.handle, false),
          2000,
          "查询文件夹权限",
        );
      } catch (err) {
        console.warn("[library] 查询权限失败，跳过该库读数", entry.libraryId, err);
        return;
      }
      if (permission !== "granted") return;
      let meta: LibraryMeta | null = null;
      try {
        meta = await withTimeout(
          readJsonFile<LibraryMeta>(entry.handle, ".ystk/meta.json"),
          3000,
          "读取 meta.json",
        );
      } catch (err) {
        console.warn("[library] 读取 meta.json 超时，跳过该库读数", entry.libraryId, err);
        return;
      }
      if (meta && typeof meta.stats?.files === "number") {
        summary.itemCount = meta.stats.files;
      }
    }),
  );
  return summaries;
}

export function getEntry(libraryId: string): LibraryRegistryEntry | undefined {
  return registry.get(libraryId);
}

/** 更新最近打开时间（打开成功后调用） */
export async function touchLastOpened(libraryId: string): Promise<void> {
  const entry = registry.get(libraryId);
  if (!entry) return;
  await saveEntry({ ...entry, lastOpenedAt: Date.now() });
}

/**
 * 绑定新文件夹：
 * - 已有 `.ystk/meta.json` → 按 libraryId 对位；注册表已有同 id → 更新句柄
 *   （重新绑定同库，不重复登记）；没有 → 补登记。
 * - 没有 meta.json → 生成新 libraryId，创建 meta.json + 空 index.json 并登记。
 * 用户取消返回 null。
 */
export async function bindNewLibrary(): Promise<LibraryRegistryEntry | null> {
  const handle = await pickDirectory();
  if (!handle) return null;
  return bindHandle(handle);
}

/**
 * 绑定一个已拿到读写授权的目录句柄（目录选择器与分享包导入共用），对位规则见
 * bindNewLibrary。
 */
export async function bindHandle(
  handle: FileSystemDirectoryHandle,
): Promise<LibraryRegistryEntry> {
  const result = await readJsonFileEx<LibraryMeta>(handle, ".ystk/meta.json");
  if (result.status === "error") throw result.error;
  const meta = result.status === "ok" ? result.value : null;
  const existingId =
    meta && typeof meta.libraryId === "string" ? meta.libraryId : null;

  if (!existingId) {
    if (result.status === "ok") throw new Error("图库元数据缺少标识，无法绑定。");
    // 拆分半成品（2026-11-18 任务卡 §4 B6）：.ystk 里只有未完成标记、还没有 meta.json。
    // 此时绝不能走下面「无 meta → 生成新 id + 写空索引」——那会把已经写好的 index.json
    // 当成不存在，直接覆盖成 []。识别出来就停手，让用户回原图库继续拆分。
    const marker = await readJsonFile<{ targetPath?: string; count?: number }>(
      handle,
      ".ystk/.split-in-progress.json",
    );
    if (marker) {
      throw new Error(
        `这个目录里有一次未完成的图库拆分（${marker.count ?? 0} 张，目录「${marker.targetPath ?? "?"}」）。` +
          "请回到原图库再点一次「拆分为独立图库…」把它写完，不要在这里绑定（否则会生成空索引覆盖它）。",
      );
    }
    // 分享包导入半成品：同理不能初始化空索引。导入目录是当次新建的，删掉重新拖入即可。
    const importMarker = await readJsonFile<{ source?: string; count?: number }>(
      handle,
      ".ystk/.import-in-progress.json",
    );
    if (importMarker) {
      throw new Error(
        `这个目录是一次未完成的分享包导入（${importMarker.source ?? "分享包"}，${importMarker.count ?? 0} 张）。` +
          "请删除这个文件夹，再把分享包重新拖进图库页导入。",
      );
    }
  }

  if (existingId) {
    const existing = registry.get(existingId);
    if (existing) {
      const updated: LibraryRegistryEntry = {
        ...existing,
        handle,
        lastOpenedAt: Date.now(),
      };
      return saveEntry(updated);
    }
    const entry: LibraryRegistryEntry = {
      libraryId: existingId,
      name: handle.name,
      pathHint: handle.name,
      handle,
      createdAt: Date.now(),
      lastOpenedAt: Date.now(),
    };
    return saveEntry(entry);
  }

  const libraryId = randomLibraryId();
  const metaDoc = createDefaultMeta(libraryId);
  await writeFileAtomic(
    handle,
    ".ystk/meta.json",
    JSON.stringify(metaDoc, null, 2),
  );
  await writeFileAtomic(handle, ".ystk/index.json", "[]");
  const entry: LibraryRegistryEntry = {
    libraryId,
    name: handle.name,
    pathHint: handle.name,
    handle,
    createdAt: Date.now(),
    lastOpenedAt: Date.now(),
  };
  return saveEntry(entry);
}

/** 重新选择旧库时只读元数据核对身份，不进入新库初始化流程。 */
export async function reconnect(entry: LibraryRegistryEntry) {
  const handle = await pickDirectory();
  if (!handle) return null;
  const result = await readJsonFileEx<LibraryMeta>(handle, ".ystk/meta.json");
  if (result.status === "error") throw result.error;
  if (result.status !== "ok" || result.value?.libraryId !== entry.libraryId) {
    throw new Error(`所选目录与「${entry.name}」的图库标识不符，请选择该图库的根目录。`);
  }
  const updated = { ...entry, handle, pathHint: handle.name, lastOpenedAt: Date.now() };
  try {
    await saveEntry(updated);
    return { entry: updated, persisted: true };
  } catch (err) {
    console.warn("[library] 浏览器未能保存重新选择的目录句柄", err);
    registry.set(entry.libraryId, updated);
    return { entry: updated, persisted: false };
  }
}

/** 权限续期（授权按钮必须由用户手势触发）；granted 返回 true。
 *  异常一律按未授权处理：句柄失效/浏览器策略/无手势申请都不该打断调用方流程。 */
export async function ensureEntryPermission(
  entry: LibraryRegistryEntry,
  request: boolean,
): Promise<boolean> {
  try {
    return (await ensurePermission(entry.handle, request)) === "granted";
  } catch (err) {
    console.warn("[library] 权限续期异常，按未授权处理", entry.libraryId, err);
    return false;
  }
}

/** 移除注册表记录；不删磁盘 `.ystk`（解绑 ≠ 删除索引） */
export async function unbindLibrary(libraryId: string): Promise<void> {
  const db = await getDB();
  await db.delete(LIBRARIES_STORE, libraryId);
  registry.delete(libraryId);
}
