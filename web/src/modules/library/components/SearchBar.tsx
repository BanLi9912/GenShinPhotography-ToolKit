/**
 * 工具栏「找图」组：搜索框 + 标星 + 筛选。
 *
 * 搜索框是整条工具栏的主体，跟搜索范围有关的东西都收在框里：左边是当前文件夹限定
 * （文件夹树在左侧浮层，见 FolderDrawer；点 chip 可再打开）和以图搜图的缩略图，右边是
 * 温度。温度只对部分条件起作用（见 tempActive），不起作用时不显示。
 * 输入 150ms 防抖，带补全下拉（历史 + tag 语料）。
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { toast } from "../../../ui/toast";
import { extractImageQueryFeatures } from "../search/imageQuery";
import type { ColorFilter } from "../search/rank";
import { getSuggestions, pushHistory } from "../search/suggest";
import { useLibraryStore } from "../store";
import { ToolbarPopover } from "./ToolbarPopover";

/** 文件夹 chip 的图标（stroke 风格内联 SVG，不引图标库） */
function FolderIcon() {
  return (
    <svg
      width="12"
      height="12"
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
  );
}

const TEMP_LABEL = ["精准", "精准", "平衡", "平衡", "联想", "联想"];
/** 三个档名各自对应的温度（点档名直接跳过去；3 是默认值） */
const TEMP_STOPS = [
  { value: 0, label: "精准" },
  { value: 3, label: "平衡" },
  { value: 5, label: "联想" },
];

function colorCount(filter: ColorFilter | null): number {
  if (!filter) return 0;
  return filter.row.colors.length + filter.hi.colors.length + filter.lo.colors.length;
}

