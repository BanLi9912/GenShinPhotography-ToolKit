/**
 * M3 文件夹树左侧浮层（2026-10-17 用户需求）：原先挤在「高级筛选」浮层里的文件夹树
 * 整段迁出来，改成贴左缘的自动浮层。
 *
 * 弹出：指针贴在左侧细长条（EDGE_STRIP_PX）内**静止** DWELL_MS；这段时间里不能有鼠标
 * 操作——移动超过 STILL_TOLERANCE_PX、滚轮、按下、按键都会把计时清零。
 * 收起：指针离开浮层范围（LEAVE_GRACE_MS 宽限，够从边缘斜着挪进来）、在浮层外点击 /
 * 滚动、按 Esc、焦点移出浮层。收起后工具栏上的文件夹 chip（SearchBar）仍显示当前限定，
 * 点它可再次打开本浮层。
 *
 * 树的口径与原「高级筛选 → 文件夹」逐条一致：`items[].relPath` 建树（useMemo）、
 * 每行「目录名 ×N」（N = 该目录递归文件数）、单选 `folderScope`（再点同目录取消）、
 * 首行「全部」、默认折叠、行首三角展开。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { LibraryIndexItem } from "../index/indexFile";
import { splitActionState } from "../index/splitFolder";
import { useLibraryStore } from "../store";
import { VisionWidget } from "./VisionWidget";
import { useVisionSummary } from "./useVisionSummary";

const SIDEBAR_PIN_KEY = "ystk-lib-sidebar-pinned";

function loadPinned(): boolean {
  try {
    return localStorage.getItem(SIDEBAR_PIN_KEY) === "1";
  } catch {
    return false;
  }
}

function savePinned(v: boolean): void {
  try {
    localStorage.setItem(SIDEBAR_PIN_KEY, v ? "1" : "0");
  } catch {
    /* 静默忽略 */
  }
}

/** 贴边触发条的宽度（px）：左侧这么窄的一条竖带才算「贴边」。
 *  12 → 24 → 20px（2026-10-17 用户两次要求），20px = `.lib-page` 的 16px 内边距 + 内容最左 4px */
const EDGE_STRIP_PX = 20;
/** 静止时长（ms）：期间任何滚动 / 移动都会把计时清零。1000 → 600 → 300ms（2026-10-17 用户
 *  三次试用后的口径）；进度动画时长由本常量内联注入，不再在 CSS 里另写一份 */
const DWELL_MS = 300;
/** 静止容差（px）：手抖 1–3px 不算移动，超过即重新计时 */
const STILL_TOLERANCE_PX = 3;
/** 指针离开浮层后的宽限（ms）：够斜着退回浮层，又不至于赖着不收 */
const LEAVE_GRACE_MS = 260;
/** 收起动画时长（ms）：与玻璃浮层惯例一致，播完再卸载 */
const LEAVE_ANIM_MS = 200;
/** 收起后的静默期（ms）：避免「点关闭 / 刚走开 → 仍贴边 → 0.3 秒后又弹」 */
const REOPEN_COOLDOWN_MS = 700;

interface FolderNode {
  name: string;
  path: string;
  count: number;
  children: FolderNode[];
}

function buildFolderTree(items: LibraryIndexItem[]): FolderNode[] {
  const roots: FolderNode[] = [];
  const map = new Map<string, FolderNode>();
  for (const item of items) {
    const parts = item.relPath.split("/");
    parts.pop(); // 末段是文件名
    let path = "";
    for (const part of parts) {
      path = path ? `${path}/${part}` : part;
      let node = map.get(path);
      if (!node) {
        node = { name: part, path, count: 0, children: [] };
        map.set(path, node);
        if (path === part) {
          roots.push(node);
        } else {
          map.get(path.slice(0, path.lastIndexOf("/")))?.children.push(node);
        }
      }
      node.count += 1;
    }
  }
  return roots;
}

