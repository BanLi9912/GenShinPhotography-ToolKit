import type { ReactNode } from "react";

/**
 * 顶栏当前页玻璃后面的小图形，每页一个（design.md §10.5）。
 *
 * 坐标系就是页签本身：84×32，原点在左上角，超出的部分即露在玻璃外的边。
 * 图形宽约 28px，只占右侧三分之一；露出量各页要一致：上边约 2–3px、右边约 3–4px、下边不露。
 * 最有特征的部分放在右上角：那里没有文字，玻璃也最透。
 */
const MARKS: Record<string, ReactNode> = {
  // 折角的便签
  canvas: (
    <g transform="translate(1.3 0) rotate(9 68 11)">
      <path
        className="topbar__mark-lime"
        d="M64.5-2H74Q78-2 80.83.83L83.17 3.17Q86 6 86 10V17a6.5 6.5 0 0 1-6.5 6.5H64.5a6.5 6.5 0 0 1-6.5-6.5V4.5a6.5 6.5 0 0 1 6.5-6.5Z"
      />
      <path
        className="topbar__mark-fold"
        d="M74-2Q78-2 80.83.83L83.17 3.17Q86 6 86 10H79.5A5.5 5.5 0 0 1 74 4.5Z"
      />
    </g>
  ),
  // 尺子
  layout: (
    <path
      className="topbar__mark-lime"
      transform="translate(.4 .5) rotate(5 66 8)"
      d="M61.8-2.6H63.6v2.5a.9.9 0 0 0 1.8 0V-2.6H68.3v4.7a.9.9 0 0 0 1.8 0V-2.6H73v2.5a.9.9 0 0 0 1.8 0V-2.6H77.7v4.7a.9.9 0 0 0 1.8 0V-2.6H82.4v2.5a.9.9 0 0 0 1.8 0V-2.6H83.5a3.5 3.5 0 0 1 3.5 3.5V10.9a3.5 3.5 0 0 1-3.5 3.5H61.8a3.5 3.5 0 0 1-3.5-3.5V.9a3.5 3.5 0 0 1 3.5-3.5Z"
    />
  ),
  // 斜放的相片：左上是太阳（浅色主题）或月牙（深色主题），右下是山，铺到相片的底边和右边。
  // 两者要左右错开，叠成一列会像人像
  library: (
    <g transform="translate(0 -1.8) rotate(11 67.82 11.51)">
      <rect className="topbar__mark-lime" x="60.14" y="-0.25" width="27" height="23.52" rx="5.88" />
      <circle className="topbar__mark-sun" cx="75.4" cy="6.4" r="3" />
      <path
        className="topbar__mark-moon"
        strokeLinejoin="round"
        d="M75.68 2.8A4.1 4.1 0 1 0 79.18 9.22A2.95 2.95 0 0 1 75.68 2.8Z"
      />
      <path
        className="topbar__mark-hill"
        d="M70.6 23.27L80.3 12.07Q81.4 10.8 82.6 12.03L87.14 16.7V17.39A5.88 5.88 0 0 1 81.26 23.27Z"
      />
    </g>
  ),
  // 切出一瓣的圆
  lab: (
    <g transform="translate(1.4 -.7)" strokeLinejoin="round">
      <path className="topbar__mark-lime is-rounded" d="M72.2 12.6L85.53 11.2A13.4 13.4 0 1 1 73.6 -0.73Z" />
      <path className="topbar__mark-slice is-rounded" d="M75.4 9.4L77.21 -0.84A10.4 10.4 0 0 1 85.64 7.59Z" />
    </g>
  ),
  // 圆体 ×2
  superres: (
    <g fill="none" strokeWidth="4" strokeLinecap="round" strokeLinejoin="round">
      <path className="topbar__mark-times" d="M61.5 1L67.8 7.6M67.8 1L61.5 7.6" />
      <path
        className="topbar__mark-two"
        d="M74 3.6C74.4-1.4 85.6-1.4 85.4 4.2C85.2 9 77 11 74 16.4H85.4"
      />
    </g>
  ),
};

/** 当前页的底：图形 → 两层模糊 → 磨砂玻璃，都垫在文字下面 */
export function TabMark({ id }: { id: string }) {
  return (
    <>
      <svg className="topbar__tab-mark" width="84" height="32" viewBox="0 0 84 32" aria-hidden="true">
        <defs>
          <linearGradient id="topbar-tab-lime" x1=".9" y1="0" x2=".2" y2="1">
            <stop className="topbar__stop-hi" />
            <stop className="topbar__stop-mid" offset=".42" />
            <stop className="topbar__stop-lo" offset="1" />
          </linearGradient>
        </defs>
        {MARKS[id]}
      </svg>
      <span className="topbar__tab-blur" aria-hidden="true" />
      <span className="topbar__tab-frost" aria-hidden="true" />
      <span className="topbar__tab-glass" aria-hidden="true" />
    </>
  );
}