export function SearchBar({
  tempOpen,
  onTempOpenChange,
}: {
  tempOpen: boolean;
  onTempOpenChange: (open: boolean) => void;
}) {
  const items = useLibraryStore((s) => s.items);
  const searchQuery = useLibraryStore((s) => s.searchQuery);
  const setSearchQuery = useLibraryStore((s) => s.setSearchQuery);
  const imageQuery = useLibraryStore((s) => s.imageQuery);
  const clearImageQuery = useLibraryStore((s) => s.clearImageQuery);
  const temperature = useLibraryStore((s) => s.temperature);
  const setTemperature = useLibraryStore((s) => s.setTemperature);
  const filterOpen = useLibraryStore((s) => s.filterOpen);
  const setFilterOpen = useLibraryStore((s) => s.setFilterOpen);
  /** 当前文件夹限定（文件夹树已迁到左侧浮层；收起后靠 chip 显示 + 清除） */
  const folderScope = useLibraryStore((s) => s.folderScope);
  const setFolderScope = useLibraryStore((s) => s.setFolderScope);
  const folderDrawerOpen = useLibraryStore((s) => s.folderDrawerOpen);
  const setFolderDrawerOpen = useLibraryStore((s) => s.setFolderDrawerOpen);
  const setSearchFocused = useLibraryStore((s) => s.setSearchFocused);
  const starredOnly = useLibraryStore((s) => s.starredOnly);
  const setStarredOnly = useLibraryStore((s) => s.setStarredOnly);
  /** 筛选面板里生效的条件数（面板收起后靠它提示还有条件；文件夹与标星另有显示） */
  const filterCount = useLibraryStore(
    (s) =>
      s.activeTags.length +
      s.toneFilter.length +
      s.warmthFilter.length +
      s.shotFilter.length +
      s.angleFilter.length +
      s.compositionFilter.length +
      s.aspectFilter.length +
      s.characterFilter.length +
      s.copyrightFilter.length +
      colorCount(s.colorFilter),
  );
  /** 温度此刻是否影响结果：文本 / 以图搜图 / 视觉逼近 / 标签 / 冷暖 / 取色（口径见 design.md §7.12） */
  const tempActive = useLibraryStore(
    (s) =>
      s.searchQuery.trim() !== "" ||
      s.imageQuery != null ||
      s.refinePositiveIds.length > 0 ||
      s.refineNegativeIds.length > 0 ||
      s.activeTags.length > 0 ||
      s.warmthFilter.length > 0 ||
      colorCount(s.colorFilter) > 0,
  );
  const [text, setText] = useState(searchQuery);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const tempRef = useRef<HTMLButtonElement | null>(null);
  /** 补全下拉定位基准（portal 挂 body，脱离工具栏 Backdrop Root，磨砂才对页面生效） */
  const fieldRef = useRef<HTMLDivElement | null>(null);
  const suggestRef = useRef<HTMLUListElement | null>(null);
  const [rect, setRect] = useState<DOMRect | null>(null);
  const lastSentRef = useRef(searchQuery);
  /** 下拉进场/收回动画：进入立即挂载（下拉），退出先播收回动画再卸载 */
  const [suggestMounted, setSuggestMounted] = useState(false);
  const [suggestLeaving, setSuggestLeaving] = useState(false);
  const suggestLeaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 150ms 防抖写 store（Enter/点选走 commit 立即提交）
  // 〔2026-09-24 以图搜图〕粘贴图片时 store 会清空 searchQuery，但本 effect 的定时器
  // 可能还挂着「粘贴前刚敲的文本」——150ms 内粘贴会把它写回 store（输入框里残留旧文本，
  // 与图片态并存）。图片态下不许再写文本；搜索框跟随清空走下方 store→输入框同步 effect。
  useEffect(() => {
    const timer = setTimeout(() => {
      if (useLibraryStore.getState().imageQuery) return;
      lastSentRef.current = text;
      setSearchQuery(text);
    }, 150);
    return () => clearTimeout(timer);
  }, [text, setSearchQuery]);

  // store 被外部清空/复位时同步输入框（区别于防抖发送）
  useEffect(() => {
    if (lastSentRef.current === searchQuery) return;
    lastSentRef.current = searchQuery;
    setText(searchQuery);
  }, [searchQuery]);

  const suggestions = useMemo(() => getSuggestions(text, items), [text, items]);
  const showSuggest = open && suggestions.length > 0;

  // 下拉进出场编排（口径同 FilterBar：进入立即挂载，退出播完收回动画再卸载）
  useEffect(() => {
    if (showSuggest) {
      if (suggestLeaveTimer.current) {
        clearTimeout(suggestLeaveTimer.current);
        suggestLeaveTimer.current = null;
      }
      setSuggestMounted(true);
      setSuggestLeaving(false);
      return;
    }
    if (!suggestMounted) return;
    setSuggestLeaving(true);
    suggestLeaveTimer.current = setTimeout(() => {
      suggestLeaveTimer.current = null;
      setSuggestMounted(false);
      setSuggestLeaving(false);
    }, 200);
    return () => {
      if (suggestLeaveTimer.current) {
        clearTimeout(suggestLeaveTimer.current);
        suggestLeaveTimer.current = null;
      }
    };
  }, [showSuggest, suggestMounted]);

  // 下拉打开/输入变化时测量输入框视口位置（portal 固定定位用）。
  // 工具栏 fit-content 会随字体加载/内容变化晚到重排，故 rAF + 250ms 定时 + 字体就绪三重重测
  // （位置无变化时保持同一 rect 引用，避免无谓重渲染）
  useLayoutEffect(() => {
    if (!open || suggestions.length === 0) return;
    const measure = () => {
      const el = fieldRef.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      setRect((prev) =>
        prev &&
        Math.abs(prev.left - r.left) < 1 &&
        Math.abs(prev.top - r.top) < 1 &&
        Math.abs(prev.width - r.width) < 1
          ? prev
          : r,
      );
    };
    measure();
    const raf = requestAnimationFrame(measure);
    const interval = window.setInterval(measure, 250);
    document.fonts?.ready.then(measure).catch(() => {});
    window.addEventListener("resize", measure);
    document.addEventListener("scroll", measure, true);
    return () => {
      cancelAnimationFrame(raf);
      clearInterval(interval);
      window.removeEventListener("resize", measure);
      document.removeEventListener("scroll", measure, true);
    };
  }, [open, suggestions.length, text]);

  // 点击外部关闭补全（下拉经 portal 挂 body，须同时排除下拉自身）
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (wrapRef.current?.contains(target)) return;
      if (suggestRef.current?.contains(target)) return;
      setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, []);

  /** 提交搜索：立即写 store + 历史（空串不入） */
  const commit = (value: string) => {
    const trimmed = value.trim();
    lastSentRef.current = trimmed;
    setText(trimmed);
    setSearchQuery(trimmed);
    pushHistory(trimmed);
    setOpen(false);
  };

  // 条件清空后温度按钮会消失，开着的浮层跟着关（否则工具栏会一直以为有浮层开着）
  useEffect(() => {
    if (tempOpen && !tempActive) onTempOpenChange(false);
  }, [tempOpen, tempActive, onTempOpenChange]);

  return (
    <div className="lib-search" ref={wrapRef}>
      <div className="lib-search__field" ref={fieldRef}>
        {/* label：点放大镜也聚焦输入框 */}
        <label className="lib-search__icon" htmlFor="lib-search-input">
          <svg
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <circle cx="11" cy="11" r="6.5" />
            <path d="M16 16l4.5 4.5" />
          </svg>
        </label>
        {folderScope != null && (
          /* 浮层收起后仍能一眼看到「只在某个目录里找」，点开可回浮层换目录 */
          <span className="lib-search__folder-chip">
            <button
              type="button"
              className="lib-search__folder-chip-open"
              title={`文件夹筛选：${folderScope}（点开文件夹浮层）`}
              aria-expanded={folderDrawerOpen}
              onClick={() => setFolderDrawerOpen(!folderDrawerOpen)}
            >
              <FolderIcon />
              <span>{folderScope.split("/").pop()}</span>
            </button>
            <button
              type="button"
              className="lib-search__folder-chip-clear"
              aria-label="清除文件夹筛选"
              title="清除文件夹筛选"
              onClick={() => setFolderScope(null)}
            >
              ×
            </button>
          </span>
        )}
        {imageQuery && (
          <span className="lib-search__img-chip" title="以图搜图中：点击 × 退出">
            <img src={imageQuery.url} alt="搜索用图片" draggable={false} />
          </span>
        )}
        <input
          id="lib-search-input"
          className="lib-search__input"
          type="text"
          value={text}
          placeholder={
            imageQuery ? "以图搜图：正在找最相似的图片" : "输入一段描述，或文件名"
          }
          aria-label="搜索"
          aria-expanded={open && suggestions.length > 0}
          aria-activedescendant={
            open && suggestions.length > 0 ? `lib-suggest-${active}` : undefined
          }
          onFocus={() => {
            setOpen(true);
            setSearchFocused(true);
          }}
          onBlur={() => setSearchFocused(false)}
          onPaste={(e) => {
            const imgItem = Array.from(e.clipboardData.items).find((it) =>
              it.type.startsWith("image/"),
            );
            if (!imgItem) return; // 普通文本粘贴走默认行为
            e.preventDefault();
            const file = imgItem.getAsFile();
            if (!file) return;
            void extractImageQueryFeatures(file)
              .then(({ patch, url }) => {
                useLibraryStore.getState().setImageQuery(patch, url);
                // 输入框立即清空：store 的 searchQuery 被清后，防抖 effect 已不会回写文本，
                // 本地 text 必须同步清掉，否则「输入框还显示着字、其实已在图片态」的假态
                setText("");
                setOpen(false);
              })
              .catch((err) => {
                console.warn("[library] 以图搜图特征提取失败", err);
                toast("图片读取失败，请换一张试试");
              });
          }}
          onChange={(e) => {
            setText(e.target.value);
            // 互斥：输入文本即退出图片搜索（清空输入不触发，保留图片态）
            if (e.target.value !== "" && useLibraryStore.getState().imageQuery) {
              clearImageQuery();
            }
            setActive(0);
            setOpen(true);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setActive((a) => Math.min(suggestions.length - 1, a + 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setActive((a) => Math.max(0, a - 1));
            } else if (e.key === "Enter") {
              e.preventDefault();
              const pick =
                open && suggestions.length > 0
                  ? suggestions[Math.min(active, suggestions.length - 1)]
                  : text;
              commit(pick);
            } else if (e.key === "Escape" && open) {
              e.stopPropagation();
              setOpen(false);
            }
          }}
        />
        {text || imageQuery ? (
          <button
            type="button"
            className="lib-search__clear"
            aria-label={imageQuery ? "退出图片搜索" : "清空搜索"}
            onClick={() => {
              if (imageQuery) {
                clearImageQuery();
                return;
              }
              commit("");
            }}
          >
            ×
          </button>
        ) : null}
        {tempActive && (
          <button
            ref={tempRef}
            type="button"
            className={"lib-search__temp" + (tempOpen ? " is-open" : "")}
            aria-label={`搜索温度：${TEMP_LABEL[temperature]}`}
            aria-haspopup="dialog"
            aria-expanded={tempOpen}
            title={`温度 ${temperature} · ${TEMP_LABEL[temperature]}：条件放得多宽`}
            onClick={() => {
              setOpen(false);
              onTempOpenChange(!tempOpen);
            }}
          >
            {TEMP_LABEL[temperature]}
          </button>
        )}
        <ToolbarPopover
          anchorRef={tempRef}
          open={tempOpen && tempActive}
          onClose={() => onTempOpenChange(false)}
          align="end"
          role="dialog"
          label="搜索温度"
          className="lib-temppop"
        >
          <input
            type="range"
            min={0}
            max={5}
            step={1}
            value={temperature}
            aria-label="搜索温度"
            aria-valuetext={`${temperature} · ${TEMP_LABEL[temperature]}`}
            onChange={(e) => setTemperature(Number(e.target.value))}
          />
          <div className="lib-temppop__stops">
            {TEMP_STOPS.map((stop) => (
              <button
                key={stop.value}
                type="button"
                className={TEMP_LABEL[temperature] === stop.label ? "is-active" : undefined}
                onClick={() => setTemperature(stop.value)}
              >
                {stop.label}
              </button>
            ))}
          </div>
        </ToolbarPopover>
        {suggestMounted && rect != null &&
          createPortal(
            <ul
              ref={suggestRef}
              className={
                "lib-search__suggest" + (suggestLeaving ? " is-leaving" : "")
              }
              role="listbox"
              style={{
                top: rect.bottom + 4,
                left: rect.left,
                width: rect.width,
              }}
            >
              {suggestions.map((s, i) => (
                <li
                  key={s}
                  id={`lib-suggest-${i}`}
                  role="option"
                  aria-selected={i === active}
                  className={
                    "lib-search__suggest-item" + (i === active ? " is-active" : "")
                  }
                  onMouseEnter={() => setActive(i)}
                  onClick={() => commit(s)}
                >
                  {s}
                </li>
              ))}
            </ul>,
            document.body,
          )}
      </div>
      <div className="lib-search__filters">
        <button
          type="button"
          className={"lib-toolbar__quiet lib-toolbar__quiet--icon" + (starredOnly ? " is-on" : "")}
          aria-pressed={starredOnly}
          aria-label="筛选标星"
          title="只看标星的图片"
          onClick={() => setStarredOnly(!starredOnly)}
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill={starredOnly ? "currentColor" : "none"}
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M12 3.6l2.6 5.3 5.8.8-4.2 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8-4.2-4.1 5.8-.8z" />
          </svg>
        </button>
        <button
          type="button"
          className={
            "lib-toolbar__quiet" +
            (filterCount > 0 ? " is-on" : "") +
            (filterOpen ? " is-open" : "")
          }
          aria-expanded={filterOpen}
          aria-label={filterCount > 0 ? `筛选，${filterCount} 个条件生效` : "筛选"}
          title="按标签、影调、画幅、镜头和颜色筛选"
          onClick={() => setFilterOpen(!filterOpen)}
        >
          <svg
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <path d="M4 6h16M7 12h10M10 18h4" />
          </svg>
          筛选
          {filterCount > 0 && <span className="lib-toolbar__num">{filterCount}</span>}
        </button>
      </div>
    </div>
  );
}
