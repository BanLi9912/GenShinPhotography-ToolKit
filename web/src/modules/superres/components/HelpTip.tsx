import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";

/** 离开后稍等再收起：给鼠标从问号移到浮层上的时间 */
const LEAVE_DELAY_MS = 120;
/** 退场动画播完再卸载（design.md §7.10） */
const EXIT_MS = 210;
const GAP = 6;
const EDGE = 12;

/**
 * 圆圈问号：鼠标停留或键盘聚焦时显示说明，Esc 收起。
 * 浮层 portal 到 body——卡片自带 backdrop-filter，放在里面磨砂会失效（design.md §7.11）。
 */
export function HelpTip({ label, children }: { label: string; children: ReactNode }) {
  const [state, setState] = useState<"closed" | "open" | "closing">("closed");
  const btnRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const id = useId();

  const show = useCallback(() => {
    clearTimeout(timer.current);
    setState("open");
  }, []);
  const hide = useCallback((delay = 0) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      setState((s) => (s === "open" ? "closing" : s));
      timer.current = setTimeout(() => setState("closed"), EXIT_MS);
    }, delay);
  }, []);
  useEffect(() => () => clearTimeout(timer.current), []);

  // 默认在问号下方；下方放不下就翻到上方，左右不超出窗口
  useLayoutEffect(() => {
    if (state !== "open") return;
    const place = () => {
      const btn = btnRef.current?.getBoundingClientRect();
      const pop = popRef.current;
      if (!btn || !pop) return;
      const below = btn.bottom + GAP;
      const fits = below + pop.offsetHeight + EDGE <= window.innerHeight;
      const left = Math.min(btn.left, window.innerWidth - pop.offsetWidth - EDGE);
      pop.style.top = `${Math.max(EDGE, fits ? below : btn.top - GAP - pop.offsetHeight)}px`;
      pop.style.left = `${Math.max(EDGE, left)}px`;
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") hide();
    };
    place();
    document.addEventListener("scroll", place, true); // scroll 不冒泡，用捕获
    window.addEventListener("resize", place);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [state, hide]);

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className="superres-help"
        aria-label={label}
        aria-describedby={state === "closed" ? undefined : id}
        onPointerEnter={show}
        onPointerLeave={() => hide(LEAVE_DELAY_MS)}
        onFocus={show}
        onBlur={() => hide()}
        onClick={show}
      >
        <svg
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
          <circle cx="12" cy="12" r="10" />
          <path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3" />
          <line x1="12" y1="17" x2="12.01" y2="17" />
        </svg>
      </button>
      {state !== "closed" &&
        createPortal(
          <div
            ref={popRef}
            id={id}
            role="tooltip"
            className={`superres-help__pop${state === "closing" ? " is-closing" : ""}`}
            onPointerEnter={show}
            onPointerLeave={() => hide(LEAVE_DELAY_MS)}
          >
            {children}
          </div>,
          document.body,
        )}
    </>
  );
}
