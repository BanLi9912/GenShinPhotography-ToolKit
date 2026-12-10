/**
 * M3 参考图库丝滑滚轮引擎：
 * 把鼠标滚轮的离散格跳（Windows 常见每格 ±100px）转为帧率无关的指数缓动滑行，
 * 同时对高精度触控板小增量自动提速跟手、不产生二次滞后。
 *
 * 兼容要点：
 * - Ctrl/⌘ + 滚轮一律放行（不拦浏览器页面缩放 / 触控板双指缩放）；
 * - 嵌套可滚子容器（textarea / select / 浮层弹窗等）优先自滚，不劫持；
 * - 滚动条拖拽、键盘翻页、程序 scrollTo / 浏览位置还原会立刻取消残余滑行并同步基准；
 * - 反向滚动时立刻清掉反向残余惯性，跟手不拖泥带水。
 */

export interface SmoothWheelOptions {
  /** 滚动轴向："y" 竖向滚容器；"x" 横向滚容器（映射 deltaY + deltaX） */
  axis: "x" | "y";
  /** 离散鼠标滚轮距离倍率（默认 1.0；触控板小增量始终保持 1.0） */
  multiplier?: number;
  /** 离散鼠标滚轮衰减速率 λ（s⁻¹，默认 14，越小越长尾、越大越紧致） */
  speed?: number;
  /** 连续/触控板小增量衰减速率 λ（s⁻¹，默认 32，避免在系统惯性上叠加拖尾） */
  trackpadSpeed?: number;
  /** 接管滚轮时是否阻止冒泡（嵌套在竖向滚容器内的横向滚条须设为 true） */
  stopPropagation?: boolean;
  /** 只要容器可滚，即使已到尽头也吞掉滚轮（防止横向条滚到头后突兀带动外层竖滚） */
  alwaysPreventWhenScrollable?: boolean;
  /** 滑行自然停止时回调（用于收尾同步状态） */
  onSettle?: () => void;
}

/** 归一化滚轮单次增量到像素（兼容 pixel / line / page 三种 deltaMode） */
export function normalizeWheelDelta(
  delta: number,
  deltaMode: number,
  pageSize: number,
  linePx = 32,
): number {
  if (deltaMode === 1) return delta * linePx;
  if (deltaMode === 2) return delta * Math.max(120, pageSize * 0.85);
  return delta;
}

/** 判断指针下方是否存在应优先消费本次滚轮的嵌套元素（可滚子容器 / 固定浮层 / 原生下拉） */
function shouldYieldToDescendant(
  target: EventTarget | null,
  container: HTMLElement,
  axis: "x" | "y",
  delta: number,
): boolean {
  let node = target instanceof HTMLElement ? target : null;
  while (node && node !== container) {
    if (node.tagName === "SELECT") return true;
    const cs = window.getComputedStyle(node);
    // 挂在容器 DOM 子树内的 fixed 浮层（高级筛选 / 设置面板 / 文件夹抽屉 / 批量小窗 / 捞角色弹窗等）
    // 一律不把滚轮漏给底层的瀑布流；仅贴边 16px 隐形抓手放行
    if (
      cs.position === "fixed" &&
      !node.classList.contains("lib-folderdrawer__grip")
    ) {
      return true;
    }
    if (axis === "y") {
      const oy = cs.overflowY;
      if (
        (oy === "auto" || oy === "scroll" || oy === "overlay") &&
        node.scrollHeight > node.clientHeight + 1
      ) {
        const canUp = delta < 0 && node.scrollTop > 0.5;
        const canDown =
          delta > 0 && node.scrollTop < node.scrollHeight - node.clientHeight - 0.5;
        if (canUp || canDown) return true;
        if (cs.overscrollBehaviorY === "contain" || cs.overscrollBehaviorY === "none") {
          return true;
        }
      }
    } else {
      const ox = cs.overflowX;
      if (
        (ox === "auto" || ox === "scroll" || ox === "overlay") &&
        node.scrollWidth > node.clientWidth + 1
      ) {
        const canLeft = delta < 0 && node.scrollLeft > 0.5;
        const canRight =
          delta > 0 && node.scrollLeft < node.scrollWidth - node.clientWidth - 0.5;
        if (canLeft || canRight) return true;
        if (cs.overscrollBehaviorX === "contain" || cs.overscrollBehaviorX === "none") {
          return true;
        }
      }
    }
    node = node.parentElement;
  }
  return false;
}

/**
 * 给滚动容器挂载丝滑滚轮控制；返回清理函数（组件卸载时调用）。
 */
