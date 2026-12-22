/**
 * 工具栏最左的「图库」菜单：图库名本身就是触发按钮，点开后切换图库、绑定新图库、
 * 重新扫描、识图设置。都是低频的管理操作，平时不占工具栏的位置。
 */
import { useRef } from "react";
import { useLibraryStore } from "../store";
import { ToolbarPopover } from "./ToolbarPopover";

/** 24×24 描边图标（stroke 风格内联 SVG，不引图标库） */
function Icon({ paths }: { paths: string[] }) {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {paths.map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  );
}

const CHEVRON = ["M6 9l6 6 6-6"];
const CHECK = ["M5 12.5l4.5 4.5L19 7.5"];
const PLUS = ["M12 5v14", "M5 12h14"];
const RESCAN = ["M20 11a8 8 0 0 0-14.3-4L4 9", "M4 4v5h5", "M4 13a8 8 0 0 0 14.3 4L20 15", "M20 20v-5h-5"];
const TUNE = ["M4 7h9", "M17 7h3", "M15 5v4", "M4 17h3", "M11 17h9", "M9 15v4"];

export function LibraryMenu({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const current = useLibraryStore((s) => s.current);
  const libraries = useLibraryStore((s) => s.libraries);
  const switchTo = useLibraryStore((s) => s.switchTo);
  const bindNewLibrary = useLibraryStore((s) => s.bindNewLibrary);
  const rescan = useLibraryStore((s) => s.rescan);
  const scanRunning = useLibraryStore((s) => s.scan.running);
  const setSettingsOpen = useLibraryStore((s) => s.setSettingsOpen);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const name = current?.name ?? "参考图库";

  /** 先收菜单再执行；动作同步发起，选择目录的对话框才拿得到这次点击 */
  const run = (action: () => void) => {
    onOpenChange(false);
    action();
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="lib-toolbar__library"
        title={name}
        aria-label={`图库：${name}，${current?.itemCount ?? 0} 张`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => onOpenChange(!open)}
      >
        <span className="lib-toolbar__name">{name}</span>
        <span className="lib-toolbar__count">{current?.itemCount ?? 0} 张</span>
        <Icon paths={CHEVRON} />
      </button>
      <ToolbarPopover
        anchorRef={triggerRef}
        open={open}
        onClose={() => onOpenChange(false)}
        role="menu"
        label="图库"
        className="lib-toolmenu"
      >
        <div className="lib-toolmenu__list" role="group" aria-label="切换图库">
          {libraries.map((lib) => {
            const active = lib.libraryId === current?.libraryId;
            return (
              <button
                key={lib.libraryId}
                type="button"
                role="menuitemradio"
                aria-checked={active}
                className={"lib-toolmenu__item" + (active ? " is-active" : "")}
                title={lib.name}
                onClick={() => run(() => void switchTo(lib.libraryId))}
              >
                <span className="lib-toolmenu__label">{lib.name}</span>
                {active && <Icon paths={CHECK} />}
              </button>
            );
          })}
        </div>
        <button
          type="button"
          role="menuitem"
          className="lib-toolmenu__item"
          onClick={() => run(() => void bindNewLibrary())}
        >
          <Icon paths={PLUS} />
          <span className="lib-toolmenu__label">绑定新图库</span>
        </button>
        <div className="lib-toolmenu__sep" role="separator" />
        <button
          type="button"
          role="menuitem"
          className="lib-toolmenu__item"
          disabled={scanRunning}
          onClick={() => run(() => void rescan())}
        >
          <Icon paths={RESCAN} />
          <span className="lib-toolmenu__label">
            {scanRunning ? "正在扫描…" : "重新扫描"}
          </span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="lib-toolmenu__item"
          onClick={() => run(() => setSettingsOpen(true))}
        >
          <Icon paths={TUNE} />
          <span className="lib-toolmenu__label">识图设置</span>
        </button>
      </ToolbarPopover>
    </>
  );
}
