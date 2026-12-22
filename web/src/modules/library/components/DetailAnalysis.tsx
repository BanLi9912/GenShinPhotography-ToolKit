/**
 * 详情页右栏第一组：影调（明度 + 饱和度）与色板（design.md §10.7）。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "../../../ui/toast";
import type { LibraryIndexItem } from "../index/indexFile";

const TONE_LABEL: Record<string, string> = {
  low: "低调",
  mid: "中调",
  high: "高调",
};

const CHART_W = 320;
const CHART_H = 72;

/** 32 档计数 → 平滑山形。只做一层 1-2-1 平滑；控制点夹在相邻两点之间，曲线不会冲出底边 */
function mountainPath(counts: number[]): string {
  const smooth = counts.map(
    (v, i) => ((counts[i - 1] ?? v) + 2 * v + (counts[i + 1] ?? v)) / 4,
  );
  const max = Math.max(...smooth, 1);
  const pts = smooth.map((v, i) => ({
    x: (i * CHART_W) / (smooth.length - 1),
    y: CHART_H - (v / max) * (CHART_H - 2),
  }));
  return pts
    .map((p2, i) => {
      if (i === 0) return `M${p2.x} ${p2.y.toFixed(2)}`;
      const p0 = pts[Math.max(0, i - 2)];
      const p1 = pts[i - 1];
      const p3 = pts[Math.min(pts.length - 1, i + 1)];
      const clampY = (y: number) =>
        Math.min(Math.max(p1.y, p2.y), Math.max(Math.min(p1.y, p2.y), y));
      const c1x = p1.x + (p2.x - p0.x) / 6;
      const c1y = clampY(p1.y + (p2.y - p0.y) / 6);
      const c2x = p2.x - (p3.x - p1.x) / 6;
      const c2y = clampY(p2.y - (p3.y - p1.y) / 6);
      return `C${[c1x, c1y, c2x, c2y, p2.x, p2.y].map((v) => v.toFixed(2)).join(" ")}`;
    })
    .join("");
}

function Mountain({
  kind,
  counts,
  shown,
}: {
  kind: "luma" | "sat";
  counts: number[];
  shown: boolean;
}) {
  const d = useMemo(() => mountainPath(counts), [counts]);
  const gradientId = `lib-tone-${kind}`;
  return (
    <g className={`lib-tone__curve is-${kind}` + (shown ? "" : " is-off")}>
      <defs>
        <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
          <stop className="lib-tone__stop-top" />
          <stop className="lib-tone__stop-bottom" offset="1" />
        </linearGradient>
      </defs>
      <path d={`${d}L${CHART_W} ${CHART_H}L0 ${CHART_H}Z`} fill={`url(#${gradientId})`} />
      <path className="lib-tone__line" d={d} />
    </g>
  );
}

/**
 * 明度与饱和度合在一张图里，标题就是各自的开关。
 * 两条的横轴含义不同（明度 / 饱和度），所以不画刻度。
 * 开关状态留在组件里：切换图片时不重置。
 */
