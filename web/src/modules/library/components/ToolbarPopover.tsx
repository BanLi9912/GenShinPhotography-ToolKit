/**
 * 图库工具栏的小浮层（图库菜单、搜索温度共用）：锚在触发按钮下方。
 *
 * portal 挂 body（工具栏自带 backdrop-filter，嵌在里面磨砂会失效，见 design.md §7.11）；
 * 进出场口径同 FilterBar：进入立即挂载，退出播完收回动画再卸载。
 * 关闭：点外部、Esc（捕获阶段拦下，不连带触发页面级 Esc）、焦点移出。
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import { createPortal } from "react-dom";

const LEAVE_ANIM_MS = 200;
/** 触发按钮到浮层：要越过工具栏自己的下内边距，再留 8px */
const GAP = 17;
const EDGE = 8;

export function ToolbarPopover({
  anchorRef,
  open,
  onClose,
  align = "start",
  role,
  label,
  className,
  children,
}: {
  anchorRef: RefObject<HTMLElement | null>;
  open: boolean;
  onClose: () => void;
  /** start = 左缘对齐触发按钮；end = 右缘对齐 */
  align?: "start" | "end";
  role: "menu" | "dialog";
  label: string;
  className?: string;
  children: ReactNode;
}) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [mounted, setMounted] = useState(open);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (open) {
      setMounted(true);
      return;
    }
    const timer = setTimeout(() => {
      setMounted(false);
      setPos(null);
    }, LEAVE_ANIM_MS);
    return () => clearTimeout(timer);
  }, [open]);

  // 跟随触发按钮：工具栏吸顶、窗口缩放、字体晚到都会让它移动
  useLayoutEffect(() => {
    if (!open || !mounted) return;
    const measure = () => {
      const anchor = anchorRef.current;
      const panel = panelRef.current;
      if (!anchor || !panel) return;
      const a = anchor.getBoundingClientRect();
      const wanted = align === "start" ? a.left : a.right - panel.offsetWidth;
      const max = window.innerWidth - panel.offsetWidth - EDGE;
      const left = Math.max(EDGE, Math.min(wanted, max));
      const top = a.bottom + GAP;
      setPos((prev) =>
        prev && prev.left === left && prev.top === top ? prev : { top, left },
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    if (anchorRef.current) observer.observe(anchorRef.current);
    if (panelRef.current) observer.observe(panelRef.current);
    window.addEventListener("resize", measure);
    document.addEventListener("scroll", measure, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
      document.removeEventListener("scroll", measure, true);
    };
  }, [open, mounted, align, anchorRef]);

  // 打开后焦点进浮层：优先当前项，否则第一个控件
  const placed = pos != null;
  useEffect(() => {
    if (!open || !placed) return;
    const panel = panelRef.current;
    const target =
      panel?.querySelector<HTMLElement>('[aria-checked="true"]') ??
      panel?.querySelector<HTMLElement>("button:not(:disabled), input");
    target?.focus({ preventScroll: true });
  }, [open, placed]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (panelRef.current?.contains(target)) return;
      if (anchorRef.current?.contains(target)) return;
      onCloseRef.current();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        anchorRef.current?.focus({ preventScroll: true });
        onCloseRef.current();
        return;
      }
      if (role !== "menu") return;
      const step = { ArrowDown: 1, ArrowUp: -1, Home: 0, End: 0 }[e.key];
      if (step === undefined) return;
      const items = [
        ...(panelRef.current?.querySelectorAll<HTMLElement>("button:not(:disabled)") ?? []),
      ];
      if (items.length === 0) return;
      e.preventDefault();
      const at = items.indexOf(document.activeElement as HTMLElement);
      const next =
        e.key === "Home"
          ? 0
          : e.key === "End"
            ? items.length - 1
            : at < 0
              ? step > 0
                ? 0
                : items.length - 1
              : (at + step + items.length) % items.length;
      items[next].focus();
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open, role, anchorRef]);

  if (!open && !mounted) return null;

  return createPortal(
    <div
      ref={panelRef}
      role={role}
      aria-label={label}
      className={
        "lib-toolpop" + (open ? "" : " is-leaving") + (className ? ` ${className}` : "")
      }
      style={pos ?? { top: 0, left: 0, visibility: "hidden" }}
      onBlur={(e) => {
        const next = e.relatedTarget as Node | null;
        if (!next || e.currentTarget.contains(next)) return;
        if (anchorRef.current?.contains(next)) return;
        onCloseRef.current();
      }}
    >
      {children}
    </div>,
    document.body,
  );
}