export function attachSmoothWheelScroll(
  el: HTMLElement,
  options: SmoothWheelOptions,
): () => void {
  const {
    axis,
    multiplier = 1,
    speed = 14,
    trackpadSpeed = 32,
    stopPropagation = false,
    alwaysPreventWhenScrollable = false,
    onSettle,
  } = options;

  const prop = axis === "y" ? "scrollTop" : "scrollLeft";
  const maxScrollOf = () =>
    axis === "y"
      ? Math.max(0, el.scrollHeight - el.clientHeight)
      : Math.max(0, el.scrollWidth - el.clientWidth);

  let rafId = 0;
  let lastTime = 0;
  let current = el[prop];
  let target = current;
  let lastWritten = current;
  let activeSpeed = speed;

  const stop = () => {
    if (rafId !== 0) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    lastTime = 0;
  };

  const step = (now: number) => {
    const maxScroll = maxScrollOf();
    // 外部滚动（拖拽滚动条 / scrollTo / 键盘翻页 / 浏览位置还原）：立即交出控制权
    if (Math.abs(el[prop] - lastWritten) > 2) {
      current = el[prop];
      target = current;
      lastWritten = current;
      rafId = 0;
      lastTime = 0;
      return;
    }

    target = Math.max(0, Math.min(maxScroll, target));
    const dt = lastTime > 0 ? Math.min(0.05, Math.max(0.001, (now - lastTime) / 1000)) : 1 / 60;
    lastTime = now;

    const diff = target - current;
    if (Math.abs(diff) <= 0.35) {
      current = target;
      el[prop] = current;
      lastWritten = el[prop];
      rafId = 0;
      lastTime = 0;
      onSettle?.();
      return;
    }

    const alpha = 1 - Math.exp(-activeSpeed * dt);
    current += diff * alpha;
    el[prop] = current;
    lastWritten = el[prop];
    rafId = requestAnimationFrame(step);
  };

  const onWheel = (e: WheelEvent) => {
    // 浏览器缩放 / 触控板捏合不拦截
    if (e.ctrlKey || e.metaKey) return;

    const maxScroll = maxScrollOf();
    if (maxScroll <= 0.5) return;

    let rawDelta: number;
    if (axis === "y") {
      if (e.deltaY === 0) return;
      // 纯横向拨轮 / 横向触控板手势放行
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      rawDelta = e.deltaY;
    } else {
      rawDelta = e.deltaY + e.deltaX;
      if (rawDelta === 0) return;
    }

    const pageSize = axis === "y" ? el.clientHeight : el.clientWidth;
    const linePx = axis === "y" ? 32 : 24;
    const normDelta = normalizeWheelDelta(rawDelta, e.deltaMode, pageSize, linePx);
    if (normDelta === 0) return;

    if (shouldYieldToDescendant(e.target, el, axis, normDelta)) return;

    const isDiscrete = e.deltaMode !== 0 || Math.abs(rawDelta) >= 48;
    const scaledDelta = isDiscrete ? normDelta * multiplier : normDelta;

    const livePos = el[prop];
    // 未在动画中，或外部已改动过滚动位置：以真实 DOM 位置为新起点
    if (rafId === 0 || Math.abs(livePos - lastWritten) > 2) {
      current = livePos;
      target = livePos;
      lastWritten = livePos;
    }

    // 边界检查：已在尽头且继续朝外滚时，按配置决定是否吞掉事件
    const atStart = target <= 0.5 && scaledDelta < 0;
    const atEnd = target >= maxScroll - 0.5 && scaledDelta > 0;
    if ((atStart || atEnd) && rafId === 0) {
      if (alwaysPreventWhenScrollable) {
        e.preventDefault();
        if (stopPropagation) e.stopPropagation();
      }
      return;
    }

    e.preventDefault();
    if (stopPropagation) e.stopPropagation();

    // 反向滚动：清掉反方向残余滑行距离，保证反向即刻响应
    if ((target - current) * scaledDelta < 0) {
      target = current;
    }
    target = Math.max(0, Math.min(maxScroll, target + scaledDelta));
    activeSpeed = isDiscrete ? speed : trackpadSpeed;

    if (rafId === 0) {
      lastTime = 0;
      rafId = requestAnimationFrame(step);
    }
  };

  const onExternalInteract = () => {
    if (rafId !== 0) {
      stop();
      current = el[prop];
      target = current;
      lastWritten = current;
    }
  };

  const onScroll = () => {
    if (rafId !== 0 && Math.abs(el[prop] - lastWritten) > 2) {
      stop();
      current = el[prop];
      target = current;
      lastWritten = current;
    }
  };

  el.addEventListener("wheel", onWheel, { passive: false });
  el.addEventListener("pointerdown", onExternalInteract, { passive: true });
  el.addEventListener("touchstart", onExternalInteract, { passive: true });
  el.addEventListener("scroll", onScroll, { passive: true });

  return () => {
    stop();
    el.removeEventListener("wheel", onWheel);
    el.removeEventListener("pointerdown", onExternalInteract);
    el.removeEventListener("touchstart", onExternalInteract);
    el.removeEventListener("scroll", onScroll);
  };
}