export function ToneSection({
  item,
  hist,
  failed,
}: {
  item: LibraryIndexItem;
  hist: { luma: number[]; sat: number[] } | null;
  failed: boolean;
}) {
  const [shown, setShown] = useState({ luma: true, sat: true });

  if (item.meanLuma == null || item.meanSat == null) {
    return (
      <section className="lib-detail__section">
        <div className="lib-detail__card-head">
          <span className="lib-detail__label">明度与饱和度</span>
        </div>
        <p className="lib-detail__muted">尚未分析</p>
      </section>
    );
  }

  const toggles = [
    {
      kind: "luma" as const,
      name: "明度",
      value: `${item.meanLuma} ${TONE_LABEL[item.tone ?? "mid"] ?? "中调"}`,
    },
    { kind: "sat" as const, name: "饱和度", value: `${item.meanSat}` },
  ];

  return (
    <section className="lib-detail__section">
      <div className="lib-detail__card-head lib-tone__head">
        {toggles.map((t) => (
          <button
            key={t.kind}
            type="button"
            className={`lib-tone__toggle is-${t.kind}`}
            aria-pressed={shown[t.kind]}
            title={`${shown[t.kind] ? "隐藏" : "显示"}${t.name}曲线`}
            onClick={() => setShown((s) => ({ ...s, [t.kind]: !s[t.kind] }))}
          >
            <span className="lib-tone__key" aria-hidden="true" />
            <span className="lib-detail__label">{t.name}</span>
            <span className="lib-tone__value">{t.value}</span>
          </button>
        ))}
      </div>
      {hist ? (
        <svg
          className="lib-tone__chart"
          viewBox={`0 0 ${CHART_W} ${CHART_H}`}
          preserveAspectRatio="none"
          role="img"
          aria-label="明度与饱和度分布"
        >
          <Mountain kind="luma" counts={hist.luma} shown={shown.luma} />
          <Mountain kind="sat" counts={hist.sat} shown={shown.sat} />
        </svg>
      ) : failed ? (
        <p className="lib-detail__muted">图片读取失败，无法显示曲线</p>
      ) : (
        /* 与图表同高，加载完替换时下面的内容不跳 */
        <div
          className="lib-detail-skeleton lib-tone__skeleton"
          role="status"
          aria-label="正在加载明度与饱和度分布"
        />
      )}
    </section>
  );
}

/** 写剪贴板；非安全上下文或被拒绝时退回 execCommand */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const focused = document.activeElement;
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    // 选中临时文本框会抢走焦点，还给原来的色块，键盘操作才接得上
    if (focused instanceof HTMLElement) focused.focus();
    return ok;
  }
}

/** 色板：平时只有色条；悬停或键盘聚焦时标题右侧显示色值，点击复制。换图时由外层 key 重置 */
export function PaletteSection({ item }: { item: LibraryIndexItem }) {
  const [active, setActive] = useState<{ hex: string; note: string } | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const copy = async (hex: string) => {
    if (!(await copyText(hex))) {
      toast("复制失败");
      return;
    }
    setCopied(hex);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(null), 1200);
  };

  /** 色块与高光 / 暗部共用：悬停、聚焦显示色值，点击复制 */
  const swatchProps = (rawHex: string, note: string) => {
    const hex = rawHex.toUpperCase();
    return {
      type: "button" as const,
      "aria-label": `复制色值 ${hex}，${note}`,
      onMouseEnter: () => setActive({ hex, note }),
      onMouseLeave: () => setActive(null),
      onFocus: () => setActive({ hex, note }),
      onBlur: () => setActive(null),
      onClick: () => void copy(hex),
    };
  };

  const ends = [
    { name: "高光", color: item.hiColor },
    { name: "暗部", color: item.loColor },
  ];

  return (
    <section className="lib-detail__section">
      <div className="lib-detail__card-head">
        <span className="lib-detail__label">色板</span>
        <span className="lib-palette__readout" aria-live="polite">
          {copied ? (
            <strong>已复制 {copied}</strong>
          ) : (
            active && (
              <>
                <strong>{active.hex}</strong> · {active.note}
              </>
            )
          )}
        </span>
      </div>
      {item.colors.length > 0 ? (
        <div className="lib-palette__strip">
          {item.colors.map((c, i) => (
            <button
              key={`${i}-${c.hex}`}
              {...swatchProps(
                c.hex,
                `${c.name ? `${c.name} · ` : ""}${(c.ratio * 100).toFixed(1)}%`,
              )}
              className="lib-palette__swatch"
              style={{
                flexGrow: Math.max(0.01, c.ratio * 100),
                background: c.hex,
              }}
            />
          ))}
        </div>
      ) : (
        <p className="lib-detail__muted">尚未分析</p>
      )}
      {(item.hiColor || item.loColor) && (
        <div className="lib-palette__ends">
          {ends.map(
            ({ name, color }) =>
              color && (
                <button
                  key={name}
                  {...swatchProps(color.hex, name)}
                  className="lib-palette__end"
                >
                  <span style={{ background: color.hex }} aria-hidden="true" />
                  {name} {color.hex.toUpperCase()}
                </button>
              ),
          )}
        </div>
      )}
    </section>
  );
}