function FolderNodeRow({
  node,
  depth,
  expandedSet,
  folderScope,
  onTogglePath,
  onSelect,
}: {
  node: FolderNode;
  depth: number;
  expandedSet: Set<string>;
  folderScope: string | null;
  onTogglePath: (path: string) => void;
  onSelect: (path: string) => void;
}) {
  const hasChildren = node.children.length > 0;
  const isExpanded = expandedSet.has(node.path);
  return (
    <>
      <div
        className="lib-folderdrawer__row"
        style={{ paddingLeft: depth * 14 }}
      >
        {hasChildren ? (
          <button
            type="button"
            className={"lib-folderdrawer__caret" + (isExpanded ? " is-open" : "")}
            aria-label={isExpanded ? "折叠" : "展开"}
            onClick={() => onTogglePath(node.path)}
          >
            <svg
              width="12"
              height="12"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <polyline points="9 6 15 12 9 18" />
            </svg>
          </button>
        ) : (
          <span className="lib-folderdrawer__caret lib-folderdrawer__caret--empty" />
        )}
        <button
          type="button"
          className={
            "lib-folderdrawer__name" +
            (folderScope === node.path ? " is-active" : "")
          }
          title={node.path}
          onClick={() => onSelect(node.path)}
        >
          <svg
            className="lib-folderdrawer__row-icon"
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M3 7a2 2 0 0 1 2-2h3.6a2 2 0 0 1 1.6.8l.9 1.2H19a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
          </svg>
          <span className="lib-folderdrawer__row-label">{node.name}</span>
          <span className="lib-folderdrawer__row-count">{node.count}</span>
        </button>
      </div>
      {isExpanded &&
        node.children.map((child) => (
          <FolderNodeRow
            key={child.path}
            node={child}
            depth={depth + 1}
            expandedSet={expandedSet}
            folderScope={folderScope}
            onTogglePath={onTogglePath}
            onSelect={onSelect}
          />
        ))}
    </>
  );
}

