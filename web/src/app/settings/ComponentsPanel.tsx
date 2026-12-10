/**
 * 设置中心 → 通用 · 模块组件（2026-09-16 用户需求）：
 *
 * 一处看清「跑起来需要什么、可选模型装没装」，并让两条可选安装线可以真的点。
 *
 *   - 状态来自 dev server 中间件 `GET /api/components`（Node 侧读盘 + 读 process.version）；
 *   - 浏览器侧自测（Chromium / WebGPU / Ollama）始终本地做，所以 `vite preview` 或生产
 *     静态站点下中间件 404 时，面板降级为「仅浏览器侧检查」，中间件组各行显示「未知」；
 *   - **必需组（Node / 依赖 / 2x 资产）只显示状态，不提供安装动作**——那是
 *     `scripts/install.bat` 的职责，按钮 disabled 预留；
 *   - 可选组两条线是真按钮：POST `/api/components/install` `{ target }`。
 *
 * 许可口径：两条线都只从权利人官方渠道下载（Kim2091 的 HuggingFace / bilibili 的
 * ModelScope），我们不分发任何权重字节；Kim2091 系 CC BY-NC-SA 4.0（非商用）。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { confirmDialog } from "../../ui/confirm";
import { toast } from "../../ui/toast";

interface LocalInstallProgress {
  running: boolean;
  file: string;
  fileIndex: number;
  fileCount: number;
  receivedBytes: number;
  totalBytes: number;
  percent: number;
  stage: string;
  error: string | null;
  updatedAt: number;
}

/** 中间件 GET /api/components 的响应（字段与 vite.config.ts 的 ComponentsReport 对齐） */
interface ComponentsReport {
  node: { ok: boolean; version: string; path: string; required: string };
  deps: { ok: boolean; missing: string[] };
  superres2x: { ok: boolean; missing: string[] };
  superresPro: { ok: boolean; installed: string[]; missing: string[] };
  textureFastPath: boolean;
  textureMissing: string[];
  cuganMissing: string[];
  assetsDir: string;
  srModelsDir: string;
  localModelsDir?: string;
  animeTagger?: {
    ok: boolean;
    missing: string[];
    modelBytes: number;
    activeEp: "dml" | "cpu" | null;
    ortAvailable: boolean;
  };
  visualEncoder?: {
    ok: boolean;
    missing: string[];
    modelBytes: number;
    modelFile: string | null;
    activeEp: "dml" | "cpu" | null;
    ortAvailable: boolean;
  };
  installable: {
    deps: boolean;
    node: boolean;
    superres2x: boolean;
    texture: boolean;
    cugan: boolean;
    animeTagger?: boolean;
    visualEncoder?: boolean;
  };
}

/** 浏览器侧自测结果（不依赖 dev server） */
interface BrowserChecks {
  chromium: boolean;
  webgpu: boolean;
  ollama: boolean | null; // null = 还在探测
}

const FETCH_TIMEOUT_MS = 3000;
const OLLAMA_TIMEOUT_MS = 2000;
const OLLAMA_ENDPOINT = "http://localhost:11434"; // 与 vision/settings.ts 的默认端点一致

/** 三态徽章：ok = 绿 / bad = 红 / unknown = 灰（只用 token，零硬编码色值） */
type BadgeTone = "ok" | "bad" | "unknown";

function Badge({ tone, text }: { tone: BadgeTone; text: string }) {
  return <span className={`sc-cmp__badge is-${tone}`}>{text}</span>;
}

/** 一行组件：徽章 + 名称 + 说明 + 可选动作 */
function Row({
  name,
  tone,
  text,
  detail,
  action,
}: {
  name: string;
  tone: BadgeTone;
  text: string;
  detail?: string;
  action?: ReactNode;
}) {
  return (
    <li className="sc-cmp__row">
      <div className="sc-cmp__main">
        <span className="sc-cmp__name">{name}</span>
        <Badge tone={tone} text={text} />
        {detail && <span className="sc-cmp__detail">{detail}</span>}
      </div>
      {action && <div className="sc-cmp__ops">{action}</div>}
    </li>
  );
}

