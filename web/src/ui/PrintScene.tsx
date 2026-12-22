import "./controls.css";

/**
 * 空状态插画：五个模块共用同一片灰阶风景，每张的处理方式说明这个模块做什么，
 * 且每张只有一处荧光色：
 * canvas  = 照片贴在画布上，和便签连线（便签）
 * layout  = 同一张照片排成一页版面（主图的太阳）
 * library = 一版印样，框出一张（选框）
 * lab     = 前景的山由直方图柱子组成（最高的一根）
 * superres= 左半是像素块，右半是清晰原景（太阳）
 * 颜色全部取自 tokens 的 --scene-*。
 */
export type PrintSceneName = "canvas" | "layout" | "library" | "lab" | "superres";

const W = 240;
const H = 165;
/** 风景实际画得比画框宽，取景右移时右边仍有内容 */
const SPAN = 300;
const SUN = { x: 172, y: 50, r: 19 };

const far = (x: number) =>
  90 - 20 * Math.sin(x / 38 + 0.6) - 5 * Math.sin(x / 13);
const mid = (x: number) =>
  114 - 15 * Math.sin(x / 31 + 2.4) - 4 * Math.sin(x / 10 + 1);
const near = (x: number) => 143 - 9 * Math.sin(x / 46 + 4);

function ridge(f: (x: number) => number): string {
  let d = `M0 ${H}`;
  for (let x = 0; x <= SPAN; x += 4) d += `L${x} ${f(x).toFixed(1)}`;
  return `${d}L${SPAN} ${H}Z`;
}

const FAR = ridge(far);
const MID = ridge(mid);
const NEAR = ridge(near);

/** 某点落在风景的哪一层（像素块取色用） */
function layerAt(x: number, y: number): string {
  if (y > near(x)) return "is-near";
  if (y > mid(x)) return "is-mid";
  if (y > far(x)) return "is-far";
  return Math.hypot(x - SUN.x, y - SUN.y) < SUN.r ? "is-sun" : "is-sky";
}

function Landscape() {
  return (
    <>
      <rect className="is-sky" width={SPAN} height={H} />
      <circle className="is-sun" cx={SUN.x} cy={SUN.y} r={SUN.r} />
      <path className="is-far" d={FAR} />
      <path className="is-mid" d={MID} />
      <path className="is-near" d={NEAR} />
    </>
  );
}

/** 风景的一个取景框：view 是在原景里截取的范围 */
function Frame(props: {
  x: number;
  y: number;
  w: number;
  h: number;
  view: string;
  quiet?: boolean;
}) {
  return (
    <svg
      className={props.quiet ? "is-quiet" : undefined}
      x={props.x}
      y={props.y}
      width={props.w}
      height={props.h}
      viewBox={props.view}
      preserveAspectRatio="xMidYMid slice"
    >
      <Landscape />
    </svg>
  );
}

function LibraryScene() {
  const views = [
    "0 40 120 82", "110 14 120 82", "60 70 120 82",
    "130 60 110 76", "0 0 240 165", "20 84 118 81",
  ];
  return (
    <>
      <rect className="is-near" width={W} height={H} />
      {views.map((view, i) => (
        <Frame key={view} x={10 + (i % 3) * 75} y={i < 3 ? 16 : 87} w={70} h={62} view={view} quiet />
      ))}
      <rect className="is-ring" x="85" y="16" width="70" height="62" rx="5" />
    </>
  );
}

function LabScene() {
  const bars = Array.from({ length: 30 }, (_, i) => {
    const x = i * 8;
    const t = (i - 11) / 7;
    const u = (i - 23) / 4;
    const h = 14 + 82 * Math.exp(-t * t) + 46 * Math.exp(-u * u) + 5 * Math.sin(i * 1.9);
    return { x, h };
  });
  return (
    <>
      <rect className="is-sky" width={W} height={H} />
      <path className="is-far" d={FAR} />
      {bars.map((b, i) => (
        <rect key={b.x} className={i === 11 ? "is-mark" : "is-near"} x={b.x + 1} y={H - b.h} width={6} height={b.h} />
      ))}
      <polyline
        className="is-line"
        points={bars.map((b) => `${b.x + 4},${(H - b.h - 9).toFixed(1)}`).join(" ")}
      />
    </>
  );
}

function SuperResScene() {
  const cell = 15;
  const blocks = [];
  for (let y = 0; y < H; y += cell) {
    for (let x = 0; x < W / 2; x += cell) {
      blocks.push(
        <rect
          key={`${x}-${y}`}
          className={layerAt(x + cell / 2 + 60, y + cell / 2)}
          x={x}
          y={y}
          width={cell}
          height={cell}
          shapeRendering="crispEdges"
        />,
      );
    }
  }
  // 两半取同一片风景（整体右移 60），中缝对得上
  return (
    <>
      <svg width={W} height={H} viewBox={`60 0 ${W} ${H}`}>
        <Landscape />
      </svg>
      {blocks}
      <rect className="is-paper" x={W / 2 - 1.5} width="3" height={H} />
      <circle className="is-paper" cx={W / 2} cy={H / 2} r="9" />
    </>
  );
}

function LayoutScene() {
  return (
    <>
      <rect className="is-far" width={W} height={H} />
      <rect className="is-paper" x="20" y="14" width="200" height="137" />
      <Frame x={30} y={24} w={112} h={117} view="60 0 158 165" />
      <Frame x={150} y={24} w={60} h={44} view="0 50 120 88" quiet />
      <rect className="is-near" x="150" y="78" width="60" height="7" />
      {[92, 100, 108].map((y) => (
        <rect key={y} className="is-far" x="150" y={y} width={y === 108 ? 38 : 60} height="3" />
      ))}
      <rect className="is-near" x="150" y="123" width="18" height="18" />
      <rect className="is-mid" x="171" y="123" width="18" height="18" />
      <rect className="is-sky" x="192" y="123" width="18" height="18" />
    </>
  );
}

function CanvasScene() {
  return (
    <>
      <rect className="is-sky" width={W} height={H} />
      <path className="is-line" d="M112 62C150 40 150 118 178 104" />
      <g transform="rotate(-5 66 72)">
        <rect className="is-paper" x="18" y="28" width="98" height="86" />
        <Frame x={24} y={34} w={86} h={62} view="40 0 200 144" quiet />
      </g>
      <g transform="rotate(4 186 60)">
        <rect className="is-mark" x="152" y="26" width="58" height="46" />
        <rect className="is-near" x="160" y="36" width="42" height="4" />
        <rect className="is-near" x="160" y="46" width="30" height="4" />
      </g>
      <g transform="rotate(-3 184 122)">
        <rect className="is-paper" x="152" y="92" width="66" height="54" />
        <Frame x={157} y={97} w={56} h={36} view="0 60 140 90" quiet />
      </g>
    </>
  );
}

const SCENES: Record<PrintSceneName, () => JSX.Element> = {
  canvas: CanvasScene,
  layout: LayoutScene,
  library: LibraryScene,
  lab: LabScene,
  superres: SuperResScene,
};

export function PrintScene({
  scene,
  size = "md",
}: {
  scene: PrintSceneName;
  size?: "md" | "sm";
}) {
  const Scene = SCENES[scene];
  return (
    <div className={`ystk-print${size === "sm" ? " ystk-print--sm" : ""}`} aria-hidden="true">
      <svg className="ystk-print__scene" viewBox={`0 0 ${W} ${H}`}>
        <Scene />
      </svg>
    </div>
  );
}
