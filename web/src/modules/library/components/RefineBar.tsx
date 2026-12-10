/**
 * 检索状态、视觉逼近与搜索链联想悬浮栏（RefineBar）。
 *
 * 视觉与布局（对齐 design.md Spatial UI / Kinetic Typography 双主题体系）：
 * - 与顶部工具栏同级的悬浮磨砂玻璃岛（--bg-elevated + --glass-blur + --shadow-float）；
 * - 顶行集成：命中读数（蓝库名 + 橙等宽数字 + 跨库跳转段）｜ 正样本缩略图组 + 负样本撤销浮层 ｜ 右侧操作；
 * - 下行展示：最多 12 个跨维度差异化联想关键词两段式胶囊，点击直挂镜头筛选或追加搜索词；
 * - 负样本撤销浮层经 createPortal 挂 document.body（遵循 design.md §7.11，避免嵌套 backdrop-filter 失效）；
 * - 常态浏览（无命中摘要、无逼近、无联想词）完全不渲染。
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { getEntry } from "../index/binding";
import type { LibraryIndexItem } from "../index/indexFile";
import type {
  CameraFieldKey,
  RefineKeywordCategory,
  RefineSuggestion,
} from "../search/refine";
import { useLibraryStore, type CrossGroup } from "../store";
import { Thumb } from "./OverviewGrid";

const CATEGORY_LABEL: Record<RefineKeywordCategory, string> = {
  camera: "镜头",
  lighting: "光影",
  mood: "氛围",
  scene: "场景",
  tag: "元素",
};

const CAMERA_FIELD_LABEL: Record<CameraFieldKey, string> = {
  shot: "景别",
  angle: "视角",
  composition: "构图",
};

export interface ActiveCameraFilter {
  fieldKey: CameraFieldKey;
  text: string;
}

function ThumbUpMiniIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M7 10v12" />
      <path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z" />
    </svg>
  );
}

function ThumbDownMiniIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M17 14V2" />
      <path d="M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22a3.13 3.13 0 0 1-3-3.88Z" />
    </svg>
  );
}

function SparkIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 3v4M12 17v4M3 12h4M17 12h4" />
      <path d="m6.34 6.34 2.83 2.83M14.83 14.83l2.83 2.83M17.66 6.34l-2.83 2.83M9.17 14.83l-2.83 2.83" />
    </svg>
  );
}

function ResetIcon() {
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
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </svg>
  );
}

function ChevronIcon({ open }: { open: boolean }) {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{
        transform: open ? "rotate(180deg)" : "rotate(0deg)",
        transition: "transform var(--motion-fast)",
      }}
    >
      <polyline points="6 9 12 15 18 9" />
    </svg>
  );
}

export interface RefineSummary {
  /** 是否在当前库命中数前显示库名（文本/逼近态 true；纯以图搜图 false） */
  showLibraryName: boolean;
  libraryName: string;
  currentCount: number;
  crossGroups: CrossGroup[];
  onJumpCross: (libraryId: string) => void;
}

export interface RefineBarProps {
  summary: RefineSummary | null;
  positives: LibraryIndexItem[];
  negatives: LibraryIndexItem[];
  suggestions: RefineSuggestion[];
  /** 当前已激活的景别/视角/构图筛选：以实心选中胶囊留驻在联想区最前端，再点即取消 */
  activeCameraFilters: ActiveCameraFilter[];
  searchActive: boolean;
  onPickSuggestion: (suggestion: RefineSuggestion) => void;
  onToggleCameraFilter: (fieldKey: CameraFieldKey, text: string) => void;
}

