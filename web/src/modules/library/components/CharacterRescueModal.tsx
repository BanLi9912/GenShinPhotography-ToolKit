/**
 * 「标 1~2 张 → 一键捞出同角色候选图 → 勾选批量打标」兜底工作台（Portal 挂 document.body）。
 *
 * 专治刚出的新角色 / 冷门角色 / Mod 换皮 / 原创 OC：
 * - 优先复用 SigLIP 2 视觉图像向量原型召回，无视觉向量时平滑降级到文本向量 / 10 路多信号；
 * - 支持在候选图上点击 👎 标为「不是该角色」即时重排推离干扰簇；
 * - 支持隐藏已贴该标签的图片、一键全选高置信度区、确认后批量双写 fields.characters + manual tag。
 */
import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { toast } from "../../../ui/toast";
import * as binding from "../index/binding";
import { rankCharacterCandidates } from "../search/refine";
import * as vectorStore from "../search/vector/store";
import { readItemCharacters, readItemCopyrights } from "../tagger/client";
import { useLibraryStore } from "../store";
import { Thumb } from "./OverviewGrid";

export function CharacterRescueModal() {
  const rescue = useLibraryStore((s) => s.characterRescue);
  const current = useLibraryStore((s) => s.current);
  const closeCharacterRescue = useLibraryStore((s) => s.closeCharacterRescue);
  const applyManualCharacterBatch = useLibraryStore((s) => s.applyManualCharacterBatch);
  const items = useLibraryStore((s) => s.items);
  const dirHandle = current ? binding.getEntry(current.libraryId)?.handle : undefined;

  const itemById = useMemo(() => new Map(items.map((it) => [it.id, it])), [items]);
  const seeds = useMemo(
    () =>
      (rescue?.seedIds ?? [])
        .map((id) => itemById.get(id))
        .filter((it): it is NonNullable<typeof it> => !!it),
    [rescue?.seedIds, itemById],
  );

  // 自动从第一张种子图推断初始角色名/作品名
  const defaultChar = useMemo(() => {
    if (rescue?.initialName) return rescue.initialName;
    for (const s of seeds) {
      const ch = readItemCharacters(s)[0];
      if (ch?.name) return ch.name;
      const man = s.tags.find((t) => t.source === "manual");
      if (man?.text) return man.text;
    }
    return "";
  }, [rescue?.initialName, seeds]);

  const defaultCopy = useMemo(() => {
    if (rescue?.initialCopyright) return rescue.initialCopyright;
    for (const s of seeds) {
      const ch = readItemCharacters(s)[0];
      if (ch?.copyright) return ch.copyright;
      const cp = readItemCopyrights(s).find((c) => c.name !== "原创");
      if (cp?.name) return cp.name;
    }
    return "";
  }, [rescue?.initialCopyright, seeds]);

  const [charName, setCharName] = useState(defaultChar);
  const [copyName, setCopyName] = useState(defaultCopy);
  const [excludeIds, setExcludeIds] = useState<string[]>([]);
  const [hideAlreadyTagged, setHideAlreadyTagged] = useState(true);
  const [limit, setLimit] = useState(60);
  const [pickedIds, setPickedIds] = useState<Set<string>>(() => new Set());
  const [alsoTagSeeds, setAlsoTagSeeds] = useState(true);

  useEffect(() => {
    setCharName(defaultChar);
    setCopyName(defaultCopy);
    setExcludeIds([]);
    setLimit(60);
    setAlsoTagSeeds(true);
  }, [rescue, defaultChar, defaultCopy]);

  // Esc 关闭
  useEffect(() => {
    if (!rescue) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        closeCharacterRescue();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [rescue, closeCharacterRescue]);

  const excludes = useMemo(
    () =>
      excludeIds
        .map((id) => itemById.get(id))
        .filter((it): it is NonNullable<typeof it> => !!it),
    [excludeIds, itemById],
  );

  const ranked = useMemo(() => {
    if (!rescue || seeds.length === 0) {
      return { usedVisualVectors: false, candidates: [] };
    }
    return rankCharacterCandidates({
      items,
      seeds,
      excludes,
      limit,
      visualVectorSource: vectorStore.getVisualVectorSource(),
      getTextVector: vectorStore.getCenteredVector,
    });
  }, [rescue, items, seeds, excludes, limit]);

  const visibleCandidates = useMemo(() => {
    const cleanName = charName.trim();
    if (!hideAlreadyTagged || !cleanName) return ranked.candidates;
    return ranked.candidates.filter(({ item }) => {
      const hasInFields = readItemCharacters(item).some((c) => c.name === cleanName);
      const hasInTags = item.tags.some((t) => t.text === cleanName);
      return !hasInFields && !hasInTags;
    });
  }, [ranked.candidates, hideAlreadyTagged, charName]);

  // 初次召回或种子变更时，默认勾选高置信度区
  useEffect(() => {
    if (!rescue) return;
    const auto = new Set<string>();
    for (const c of visibleCandidates) {
      if (c.highConfidence) auto.add(c.item.id);
    }
    setPickedIds(auto);
    // 仅在弹窗打开或排除集变化时重设默认勾选项，避免改角色名时打断用户勾选
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rescue, excludeIds]);

  if (!rescue) return null;

  const togglePick = (id: string) => {
    setPickedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const markNotThisCharacter = (id: string) => {
    setPickedIds((prev) => {
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
    setExcludeIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
  };

  const selectHighConf = () => {
    setPickedIds(
      new Set(visibleCandidates.filter((c) => c.highConfidence).map((c) => c.item.id)),
    );
  };

  const selectAllVisible = () => {
    setPickedIds(new Set(visibleCandidates.map((c) => c.item.id)));
  };

  const handleConfirm = () => {
    const name = charName.trim();
    if (!name) {
      toast("请先输入目标角色名");
      return;
    }
    const targetIds = new Set(pickedIds);
    if (alsoTagSeeds) {
      for (const s of seeds) targetIds.add(s.id);
    }
    if (targetIds.size === 0) {
      toast("请至少勾选 1 张候选图");
      return;
    }
    const count = applyManualCharacterBatch([...targetIds], name, copyName.trim() || undefined);
    toast(`已为 ${count} 张图片贴上角色「${name}」`);
    closeCharacterRescue();
  };

  const totalToApply = (() => {
    const s = new Set(pickedIds);
    if (alsoTagSeeds) {
      for (const seed of seeds) s.add(seed.id);
    }
    return s.size;
  })();

  return createPortal(
    <div
      className="lib-rescue__backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="同角色候选捞图与批量打标"
      onClick={closeCharacterRescue}
    >
      <div className="lib-rescue__modal" onClick={(e) => e.stopPropagation()}>
        <header className="lib-rescue__head">
          <div className="lib-rescue__title-wrap">
            <h3 className="lib-rescue__title">捞同角色候选并批量打标</h3>
            <span className="lib-rescue__engine">
              {ranked.usedVisualVectors
                ? "SigLIP 2 视觉图像向量召回"
                : "文本向量 / 多信号兜底（安装 SigLIP 2 视觉模型后精度更高）"}
            </span>
          </div>
          <button
            type="button"
            className="lib-rescue__close"
            aria-label="关闭"
            onClick={closeCharacterRescue}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </header>

        <div className="lib-rescue__controls">
          <div className="lib-rescue__seeds">
            <span className="lib-rescue__label">种子图 ({seeds.length})</span>
            <div className="lib-rescue__seed-thumbs">
              {seeds.map((s) => (
                <div key={s.id} className="lib-rescue__seed-thumb" title={s.relPath}>
                  <Thumb
                    handle={dirHandle}
                    relPath={s.relPath}
                    alt={s.relPath}
                    thumbRelPath={s.thumb}
                    mtime={s.mtime}
                  />
                </div>
              ))}
            </div>
            {excludeIds.length > 0 && (
              <button
                type="button"
                className="lib-toolbar__btn"
                onClick={() => setExcludeIds([])}
              >
                清空已排干扰 ({excludeIds.length})
              </button>
            )}
          </div>

          <div className="lib-rescue__inputs">
            <input
              className="lib-rescue__input"
              placeholder="目标角色名（必填，如 芙宁娜 / 新角色名）"
              value={charName}
              onChange={(e) => setCharName(e.target.value)}
            />
            <input
              className="lib-rescue__input lib-rescue__input--sub"
              placeholder="所属作品（可选，如 原神 / 鸣潮）"
              value={copyName}
              onChange={(e) => setCopyName(e.target.value)}
            />
          </div>

          <div className="lib-rescue__bar">
            <div className="lib-rescue__checks">
              <label className="lib-settings__check">
                <input
                  type="checkbox"
                  checked={hideAlreadyTagged}
                  onChange={(e) => setHideAlreadyTagged(e.target.checked)}
                />
                <span>隐藏已贴该角色名的图</span>
              </label>
              <label className="lib-settings__check">
                <input
                  type="checkbox"
                  checked={alsoTagSeeds}
                  onChange={(e) => setAlsoTagSeeds(e.target.checked)}
                />
                <span>同时为种子图贴标</span>
              </label>
            </div>
            <div className="lib-rescue__quick-ops">
              <button type="button" className="lib-toolbar__btn" onClick={selectHighConf}>
                选高置信度
              </button>
              <button type="button" className="lib-toolbar__btn" onClick={selectAllVisible}>
                全选
              </button>
              <button
                type="button"
                className="lib-toolbar__btn"
                onClick={() => setPickedIds(new Set())}
              >
                清空勾选
              </button>
            </div>
          </div>
        </div>

        <div className="lib-rescue__grid-wrap">
          {visibleCandidates.length === 0 ? (
            <p className="lib-rescue__empty">
              暂无可展示的候选图（可取消「隐藏已贴该角色名的图」或点击下方加载更多）
            </p>
          ) : (
            <div className="lib-rescue__grid">
              {visibleCandidates.map((cand) => {
                const checked = pickedIds.has(cand.item.id);
                return (
                  <div
                    key={cand.item.id}
                    className={
                      "lib-rescue__card" +
                      (checked ? " is-picked" : "") +
                      (cand.highConfidence ? " is-high" : "")
                    }
                    onClick={() => togglePick(cand.item.id)}
                  >
                    <div className="lib-rescue__thumb">
                      <Thumb
                        handle={dirHandle}
                        relPath={cand.item.relPath}
                        alt={cand.item.relPath}
                        thumbRelPath={cand.item.thumb}
                        mtime={cand.item.mtime}
                      />
                    </div>
                    <span className="lib-rescue__score">{cand.pct}%</span>
                    <span className="lib-rescue__check" aria-hidden="true">
                      {checked && (
                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
                          <polyline points="20 6 9 17 4 12" />
                        </svg>
                      )}
                    </span>
                    <button
                      type="button"
                      className="lib-rescue__reject"
                      title="不是这个角色（排除并即时重排）"
                      aria-label="不是这个角色"
                      onClick={(e) => {
                        e.stopPropagation();
                        markNotThisCharacter(cand.item.id);
                      }}
                    >
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <line x1="18" y1="6" x2="6" y2="18" />
                        <line x1="6" y1="6" x2="18" y2="18" />
                      </svg>
                    </button>
                  </div>
                );
              })}
            </div>
          )}
          {ranked.candidates.length >= limit && limit < 120 && (
            <div className="lib-rescue__more">
              <button
                type="button"
                className="lib-toolbar__btn"
                onClick={() => setLimit(120)}
              >
                加载更多候选（最多 120 张）
              </button>
            </div>
          )}
        </div>

        <footer className="lib-rescue__foot">
          <span className="lib-rescue__summary">
            已选 <strong>{pickedIds.size}</strong> 张候选
            {alsoTagSeeds ? ` + ${seeds.length} 张种子图` : ""}
          </span>
          <div className="lib-rescue__foot-ops">
            <button type="button" className="lib-toolbar__btn" onClick={closeCharacterRescue}>
              取消
            </button>
            <button
              type="button"
              className="lib-toolbar__btn lib-toolbar__btn--primary"
              disabled={!charName.trim() || totalToApply === 0}
              onClick={handleConfirm}
            >
              批量贴标（{totalToApply} 张）
            </button>
          </div>
        </footer>
      </div>
    </div>,
    document.body,
  );
}