export function FolderDrawer() {
  const open = useLibraryStore((s) => s.folderDrawerOpen);
  const setOpen = useLibraryStore((s) => s.setFolderDrawerOpen);
  const sidebarTab = useLibraryStore((s) => s.sidebarTab);
  const setSidebarTab = useLibraryStore((s) => s.setSidebarTab);
  const items = useLibraryStore((s) => s.items);
  const folderScope = useLibraryStore((s) => s.folderScope);
  const setFolderScope = useLibraryStore((s) => s.setFolderScope);
  const scanRunning = useLibraryStore((s) => s.scan.running);
  const splittingTarget = useLibraryStore((s) => s.splittingTarget);
  const splitFolderToLibrary = useLibraryStore((s) => s.splitFolderToLibrary);
  const sharing = useLibraryStore((s) => s.sharing);
  const exportSharePackage = useLibraryStore((s) => s.exportSharePackage);
  /** 别的浮层开着时不自动弹出（免得两层玻璃叠一起，或盖住设置 / 详情） */
  const blocked = useLibraryStore(
    (s) => s.filterOpen || s.settingsOpen || s.detailId != null,
  );
  const visionSummary = useVisionSummary();
  const [pinned, setPinned] = useState(loadPinned);
  const stayOpen =
    pinned || (sidebarTab === "vision" && visionSummary.needsConfirm);

  const togglePinned = () => {
    setPinned((prev) => {
      const next = !prev;
      savePinned(next);
      return next;
    });
  };

  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [arming, setArming] = useState(false);
  /** 每次（重新）开始计时递增：当成进度条的 key，逼它重挂载、动画从 0 重来 */
  const [armNonce, setArmNonce] = useState(0);
  const [mounted, setMounted] = useState(open);
  const [leaving, setLeaving] = useState(false);

  const gripRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  /** 触发条范围取自本模块自己的滚动容器（.lib-page），不硬编码顶栏高度 */
  const hostRef = useRef<Element | null>(null);
  const dwellTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const unmountTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const anchorRef = useRef<{ x: number; y: number } | null>(null);
  const armingRef = useRef(false);
  /** 本次展开是否由用户主动点开（键盘/点击）：是则把焦点移进浮层，纯悬停弹出不动焦点 */
  const openedByUserRef = useRef(false);
  /**
   * 最近一次交互是否来自鼠标（true）。收起时只给**键盘用户**把焦点还回抓手——
   * 鼠标用户点完就还焦点的话，抓手会亮起焦点环（2026-11-19 用户反馈「点一下左侧文件数
   * 按钮冒出个选中框」）；CSS 侧已把环改成 4px 胶囊的细描边，这里再掐掉「根本不该有」。
   */
  const pointerInputRef = useRef(false);
  /** 静默期截止时间（performance.now 口径） */
  const readyAtRef = useRef(0);
  /** 是否已经展开过一次：首次挂载不进静默期（页面刚打开就该能贴边弹出） */
  const everOpenedRef = useRef(false);

  const tree = useMemo(() => buildFolderTree(items), [items]);

  /** 底部「拆分为独立图库…」的可见/禁用口径（纯函数在 splitFolder.ts，可单测） */
  const splitAction = splitActionState({
    folderScope,
    treeEmpty: tree.length === 0,
    scanRunning,
    splitting: splittingTarget != null,
  });

  /** 计时态只在真变化时写 state：指针在页面里频繁移动，不要每帧重渲染
   *  （进度动画的 key 只在真正重新计时的那些事件上递增） */
  const markArming = useCallback((value: boolean) => {
    if (armingRef.current === value) return;
    armingRef.current = value;
    setArming(value);
  }, []);

  const cancelDwell = useCallback(() => {
    if (dwellTimer.current) {
      clearTimeout(dwellTimer.current);
      dwellTimer.current = null;
    }
    // 计时一停，静止基准点就作废：留着旧点的话，指针回到原位（≤3px 容差内）永远
    // 重新计不了时，浮层也就再也弹不出来（收起后回到原处最容易踩到）
    anchorRef.current = null;
    markArming(false);
  }, [markArming]);

  const cancelLeave = useCallback(() => {
    if (leaveTimer.current) {
      clearTimeout(leaveTimer.current);
      leaveTimer.current = null;
    }
  }, []);

  /** 开始 / 续上「静止计时」（已展开、被别的浮层挡着、静默期内都不计） */
  const scheduleDwell = useCallback(() => {
    if (open || blocked) {
      cancelDwell();
      return;
    }
    if (performance.now() < readyAtRef.current) {
      // 静默期内不重新计时，顺手把计时态清干净（防「看着还在跑」的残留）
      cancelDwell();
      return;
    }
    if (dwellTimer.current) clearTimeout(dwellTimer.current);
    markArming(true);
    // 计时重来 → 进度动画也重来：只重置 JS 定时器的话，CSS 动画会自己跑满并停在
    // 100%（forwards），出现「条已顶满但浮层不弹」的假进度
    setArmNonce((n) => n + 1);
    dwellTimer.current = setTimeout(() => {
      dwellTimer.current = null;
      markArming(false);
      // 悬停自动展开默认进入「文件夹」标签页
      setOpen(true, "folders");
    }, DWELL_MS);
  }, [open, blocked, cancelDwell, markArming, setOpen]);

  /** 收起（Esc / 点别处 / 滚别处 / 指针离开）：焦点在浮层里的话先还给抓手，免得掉到 body */
  const close = useCallback(() => {
    cancelDwell();
    cancelLeave();
    const panel = panelRef.current;
    // 只在键盘交互后把焦点还给抓手（焦点不能落到 body）；鼠标收起就让它自然消失
    if (panel && panel.contains(document.activeElement) && !pointerInputRef.current) {
      gripRef.current?.focus({ preventScroll: true });
    }
    setOpen(false);
  }, [cancelDwell, cancelLeave, setOpen]);

  // 全局指针 / 滚轮 / 滚动 / 按键监听：贴边静置计时 + 各种收起判定。
  // 不能只挂在触发条 DOM 上——左缘那一条在应用壳的左侧热区（56px，z-index 19）下面，
  // 自己收不到指针事件；监听挂 window 上等于覆盖整页，也无须拦事件。
  useEffect(() => {
    const hostRect = () => {
      const host = hostRef.current ?? gripRef.current?.closest(".lib-page") ?? null;
      hostRef.current = host;
      return host ? host.getBoundingClientRect() : null;
    };
    const inStrip = (clientX: number, clientY: number) => {
      if (clientX > EDGE_STRIP_PX) return false; // 快路径：绝大多数移动事件在这里就走
      const rect = hostRect();
      if (!rect) return false;
      return clientY >= rect.top && clientY <= rect.bottom;
    };

    const onMove = (e: PointerEvent) => {
      if (e.pointerType && e.pointerType !== "mouse") return;
      if (open) {
        if (stayOpen) {
          cancelLeave();
          return;
        }
        // 已展开：用矩形判断在不在浮层范围内。不用 pointerleave——指针可能正停在浮层
        // 左缘的抓手上（抓手不在浮层 DOM 里），从那里直接甩出去不会触发浮层的 leave。
        const panel = panelRef.current;
        if (!panel) return;
        const rect = panel.getBoundingClientRect();
        const inside =
          e.clientX >= rect.left &&
          e.clientX <= rect.right &&
          e.clientY >= rect.top &&
          e.clientY <= rect.bottom;
        if (inside) {
          cancelLeave();
        } else if (!leaveTimer.current) {
          leaveTimer.current = setTimeout(() => {
            leaveTimer.current = null;
            close();
          }, LEAVE_GRACE_MS);
        }
        return;
      }
      if (!inStrip(e.clientX, e.clientY)) {
        cancelDwell(); // 连带清掉静止基准点
        return;
      }
      const anchor = anchorRef.current;
      if (!anchor) {
        anchorRef.current = { x: e.clientX, y: e.clientY };
        scheduleDwell();
        return;
      }
      // 动了就重新计时（用户口径：这段静止时间里不能有移动）
      if (
        Math.abs(e.clientX - anchor.x) > STILL_TOLERANCE_PX ||
        Math.abs(e.clientY - anchor.y) > STILL_TOLERANCE_PX
      ) {
        anchorRef.current = { x: e.clientX, y: e.clientY };
        scheduleDwell();
      }
    };

    const onWheel = (e: WheelEvent) => {
      // 浮层内部的滚动（树太长）不算「别的操作」，别把它当成收起信号
      if (panelRef.current?.contains(e.target as Node)) return;
      if (open) {
        if (!stayOpen) close();
        return;
      }
      // 贴边滚动：计时清零（滚完还停在条内就从这一刻重新数 DWELL_MS）
      if (inStrip(e.clientX, e.clientY)) {
        anchorRef.current = { x: e.clientX, y: e.clientY };
        scheduleDwell();
      } else {
        cancelDwell();
      }
    };

    const onScroll = (e: Event) => {
      if (panelRef.current?.contains(e.target as Node)) return;
      if (open) {
        if (!stayOpen) close();
      } else cancelDwell();
    };

    const onDown = (e: PointerEvent) => {
      pointerInputRef.current = true;
      cancelDwell(); // 按下即重新计时（连带清掉静止基准点）
      if (!open || stayOpen) return;
      const target = e.target as Node | null;
      if (!target) return;
      const targetEl = target instanceof Element ? target : target.parentElement;
      if (
        panelRef.current?.contains(target) ||
        gripRef.current?.contains(target) ||
        targetEl?.closest(".lib-cell__menu") ||
        targetEl?.closest(".lib-sidebar__mini-status")
      ) {
        return;
      }
      close();
    };

    const onKey = (e: KeyboardEvent) => {
      pointerInputRef.current = false;
      if (e.key === "Escape" && open && !pinned) {
        e.stopPropagation();
        close();
        return;
      }
      if (!open) cancelDwell(); // 打字等按键同样算「有操作」
    };

    const onWindowBlur = () => {
      if (open) {
        if (!stayOpen) close();
      } else cancelDwell();
    };

    window.addEventListener("pointermove", onMove);
    // 捕获阶段：先于页面里的点击处理（点浮层外要立刻收，不等页面自己的逻辑）
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("wheel", onWheel, { passive: true });
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", onWindowBlur);
    document.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("wheel", onWheel);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", onWindowBlur);
      document.removeEventListener("scroll", onScroll, true);
    };
  }, [open, stayOpen, pinned, cancelDwell, cancelLeave, scheduleDwell, close]);

  // 进出场编排（口径同 FilterBar / BatchPanel：进入立即挂载，退出播完收回动画再卸载）
  useEffect(() => {
    if (open) {
      if (unmountTimer.current) {
        clearTimeout(unmountTimer.current);
        unmountTimer.current = null;
      }
      setMounted(true);
      setLeaving(false);
      return;
    }
    if (!mounted) return;
    setLeaving(true);
    unmountTimer.current = setTimeout(() => {
      unmountTimer.current = null;
      setLeaving(false);
      setMounted(false);
    }, LEAVE_ANIM_MS);
    return () => {
      if (unmountTimer.current) {
        clearTimeout(unmountTimer.current);
        unmountTimer.current = null;
      }
    };
  }, [open, mounted]);

  // 每次**收起**进入静默期，避免「刚收起就原地又弹」；首次挂载不算收起
  useEffect(() => {
    if (open) {
      everOpenedRef.current = true;
      return;
    }
    if (!everOpenedRef.current) return;
    readyAtRef.current = performance.now() + REOPEN_COOLDOWN_MS;
  }, [open]);

  // 用户主动点开时把焦点移进浮层（纯悬停弹出不动焦点，否则会打断用户当前操作）
  useEffect(() => {
    if (!open || !mounted) return;
    if (!openedByUserRef.current) return;
    openedByUserRef.current = false;
    panelRef.current?.focus({ preventScroll: true });
  }, [open, mounted]);

  // 组件卸载时清掉所有在途计时器
  useEffect(
    () => () => {
      if (dwellTimer.current) clearTimeout(dwellTimer.current);
      if (leaveTimer.current) clearTimeout(leaveTimer.current);
      if (unmountTimer.current) clearTimeout(unmountTimer.current);
    },
    [],
  );

  const toggleExpanded = (path: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });

  const pickScope = (path: string | null) =>
    setFolderScope(path !== null && folderScope === path ? null : path);

  /**
   * 拆分入口：先收起浮层再弹公共确认框（确认期间浮层不该开着，移开鼠标也不该把它关掉），
   * 快照/计数/复核/写入全部由 store.splitFolderToLibrary 负责——本层只传目标目录。
   */
  const onSplit = () => {
    if (folderScope == null || splitAction.disabled) return;
    const target = folderScope;
    close();
    void splitFolderToLibrary(target);
  };

  /** 导出分享包：当前文件夹（「全部」= 整个图库）。另存为对话框要紧跟这次点击，
   *  所以同步调 store（它在打开对话框之前不做任何 await） */
  const exportDisabled =
    items.length === 0 || scanRunning || sharing != null || splittingTarget != null;
  const exportHint = scanRunning
    ? "扫描完成后可导出"
    : sharing === "export"
      ? "正在导出分享包…"
      : sharing === "import"
        ? "正在导入分享包…"
        : splittingTarget != null
          ? "正在生成独立图库…"
          : "";
  const onExport = () => {
    if (exportDisabled) return;
    const target = folderScope;
    close();
    void exportSharePackage(target);
  };
  const exportButton = (
    <button
      type="button"
      className="lib-folderdrawer__split"
      disabled={exportDisabled}
      title={
        exportHint ||
        (folderScope != null
          ? `把「${folderScope}」及其子目录导出为分享包（不含缩略图和私人备注）`
          : "把整个图库导出为分享包（不含缩略图和私人备注）")
      }
      onClick={onExport}
    >
      导出分享包…
    </button>
  );

  return (
    <>
      {/* 贴边抓手：左缘细条上的可见提示（悬停变亮、计时进度向上填充），
          也是键盘用户与纯点击用户的开入口；侧栏展开期间让位 */}
      <button
        ref={gripRef}
        type="button"
        className={
          "lib-folderdrawer__grip" +
          (arming ? " is-arming" : "") +
          (open ? " is-open" : "") +
          (folderScope != null ? " is-active" : "") +
          (visionSummary.isBusy ? " is-busy" : "")
        }
        title={
          folderScope != null
            ? `图库侧栏 · 已选文件夹：${folderScope}（点击或贴左缘静止 ${DWELL_MS / 1000} 秒打开）`
            : `图库侧栏（文件夹 / 识图状态）：贴左缘静止 ${DWELL_MS / 1000} 秒弹出，或直接点击`
        }
        aria-label="打开图库侧栏"
        aria-expanded={open}
        aria-controls="lib-folderdrawer"
        onClick={() => {
          openedByUserRef.current = true;
          setOpen(!open, "folders");
        }}
      >
        <span className="lib-folderdrawer__grip-track" aria-hidden="true">
          <span
            key={armNonce}
            className="lib-folderdrawer__grip-fill"
            style={{ animationDuration: `${DWELL_MS}ms` }}
          />
        </span>
      </button>

      {/* 收起态左下角实时任务微胶囊：有扫描/分析/识图运行、待确认或失败时显露，点击直达「任务与识图」页签 */}
      {!open && visionSummary.showMiniPill && (
        <button
          type="button"
          className="lib-sidebar__mini-status"
          title="点击展开侧栏查看识图与任务详情"
          onClick={() => {
            openedByUserRef.current = true;
            setOpen(true, "vision");
          }}
        >
          <span className={"lib-vw__dot" + visionSummary.dotCls} aria-hidden="true" />
          <span className="lib-sidebar__mini-text">{visionSummary.shortText}</span>
          {visionSummary.isBusy && (
            <span className="lib-sidebar__mini-bar" aria-hidden="true">
              <span style={{ width: `${visionSummary.pct}%` }} />
            </span>
          )}
        </button>
      )}

      {mounted && (
        <aside
          id="lib-folderdrawer"
          ref={panelRef}
          tabIndex={-1}
          role="region"
          aria-label="图库侧栏"
          className={
            "lib-folderdrawer lib-sidebar" +
            (leaving ? " is-leaving" : "") +
            (pinned ? " is-pinned" : "")
          }
          onBlur={(e) => {
            if (stayOpen) return;
            const next = e.relatedTarget as Node | null;
            if (
              next &&
              !e.currentTarget.contains(next) &&
              !(next instanceof Element && next.closest(".lib-cell__menu"))
            ) {
              close();
            }
          }}
        >
          {/* 左侧纵置图标轨（Obsidian Prism / Appearance 抽屉风格） */}
          <nav className="lib-sidebar__rail" aria-label="侧栏视图切换">
            <div className="lib-sidebar__rail-group">
              <button
                type="button"
                className={
                  "lib-sidebar__rail-btn" +
                  (sidebarTab === "folders" ? " is-active" : "")
                }
                aria-label="文件夹"
                aria-pressed={sidebarTab === "folders"}
                title="文件夹"
                onClick={() => setSidebarTab("folders")}
              >
                <svg
                  width="18"
                  height="18"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.9"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M3 7a2 2 0 0 1 2-2h3.8a2 2 0 0 1 1.6.8l1 1.2H19a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                </svg>
                {folderScope != null && (
                  <span className="lib-sidebar__rail-dot is-accent" aria-hidden="true" />
                )}
              </button>
              <button
                type="button"
                className={
                  "lib-sidebar__rail-btn" +
                  (sidebarTab === "vision" ? " is-active" : "")
                }
                aria-label="任务与识图"
                aria-pressed={sidebarTab === "vision"}
                title={`任务与识图 · ${visionSummary.shortText}`}
                onClick={() => setSidebarTab("vision")}
              >
                <svg
                  width="18"
                  height="18"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.9"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M12 3l1.9 4.6L18.5 9.5l-4.6 1.9L12 16l-1.9-4.6L5.5 9.5l4.6-1.9L12 3z" />
                  <path d="M19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9L19 15z" />
                </svg>
                {visionSummary.dotCls !== "" && (
                  <span
                    className={"lib-sidebar__rail-dot" + visionSummary.dotCls}
                    aria-hidden="true"
                  />
                )}
              </button>
            </div>
            <div className="lib-sidebar__rail-bottom">
              <button
                type="button"
                className={
                  "lib-sidebar__rail-btn lib-sidebar__rail-btn--util" +
                  (pinned ? " is-pinned" : "")
                }
                aria-label={pinned ? "取消固定侧栏" : "固定侧栏"}
                aria-pressed={pinned}
                title={pinned ? "已固定（移开鼠标不会收起）" : "固定侧栏"}
                onClick={togglePinned}
              >
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.9"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M12 17v5" />
                  <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16h14v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1z" />
                </svg>
              </button>
            </div>
          </nav>

          {/* 右侧主内容区：顶部标题 + M3 Expressive 独立圆角分组卡 */}
          <div className="lib-sidebar__main">
            <header className="lib-sidebar__head">
              <div className="lib-sidebar__head-copy">
                <h2 className="lib-sidebar__title">
                  {sidebarTab === "folders" ? "文件夹" : "任务与识图"}
                </h2>
                <span className="lib-sidebar__sub">
                  {sidebarTab === "folders"
                    ? folderScope
                      ? `已限定 · ${folderScope}`
                      : `共 ${items.length} 张图片`
                    : `本轮费用 ¥${visionSummary.costAmount}`}
                </span>
              </div>
            </header>

            {sidebarTab === "folders" ? (
              <div className="lib-sidebar__content">
                <section className="lib-m3-card lib-sidebar__tree-card">
                  <div className="lib-m3-card__head">
                    <span className="lib-m3-card__title">目录结构</span>
                    <span className="lib-m3-badge">{tree.length} 组</span>
                  </div>
                  <div className="lib-folderdrawer__body">
                    <div className="lib-folderdrawer__row">
                      <span className="lib-folderdrawer__caret lib-folderdrawer__caret--empty" />
                      <button
                        type="button"
                        className={
                          "lib-folderdrawer__name" +
                          (folderScope === null ? " is-active" : "")
                        }
                        onClick={() => setFolderScope(null)}
                      >
                        <svg
                          className="lib-folderdrawer__row-icon"
                          width="14"
                          height="14"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.8"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          aria-hidden="true"
                        >
                          <rect x="3" y="3" width="7" height="7" rx="1.5" />
                          <rect x="14" y="3" width="7" height="7" rx="1.5" />
                          <rect x="3" y="14" width="7" height="7" rx="1.5" />
                          <rect x="14" y="14" width="7" height="7" rx="1.5" />
                        </svg>
                        <span className="lib-folderdrawer__row-label">全部图片</span>
                        <span className="lib-folderdrawer__row-count">{items.length}</span>
                      </button>
                    </div>
                    {tree.map((node) => (
                      <FolderNodeRow
                        key={node.path}
                        node={node}
                        depth={0}
                        expandedSet={expanded}
                        folderScope={folderScope}
                        onTogglePath={toggleExpanded}
                        onSelect={pickScope}
                      />
                    ))}
                    {tree.length === 0 && (
                      <p className="lib-folderdrawer__empty">
                        这个图库还没有子文件夹（图片都在根目录）
                      </p>
                    )}
                  </div>
                </section>

                <footer className="lib-sidebar__actions-bar">
                  <div className="lib-folderdrawer__actions">
                    {folderScope != null && (
                      <button
                        type="button"
                        className="lib-folderdrawer__clear"
                        onClick={() => setFolderScope(null)}
                      >
                        清除筛选
                      </button>
                    )}
                    {folderScope != null && splitAction.visible && (
                      <button
                        type="button"
                        className="lib-folderdrawer__split"
                        disabled={splitAction.disabled}
                        title={
                          splitAction.disabled
                            ? splitAction.hint
                            : `把「${folderScope}」及其子目录生成独立图库索引（不动原图）`
                        }
                        onClick={onSplit}
                      >
                        拆分为独立图库…
                      </button>
                    )}
                    {exportButton}
                  </div>
                  {folderScope != null && splitAction.hint !== "" && (
                    <p className="lib-folderdrawer__hint">{splitAction.hint}</p>
                  )}
                </footer>
              </div>
            ) : (
              <div className="lib-sidebar__content lib-sidebar__content--vision">
                <VisionWidget embedded />
              </div>
            )}
          </div>
        </aside>
      )}
    </>
  );
}