export function RefineBar({
  summary,
  positives,
  negatives,
  suggestions,
  activeCameraFilters,
  searchActive,
  onPickSuggestion,
  onToggleCameraFilter,
}: RefineBarProps) {
  const current = useLibraryStore((s) => s.current);
  const removeRefineId = useLibraryStore((s) => s.removeRefineId);
  const clearRefineNegatives = useLibraryStore((s) => s.clearRefineNegatives);
  const clearRefine = useLibraryStore((s) => s.clearRefine);

  const [negOpen, setNegOpen] = useState(false);
  const [chipsCollapsed, setChipsCollapsed] = useState(false);
  const [negPos, setNegPos] = useState<{ top: number; left: number } | null>(
    null,
  );
  const negBtnRef = useRef<HTMLButtonElement | null>(null);
  const negPopRef = useRef<HTMLDivElement | null>(null);

  const hasRefine = positives.length > 0 || negatives.length > 0;
  const hasActiveCamera = activeCameraFilters.length > 0;
  const hasSuggestions = searchActive && suggestions.length > 0;
  const hasAnyChips = hasActiveCamera || hasSuggestions;
  const showHeaderRow = summary != null || hasRefine;
  const showSuggestRow =
    hasAnyChips && (hasRefine || hasActiveCamera || !showHeaderRow || !chipsCollapsed);
  const showChips = hasRefine || hasActiveCamera || !chipsCollapsed;

  // 负样本全部清空时自动关闭浮层
  useEffect(() => {
    if (negatives.length === 0) setNegOpen(false);
  }, [negatives.length]);

  // 测量负样本撤销浮层锚点（portal 挂 body，避免嵌套 backdrop-filter 导致磨砂失效）
  useLayoutEffect(() => {
    if (!negOpen) return;
    const measure = () => {
      const btn = negBtnRef.current;
      if (!btn) return;
      const r = btn.getBoundingClientRect();
      const popWidth = 280;
      const maxLeft = Math.max(12, window.innerWidth - popWidth - 12);
      setNegPos({
        top: r.bottom + 8,
        left: Math.min(Math.max(12, r.left), maxLeft),
      });
    };
    measure();
    window.addEventListener("resize", measure);
    document.addEventListener("scroll", measure, true);
    return () => {
      window.removeEventListener("resize", measure);
      document.removeEventListener("scroll", measure, true);
    };
  }, [negOpen, negatives.length]);

  // 点击浮层外或按 Esc 关闭负样本撤销浮层
  useEffect(() => {
    if (!negOpen) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (negBtnRef.current?.contains(target)) return;
      if (negPopRef.current?.contains(target)) return;
      setNegOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setNegOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [negOpen]);

  // 常态浏览完全不渲染
  if (!showHeaderRow && !hasAnyChips) {
    return null;
  }

  const handle = current ? getEntry(current.libraryId)?.handle : undefined;

  return (
    <section
      className={
        "lib-refine" +
        (hasRefine ? " is-active" : "") +
        (!showSuggestRow ? " is-single" : "")
      }
      aria-label="检索命中与视觉逼近面板"
    >
      {showHeaderRow && (
        <div className="lib-refine__row lib-refine__head">
          <div className="lib-refine__head-main">
            {summary && (
              <div className="lib-refine__summary" aria-live="polite">
                <span className="lib-refine__hit lib-refine__hit--current">
                  {summary.showLibraryName && (
                    <span className="lib-refine__hit-lib">
                      {summary.libraryName}
                    </span>
                  )}
                  <span className="lib-refine__hit-num">
                    {summary.currentCount}
                  </span>
                  <span className="lib-refine__hit-unit">张命中</span>
                </span>
                {summary.crossGroups.map((g) =>
                  g.totalHits > 0 ? (
                    <button
                      key={g.libraryId}
                      type="button"
                      className="lib-refine__hit lib-refine__hit--link"
                      title={`跳到「${g.name}」的结果`}
                      onClick={() => summary.onJumpCross(g.libraryId)}
                    >
                      <span>{g.name}</span>
                      <span className="lib-refine__hit-cross-num">
                        {g.totalHits}
                      </span>
                    </button>
                  ) : (
                    <span
                      key={g.libraryId}
                      className="lib-refine__hit lib-refine__hit--zero"
                    >
                      {g.name} 0
                    </span>
                  ),
                )}
              </div>
            )}

            {summary && hasRefine && (
              <span className="lib-refine__divider" aria-hidden="true" />
            )}

            {hasRefine && (
              <div className="lib-refine__samples">
                {positives.length > 0 && (
                  <div className="lib-refine__group">
                    <span className="lib-refine__label lib-refine__label--pos">
                      <ThumbUpMiniIcon />
                      <span>像这样</span>
                    </span>
                    <div className="lib-refine__thumbs">
                      {positives.map((item) => {
                        const name =
                          item.relPath.split("/").pop() ?? item.relPath;
                        return (
                          <div
                            key={item.id}
                            className="lib-refine__thumb-chip"
                            title={`正样本参考：${name}（点击 × 移出）`}
                          >
                            <Thumb
                              handle={handle}
                              relPath={item.relPath}
                              alt={name}
                              thumbRelPath={item.thumb}
                              mtime={item.mtime}
                            />
                            <button
                              type="button"
                              className="lib-refine__thumb-remove"
                              aria-label={`移出正样本 ${name}`}
                              onClick={() => removeRefineId(item.id)}
                            >
                              ×
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {negatives.length > 0 && (
                  <div className="lib-refine__neg-wrap">
                    <button
                      ref={negBtnRef}
                      type="button"
                      className={
                        "lib-refine__neg-btn" + (negOpen ? " is-open" : "")
                      }
                      aria-expanded={negOpen}
                      onClick={() => setNegOpen((v) => !v)}
                    >
                      <ThumbDownMiniIcon />
                      <span>已排除 {negatives.length} 张</span>
                      <ChevronIcon open={negOpen} />
                    </button>
                    {negOpen &&
                      negPos &&
                      createPortal(
                        <div
                          ref={negPopRef}
                          className="lib-refine__neg-pop"
                          role="dialog"
                          aria-label="已排除的图片"
                          style={{ top: negPos.top, left: negPos.left }}
                        >
                          <div className="lib-refine__neg-head">
                            <span>已排除样本（推离同类）</span>
                            <button
                              type="button"
                              className="lib-refine__neg-clear"
                              onClick={clearRefineNegatives}
                            >
                              全部撤销
                            </button>
                          </div>
                          <ul className="lib-refine__neg-list">
                            {negatives.map((item) => {
                              const name =
                                item.relPath.split("/").pop() ?? item.relPath;
                              return (
                                <li
                                  key={item.id}
                                  className="lib-refine__neg-item"
                                >
                                  <span className="lib-refine__neg-thumb">
                                    <Thumb
                                      handle={handle}
                                      relPath={item.relPath}
                                      alt={name}
                                      thumbRelPath={item.thumb}
                                      mtime={item.mtime}
                                    />
                                  </span>
                                  <span
                                    className="lib-refine__neg-name"
                                    title={item.relPath}
                                  >
                                    {name}
                                  </span>
                                  <button
                                    type="button"
                                    className="lib-refine__neg-undo"
                                    onClick={() => removeRefineId(item.id)}
                                  >
                                    撤销
                                  </button>
                                </li>
                              );
                            })}
                          </ul>
                        </div>,
                        document.body,
                      )}
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="lib-refine__head-actions">
            {!hasRefine && !hasActiveCamera && hasSuggestions && (
              <button
                type="button"
                className="lib-refine__toggle"
                aria-expanded={!chipsCollapsed}
                title={chipsCollapsed ? "展开联想关键词" : "收起联想关键词"}
                onClick={() => setChipsCollapsed((v) => !v)}
              >
                <span>
                  {chipsCollapsed
                    ? `联想词 (${suggestions.length})`
                    : "收起联想"}
                </span>
                <ChevronIcon open={!chipsCollapsed} />
              </button>
            )}
            {hasRefine && (
              <button
                type="button"
                className="lib-refine__clear"
                onClick={clearRefine}
              >
                <ResetIcon />
                <span>清空逼近</span>
              </button>
            )}
          </div>
        </div>
      )}

      {showSuggestRow && (
        <div
          className={
            "lib-refine__row lib-refine__suggest" +
            (showHeaderRow ? " has-sep" : "")
          }
        >
          <span className="lib-refine__label lib-refine__label--suggest">
            <SparkIcon />
            <span>联想</span>
          </span>
          {showChips && (
            <div className="lib-refine__chips">
              {activeCameraFilters.map((f) => {
                const label = CAMERA_FIELD_LABEL[f.fieldKey];
                return (
                  <button
                    key={`active-${f.fieldKey}-${f.text}`}
                    type="button"
                    className="lib-refine__chip is-camera is-selected"
                    aria-pressed={true}
                    title={`已启用「${label}：${f.text}」筛选 · 点击取消`}
                    onClick={() => onToggleCameraFilter(f.fieldKey, f.text)}
                  >
                    <span className="lib-refine__chip-cat">{label}</span>
                    <span className="lib-refine__chip-text">{f.text}</span>
                    <span className="lib-refine__chip-x" aria-hidden="true">
                      ×
                    </span>
                  </button>
                );
              })}
              {suggestions.map((s) => {
                const isCamera = s.category === "camera" && s.fieldKey != null;
                const catText =
                  isCamera && s.fieldKey
                    ? CAMERA_FIELD_LABEL[s.fieldKey]
                    : CATEGORY_LABEL[s.category];
                const actionHint = isCamera
                  ? `点击启用「${catText}：${s.text}」筛选（再次点击可取消）`
                  : "点击追加到搜索词";
                return (
                  <button
                    key={`${s.category}-${s.text}`}
                    type="button"
                    className={
                      "lib-refine__chip" + (isCamera ? " is-camera" : "")
                    }
                    title={`${catText} · 全库 ${s.df} 张含此特征 · ${actionHint}`}
                    onClick={() => onPickSuggestion(s)}
                  >
                    <span className="lib-refine__chip-cat">
                      {isCamera && (
                        <span
                          className="lib-refine__chip-dot"
                          aria-hidden="true"
                        />
                      )}
                      {catText}
                    </span>
                    <span className="lib-refine__chip-text">{s.text}</span>
                  </button>
                );
              })}
            </div>
          )}
          {!showHeaderRow && !hasActiveCamera && (
            <button
              type="button"
              className="lib-refine__toggle"
              aria-expanded={!chipsCollapsed}
              title={chipsCollapsed ? "展开联想关键词" : "收起联想关键词"}
              onClick={() => setChipsCollapsed((v) => !v)}
            >
              <span>
                {chipsCollapsed ? `展开 (${suggestions.length})` : "收起"}
              </span>
              <ChevronIcon open={!chipsCollapsed} />
            </button>
          )}
        </div>
      )}
    </section>
  );
}