export function ComponentsPanel() {
  const [report, setReport] = useState<ComponentsReport | null>(null);
  /** 中间件是否可达（false = 降级为仅浏览器侧检查） */
  const [serverUp, setServerUp] = useState<boolean | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkingMsg, setCheckingMsg] = useState("");
  const [browser, setBrowser] = useState<BrowserChecks>({
    chromium: false,
    webgpu: false,
    ollama: null,
  });
  /** 正在跑的安装目标（区分为按钮态） */
  const [installing, setInstalling] = useState<
    "texture" | "cugan" | "animeTagger" | "visualEncoder" | null
  >(null);
  /** 流式下载进度（Camie Tagger v2 / SigLIP 2） */
  const [localInstall, setLocalInstall] = useState<{
    animeTagger: LocalInstallProgress;
    visualEncoder: LocalInstallProgress;
  } | null>(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  /** 浏览器侧自测：Chromium 判定 / WebGPU 能力 / Ollama 连通 */
  const runBrowserChecks = useCallback(async () => {
    const ua = navigator.userAgent;
    const chromium = /Chrome\/|Chromium\/|Edg\//.test(ua) && !/Firefox\//.test(ua);
    const webgpu = typeof navigator !== "undefined" && "gpu" in navigator;
    if (alive.current) setBrowser((b) => ({ ...b, chromium, webgpu }));
    try {
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), OLLAMA_TIMEOUT_MS);
      const res = await fetch(`${OLLAMA_ENDPOINT}/api/tags`, { signal: controller.signal });
      window.clearTimeout(timer);
      if (alive.current) setBrowser((b) => ({ ...b, ollama: res.ok }));
    } catch {
      if (alive.current) setBrowser((b) => ({ ...b, ollama: false }));
    }
  }, []);

  /** 中间件状态查询（3s 超时；失败即降级） */
  const fetchReport = useCallback(async () => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch("/api/components", { signal: controller.signal });
      window.clearTimeout(timer);
      // vite preview / 静态站点会被 SPA 回退成 index.html（200 + text/html），
      // 单看 res.ok 是分辨不出来的，必须同时看 content-type。
      const type = res.headers.get("content-type") ?? "";
      if (!res.ok || !type.includes("application/json")) throw new Error("no middleware");
      const data = (await res.json()) as ComponentsReport;
      if (!alive.current) return;
      setReport(data);
      setServerUp(true);
    } catch {
      window.clearTimeout(timer);
      if (!alive.current) return;
      setReport(null);
      setServerUp(false);
    }
  }, []);

  const recheck = useCallback(
    async (withMessage: boolean) => {
      setChecking(true);
      if (withMessage) setCheckingMsg("重新检测中…");
      await Promise.all([fetchReport(), runBrowserChecks()]);
      if (!alive.current) return;
      setChecking(false);
      setCheckingMsg("");
    },
    [fetchReport, runBrowserChecks],
  );

  useEffect(() => {
    void recheck(false);
  }, [recheck]);

  /** 轮询本地 ONNX 模型流式下载进度（有下载在进行时每 1s 刷新一次，完成后自动 recheck） */
  const pollInstallStatus = useCallback(async () => {
    try {
      const res = await fetch("/api/components/install-status");
      const ct = res.headers.get("content-type") ?? "";
      if (!res.ok || !ct.includes("application/json")) return;
      const data = (await res.json()) as {
        ok?: boolean;
        install?: {
          animeTagger: LocalInstallProgress;
          visualEncoder: LocalInstallProgress;
        };
      };
      if (!alive.current || !data.ok || !data.install) return;
      setLocalInstall(data.install);
    } catch {
      /* 忽略轮询失败 */
    }
  }, []);

  useEffect(() => {
    if (!serverUp) return;
    void pollInstallStatus();
  }, [serverUp, pollInstallStatus]);

  const anyLocalRunning =
    !!localInstall?.animeTagger.running || !!localInstall?.visualEncoder.running;

  useEffect(() => {
    if (!anyLocalRunning) return;
    const timer = window.setInterval(() => {
      void pollInstallStatus();
    }, 1000);
    return () => window.clearInterval(timer);
  }, [anyLocalRunning, pollInstallStatus]);

  const prevLocalRunning = useRef(false);
  useEffect(() => {
    if (prevLocalRunning.current && !anyLocalRunning) {
      void fetchReport();
    }
    prevLocalRunning.current = anyLocalRunning;
  }, [anyLocalRunning, fetchReport]);

  /** 可选模型线的安装动作 */
  const install = (
    target: "texture" | "cugan" | "animeTagger" | "visualEncoder",
  ) => {
    const title =
      target === "texture"
        ? "安装纹理保全模型"
        : target === "cugan"
          ? "安装 CUGAN 3x/4x 模型"
          : target === "animeTagger"
            ? "安装二次元角色识别模型（Camie Tagger v2）"
            : "安装视觉图像向量模型（SigLIP 2）";
    const message =
      target === "texture"
        ? "将安装纹理保全线的两个模型：1x-SuperScale（抗锯齿）+ AnimeSharpV4 2x（纹理锐化）\n\n· 体积：约 33MB + 8.5MB 原始权重（另需 Python 转换工具链，首次约 200MB）\n· 来源：模型作者 Kim2091 的官方渠道（HuggingFace 官方 safetensors + GitHub Release）\n· 流程：作者未提供可直接用的 ONNX，两个模型都在本地转换（convert.py 自带数值校验）\n· 许可：CC BY-NC-SA 4.0（非商用、仅本地使用，请勿再分发）\n· 安装**在后台运行**（不会弹窗口），完成后回到本面板点「重新检测」查看结果"
        : target === "cugan"
          ? "将安装 Real-CUGAN 3x/4x 全部六档模型（含 Python 转换工具链）：\n\n· 体积：约 1GB+（torch CPU 轮子约 200MB + 权重约 60MB）\n· 耗时：10-30 分钟\n· 流程：装 Python（已装则跳过）→ 隔离 venv + torch → 从 bilibili 官方 ModelScope 渠道下载 6 个 .pth → 本地转换（自带数值校验）\n· 权重本地转换、本地使用，我们不分发任何权重文件\n· 安装**在后台运行**（不会弹窗口），可随时查看日志文件跟进；完成后回到本面板点「重新检测」查看结果"
          : target === "animeTagger"
            ? "将直接下载 Camie Tagger v2 官方 ONNX 模型与 7 万+ 标签词表（无需 Python）：\n\n· 体积：约 789MB（模型）+ 词表 JSON\n· 来源：HuggingFace Camais03/camie-tagger-v2（优先走 hf-mirror 镜像，失败自动回退官方）\n· 用途：零云端费用补标存量图库二次元角色/作品，以及新图 VLM 识图前先验上下文注入\n· 运行：本地 Node onnxruntime-node（DirectML GPU 优先 / CPU 自动回退）\n· 下载过程可在本面板实时查看百分比进度"
            : "将直接下载 SigLIP 2 Base Patch16-384 视觉编码器 ONNX 模型（无需 Python）：\n\n· 体积：约 204MB（FP16 轻量版，不可用时自动回退 373MB FP32 版）\n· 来源：HuggingFace onnx-community/siglip2-base-patch16-384-ONNX（镜像优先）\n· 用途：支持「标 1~2 张一键捞同角色批量打标」兜底，并升级多轮视觉逼近为图文双向量融合\n· 下载过程可在本面板实时查看百分比进度";
    void confirmDialog({
      title,
      message,
      confirmText: "开始安装",
    }).then((ok) => {
      if (!ok) return;
      void (async () => {
        setInstalling(target);
        try {
          const res = await fetch("/api/components/install", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ target }),
          });
          const data = (await res.json()) as {
            ok?: boolean;
            reason?: string;
            error?: string;
            message?: string;
            mode?: string;
            log?: string;
          };
          if (!res.ok || !data.ok) {
            toast(data.reason ?? data.error ?? "安装启动失败");
            return;
          }
          if (data.mode === "stream") {
            void pollInstallStatus();
            toast(data.message ?? "已开始下载模型");
          } else if (data.mode === "script" && data.log) {
            toast(`安装已在后台启动，日志：${data.log}`);
          } else {
            toast(data.message ?? "已启动安装");
          }
        } catch {
          toast("安装请求失败：开发服务器未运行？");
        } finally {
          if (alive.current) setInstalling(null);
        }
      })();
    });
  };

  const tone = (ok: boolean | null): BadgeTone => (ok === null ? "unknown" : ok ? "ok" : "bad");

  /** 必需组四行的后端状态（serverUp=false 时全部「未知」） */
  const nodeOk = serverUp ? !!report?.node.ok : null;
  const depsOk = serverUp ? !!report?.deps.ok : null;
  const asset2xOk = serverUp ? !!report?.superres2x.ok : null;
  const textureOk = serverUp ? report?.textureMissing.length === 0 : null;
  const cuganOk = serverUp ? report?.cuganMissing.length === 0 : null;
  const taggerOk = serverUp ? !!report?.animeTagger?.ok : null;
  const visualOk = serverUp ? !!report?.visualEncoder?.ok : null;
  const taggerProg = localInstall?.animeTagger;
  const visualProg = localInstall?.visualEncoder;

  const fmtMb = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(0)} MB`;

  const disabledAction = (label: string, title = "后续版本提供") => (
    <button type="button" className="sc-cmp__btn" disabled title={title}>
      {label}
    </button>
  );

  return (
    <section className="sc-cmp">
      <div className="sc-cmp__head">
        <span className="sc-cmp__title">模块组件</span>
        <button
          type="button"
          className="sc-cmp__btn sc-cmp__btn--ghost"
          disabled={checking}
          onClick={() => void recheck(true)}
        >
          {checking ? checkingMsg || "检测中…" : "重新检测"}
        </button>
      </div>

      {serverUp === false && (
        <p className="sc-cmp__notice">
          组件检测需要开发服务器运行（npm run dev / start-web.bat）；当前环境仅显示浏览器侧检查。
        </p>
      )}

      {/* --- 必需组 --- */}
      <div className="sc-cmp__group-title">必需组件</div>
      <ul className="sc-cmp__list">
        <Row
          name="便携 Node 运行时"
          tone={tone(nodeOk)}
          text={nodeOk === null ? "未知" : nodeOk ? "已就绪" : "缺失/版本不符"}
          detail={
            report
              ? `${report.node.version}（需 ${report.node.required}）`
              : "需 Node ^20.19.0 || >=22.12.0"
          }
          action={disabledAction("安装")}
        />
        <Row
          name="npm 依赖"
          tone={tone(depsOk)}
          text={depsOk === null ? "未知" : depsOk ? "已就绪" : "缺失"}
          detail={
            report && !report.deps.ok && report.deps.missing.length > 0
              ? `缺：${report.deps.missing.join(" / ")}`
              : "web/node_modules（vite / onnxruntime-web / upscalejs）"
          }
          action={disabledAction("安装")}
        />
        <Row
          name="超分 2x 资产"
          tone={tone(asset2xOk)}
          text={asset2xOk === null ? "未知" : asset2xOk ? "已就绪" : "缺失"}
          detail={
            report && !report.superres2x.ok && report.superres2x.missing.length > 0
              ? `缺 ${report.superres2x.missing.length} 个文件（npm run predev 生成）`
              : "public/superres-assets（ORT 运行时 + 2x 四档，predev 生成）"
          }
          action={disabledAction("安装")}
        />
        <Row
          name="Chromium 浏览器"
          tone={tone(browser.chromium)}
          text={browser.chromium ? "已就绪" : "不满足"}
          detail="图库选文件夹用 FSA，需 Chromium 系（Chrome/Edge）+ localhost 或 https"
          action={disabledAction("安装", "浏览器请自行安装")}
        />
      </ul>

      {/* --- 可选组 --- */}
      <div className="sc-cmp__group-title">可选模型组件</div>
      <ul className="sc-cmp__list">
        <Row
          name="二次元角色识别"
          tone={tone(taggerOk)}
          text={
            taggerProg?.running
              ? `下载中 ${taggerProg.percent}%`
              : taggerOk === null
                ? "未知"
                : taggerOk
                  ? "已就绪"
                  : "未安装"
          }
          detail={
            taggerProg?.running
              ? `${taggerProg.stage}${taggerProg.totalBytes > 0 ? `（${fmtMb(taggerProg.receivedBytes)} / ${fmtMb(taggerProg.totalBytes)}）` : ""}`
              : taggerProg?.error
                ? `上次下载失败：${taggerProg.error}`
                : taggerOk
                  ? `Camie Tagger v2（${fmtMb(report?.animeTagger?.modelBytes ?? 0)}${report?.animeTagger?.activeEp ? ` · ${report.animeTagger.activeEp.toUpperCase()}` : ""}，零费用补标与 VLM 先验）`
                  : "Camie Tagger v2 ONNX（约 789MB，覆盖 7 万+ 二次元角色/作品标签，免 Python）"
          }
          action={
            taggerOk ? (
              <button type="button" className="sc-cmp__btn" disabled title="已安装">
                已安装
              </button>
            ) : (
              <button
                type="button"
                className="sc-cmp__btn"
                disabled={!serverUp || installing === "animeTagger" || !!taggerProg?.running}
                onClick={() => install("animeTagger")}
                title={!serverUp ? "需要本地服务" : "从 HuggingFace 镜像流式下载 Camie Tagger v2"}
              >
                {taggerProg?.running
                  ? `${taggerProg.percent}%`
                  : installing === "animeTagger"
                    ? "启动中…"
                    : "安装"}
              </button>
            )
          }
        />
        <Row
          name="视觉图像向量"
          tone={tone(visualOk)}
          text={
            visualProg?.running
              ? `下载中 ${visualProg.percent}%`
              : visualOk === null
                ? "未知"
                : visualOk
                  ? "已就绪"
                  : "未安装"
          }
          detail={
            visualProg?.running
              ? `${visualProg.stage}${visualProg.totalBytes > 0 ? `（${fmtMb(visualProg.receivedBytes)} / ${fmtMb(visualProg.totalBytes)}）` : ""}`
              : visualProg?.error
                ? `上次下载失败：${visualProg.error}`
                : visualOk
                  ? `SigLIP 2 Vision（${fmtMb(report?.visualEncoder?.modelBytes ?? 0)}${report?.visualEncoder?.activeEp ? ` · ${report.visualEncoder.activeEp.toUpperCase()}` : ""}，捞同角色与视觉逼近融合）`
                  : "SigLIP 2 Base 384 FP16（约 204MB，用于标 1~2 张捞同角色与双轨视觉逼近，免 Python）"
          }
          action={
            visualOk ? (
              <button type="button" className="sc-cmp__btn" disabled title="已安装">
                已安装
              </button>
            ) : (
              <button
                type="button"
                className="sc-cmp__btn"
                disabled={!serverUp || installing === "visualEncoder" || !!visualProg?.running}
                onClick={() => install("visualEncoder")}
                title={!serverUp ? "需要本地服务" : "从 HuggingFace 镜像流式下载 SigLIP 2 Vision"}
              >
                {visualProg?.running
                  ? `${visualProg.percent}%`
                  : installing === "visualEncoder"
                    ? "启动中…"
                    : "安装"}
              </button>
            )
          }
        />
        <Row
          name="纹理保全线"
          tone={tone(textureOk)}
          text={textureOk === null ? "未知" : textureOk ? "已就绪" : "未安装"}
          detail={
            textureOk === null
              ? "1x-SuperScale + AnimeSharpV4 2x"
              : textureOk
                ? "1x-SuperScale + AnimeSharpV4 2x（约 34MB）"
                : "1x-SuperScale + AnimeSharpV4 2x（约 34MB，来自模型作者官方渠道，本地转换）"
          }
          action={
            textureOk ? (
              <button type="button" className="sc-cmp__btn" disabled title="已安装">
                已安装
              </button>
            ) : (
              <button
                type="button"
                className="sc-cmp__btn"
                disabled={!serverUp || installing === "texture"}
                onClick={() => install("texture")}
                title={
                  !serverUp
                    ? "需要开发服务器"
                    : "会运行 scripts\\install.bat /texture（作者未提供可用 ONNX，改走官方 safetensors 本地转换）"
                }
              >
                {installing === "texture" ? "启动中…" : "安装"}
              </button>
            )
          }
        />
        <Row
          name="CUGAN 3x/4x 线"
          tone={tone(cuganOk)}
          text={cuganOk === null ? "未知" : cuganOk ? "已就绪" : "未安装"}
          detail={
            cuganOk === null
              ? "Real-CUGAN 3x/4x 六档（约 1GB+，含 Python 工具链）"
              : cuganOk
                ? "Real-CUGAN 3x/4x 六档（no-denoise / denoise3x / conservative）"
                : "Real-CUGAN 3x/4x 六档（约 1GB+，含 Python 工具链，10-30 分钟）"
          }
          action={
            cuganOk ? (
              <button type="button" className="sc-cmp__btn" disabled title="已安装">
                已安装
              </button>
            ) : (
              <button
                type="button"
                className="sc-cmp__btn"
                disabled={!serverUp || installing === "cugan"}
                onClick={() => install("cugan")}
                title={!serverUp ? "需要开发服务器" : "运行 scripts\\install.bat /cugan"}
              >
                {installing === "cugan" ? "启动中…" : "安装"}
              </button>
            )
          }
        />
        <Row
          name="Ollama 向量引擎"
          tone={browser.ollama === null ? "unknown" : browser.ollama ? "ok" : "unknown"}
          text={
            browser.ollama === null ? "检测中…" : browser.ollama ? "已就绪" : "未运行"
          }
          detail={
            browser.ollama
              ? `${OLLAMA_ENDPOINT}（向量搜索可用）`
              : "未运行不影响使用：向量搜索会自动回落词典引擎（本面板不代装）"
          }
        />
        <Row
          name="WebGPU 加速"
          tone={browser.webgpu ? "ok" : "bad"}
          text={browser.webgpu ? "可用" : "不可用"}
          detail={
            browser.webgpu
              ? "超分优先走 GPU，失败自动回落 WASM"
              : "浏览器不支持 WebGPU，超分走 WASM（CPU）"
          }
        />
      </ul>

      {report && (
        <p className="sc-cmp__paths" title={`${report.srModelsDir} / ${report.assetsDir}`}>
          产物目录：{report.srModelsDir}
        </p>
      )}
    </section>
  );
}
