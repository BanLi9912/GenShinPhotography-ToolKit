/**
 * 超分 2x 的 Node 侧推理（onnxruntime-node）：CPU 档，以及实验性的 DirectML 加速。
 *
 * 原则是「结果正确优先」：DirectML 在不同显卡/驱动上无法逐一测试，所以每张图都先拿一块
 * 用 CPU 和 DirectML 各算一次，对不上、比 CPU 慢或出错都改用 CPU；之后 DirectML 的每块再核对平均亮度。
 *
 *   GET  /api/superres/gpus   → { ok, gpus: [{ index, key, vramMb }] }，每次重新列举
 *   POST /api/superres/check  请求体 = Float32 [3,h,w]，头 x-model、x-gpu（显卡 key，空 = 系统默认）
 *                             → { ok, useDml, reason, gpuKey, meanDiff, maxDiff, cpuMs, dmlMs }
 *   POST /api/superres/tile   同上，另加头 x-ep（dml | cpu）；x-gpu 填 check 返回的 gpuKey
 *                             → Uint8 [3,2h,2w]
 */
import { fork, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { listGpuAdapters, type GpuAdapter } from "./dxgiAdapters.js";

export type SuperResEp = "dml" | "cpu";

export interface SuperResCheck {
  ok: true;
  useDml: boolean;
  /** 不用 DirectML 的原因（给界面显示），使用时为空串 */
  reason: string;
  /** 实际检查的显卡；列举失败时为空串 */
  gpuKey: string;
  meanDiff: number | null;
  maxDiff: number | null;
  cpuMs: number | null;
  dmlMs: number | null;
}

interface TileResult {
  /** 2x 模型直接输出 0–255 的整数 */
  data: Uint8Array;
  outW: number;
  outH: number;
  ms: number;
}

interface NativeOptions {
  childPath?: string;
  /** 单次推理（含首次加载模型）的时限 */
  timeoutMs?: Record<SuperResEp, number>;
  platform?: NodeJS.Platform;
  listGpus?: () => Promise<GpuAdapter[]>;
}

/** 推理用的显卡；编号只在当次列举内有效，跨请求一律用 key */
type GpuTarget = Pick<GpuAdapter, "index" | "key">;
const DEFAULT_GPU: GpuTarget = { index: 0, key: "" };

const MODELS = new Set([
  "up2x-latest-no-denoise",
  "up2x-latest-denoise1x",
  "up2x-latest-denoise2x",
  "up2x-latest-denoise3x",
]);
/** 2x 模型的输入固定为 200×200 */
const TILE = 200;
const TILE_BYTES = 3 * TILE * TILE * 4;
/** 抽查容差（0–255 色阶）。180 块真实截图实测平均差 ≤ 0.1、最大差 ≤ 4，
 * 上限留一倍余量给其他显卡的舍入差异；DirectML 算错时平均差 60 以上 */
const MAX_MEAN_DIFF = 0.5;
const MAX_PIXEL_DIFF = 8;
/** 每块输出与输入的通道平均亮度允许差：超分不改变整体亮度 */
const MAX_BRIGHTNESS_SHIFT = 16;
const IDLE_EXIT_MS = 5 * 60 * 1000;

/** 单个后端的子进程：请求串行；超时或崩溃都会结束进程，下次使用时重建 */
class InferenceChild {
  private child: ChildProcess | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private idle: ReturnType<typeof setTimeout> | undefined;
  private nextId = 0;
  private readonly ep: SuperResEp;
  private readonly path: string;
  private readonly timeoutMs: number;

  constructor(ep: SuperResEp, path: string, timeoutMs: number) {
    this.ep = ep;
    this.path = path;
    this.timeoutMs = timeoutMs;
  }

  run(gpu: GpuTarget, model: string, file: string, data: Float32Array): Promise<TileResult> {
    const task = this.chain.then(() => this.runNow(gpu, model, file, data));
    this.chain = task.catch(() => {});
    return task;
  }

  private stop(child: ChildProcess): void {
    child.kill("SIGKILL");
    if (this.child !== child) return; // 已换成新进程，别误伤
    clearTimeout(this.idle);
    this.child = null;
  }

  private runNow(
    gpu: GpuTarget,
    model: string,
    file: string,
    data: Float32Array,
  ): Promise<TileResult> {
    clearTimeout(this.idle);
    // 空闲时退出的进程直接换新的，不算推理崩溃
    if (!this.child?.connected) {
      this.child = fork(this.path, [], {
        serialization: "advanced",
        execArgv: [],
      });
      this.child.on("error", () => {}); // 没有监听器的 error 事件会带崩本地服务
    }
    const child = this.child;
    const id = ++this.nextId;
    return new Promise<TileResult>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        child.off("message", onMessage);
        child.off("exit", onExit);
        child.off("error", onExit);
      };
      const fail = (message: string) => {
        cleanup();
        this.stop(child);
        reject(new InferenceCrash(message));
      };
      const timer = setTimeout(() => fail("推理超时"), this.timeoutMs);
      const onExit = () => fail("推理进程异常退出");
      const onMessage = (raw: unknown) => {
        const msg = raw as { id: number; ok: boolean; error?: string } & TileResult;
        if (msg.id !== id) return;
        cleanup();
        this.idle = setTimeout(() => this.stop(child), IDLE_EXIT_MS);
        this.idle.unref();
        if (msg.ok) resolve({ data: msg.data, outW: msg.outW, outH: msg.outH, ms: msg.ms });
        else reject(new Error(msg.error ?? "推理失败"));
      };
      child.on("message", onMessage);
      child.on("exit", onExit);
      child.on("error", onExit);
      child.send({ id, ep: this.ep, gpu, model, file, data, w: TILE, h: TILE }, (err) => {
        if (err) fail("推理进程无法通信");
      });
    });
  }
}

/** 崩溃 / 超时：区别于模型加载失败之类的普通错误 */
class InferenceCrash extends Error {}

/**
 * 输出类型与尺寸核对；DirectML 另核对整体亮度。CPU 是标准答案，不查亮度：
 * 逐像素棋盘之类的图，模型本来就会改变亮度。
 */
function assertPlausible(ep: SuperResEp, input: Float32Array, out: TileResult): void {
  const outPlane = 4 * TILE * TILE;
  if (
    !(out.data instanceof Uint8Array) ||
    out.outW !== 2 * TILE ||
    out.outH !== 2 * TILE ||
    out.data.length !== 3 * outPlane
  ) {
    throw new Error("输出类型或尺寸不对");
  }
  if (ep === "cpu") return;
  const inPlane = TILE * TILE;
  for (let c = 0; c < 3; c++) {
    let inSum = 0;
    let outSum = 0;
    for (let i = c * inPlane; i < (c + 1) * inPlane; i++) inSum += input[i];
    for (let i = c * outPlane; i < (c + 1) * outPlane; i++) outSum += out.data[i];
    const shift = Math.abs(outSum / outPlane - (inSum / inPlane) * 255);
    if (shift > MAX_BRIGHTNESS_SHIFT) throw new Error("输出亮度异常");
  }
}

function compare(a: Uint8Array, b: Uint8Array): { mean: number; max: number } {
  let sum = 0;
  let max = 0;
  for (let i = 0; i < a.length; i++) {
    const d = Math.abs(a[i] - b[i]);
    sum += d;
    if (d > max) max = d;
  }
  return { mean: sum / a.length, max };
}

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function createSuperResNative(webRoot: string, options: NativeOptions = {}) {
  const childPath = options.childPath ?? join(webRoot, "server/superresChild.mjs");
  const timeouts = options.timeoutMs ?? { dml: 30_000, cpu: 120_000 };
  const platform = options.platform ?? process.platform;
  const children = {
    dml: new InferenceChild("dml", childPath, timeouts.dml),
    cpu: new InferenceChild("cpu", childPath, timeouts.cpu),
  };
  const listGpus = options.listGpus ?? listGpuAdapters;
  let gpus: Promise<GpuAdapter[]> | null = null;
  let listing = false;
  /** 重新列举；进行中的不重复发起，失败按空列表处理 */
  function refreshGpus(): Promise<GpuAdapter[]> {
    if (gpus && listing) return gpus;
    listing = true;
    gpus = listGpus()
      .catch(() => [])
      .finally(() => {
        listing = false;
      });
    return gpus;
  }
  /**
   * 崩溃或超时过的显卡（key → 原因），本地服务重启前不再使用——反复触发驱动重置可能
   * 影响整台机器。按卡记录：一张出错不妨碍换另一张。
   */
  const blocked = new Map<string, string>();

  async function runTile(
    ep: SuperResEp,
    model: string,
    input: Float32Array,
    gpu = DEFAULT_GPU,
  ): Promise<TileResult> {
    const blockedReason = ep === "dml" ? blocked.get(gpu.key) : undefined;
    if (blockedReason) throw new Error(blockedReason);
    const file = join(webRoot, "public/superres-assets/models", `${model}.onnx`);
    if (!existsSync(file)) throw new Error("模型文件不存在");
    try {
      const out = await children[ep].run(gpu, model, file, input);
      assertPlausible(ep, input, out);
      return out;
    } catch (e) {
      if (ep === "dml" && e instanceof InferenceCrash) {
        blocked.set(gpu.key, `DirectML ${e.message}，重启本地服务前不再使用`);
      }
      throw e;
    }
  }

  /** gpuKey 为空或显卡已不在时用系统默认（DXGI 第一张） */
  async function check(
    model: string,
    input: Float32Array,
    gpuKey = "",
  ): Promise<SuperResCheck> {
    const list = platform === "win32" ? await (gpus ?? refreshGpus()) : [];
    const gpu = list.find((g) => g.key === gpuKey) ?? list[0] ?? DEFAULT_GPU;
    const result: SuperResCheck = {
      ok: true,
      useDml: false,
      reason: "",
      gpuKey: gpu.key,
      meanDiff: null,
      maxDiff: null,
      cpuMs: null,
      dmlMs: null,
    };
    if (platform !== "win32") return { ...result, reason: "DirectML 仅支持 Windows" };
    const blockedReason = blocked.get(gpu.key);
    if (blockedReason) return { ...result, reason: blockedReason };

    // CPU 是标准答案：它失败就没有依据，错误直接抛给调用方
    const cpu = await runTile("cpu", model, input);
    result.cpuMs = cpu.ms;
    let dml: TileResult;
    try {
      await runTile("dml", model, input, gpu); // 首次运行含预热，不计时
      dml = await runTile("dml", model, input, gpu);
    } catch (e) {
      return { ...result, reason: `DirectML 不可用（${messageOf(e)}）` };
    }
    const { mean, max } = compare(cpu.data, dml.data);
    result.dmlMs = dml.ms;
    result.meanDiff = mean;
    result.maxDiff = max;
    if (!(mean <= MAX_MEAN_DIFF && max <= MAX_PIXEL_DIFF)) {
      return {
        ...result,
        reason: `DirectML 结果与 CPU 不一致，平均差 ${mean.toFixed(2)}、最大差 ${max}`,
      };
    }
    if (dml.ms >= cpu.ms) return { ...result, reason: "这台机器上 CPU 更快" };
    return { ...result, useDml: true };
  }

  /** 处理 /api/superres/*；不是这里的路径返回 false */
  function handle(req: IncomingMessage, res: ServerResponse): boolean {
    const pathname = (req.url ?? "").split("?")[0];
    if (!/^\/api\/superres\/(gpus|check|tile)$/.test(pathname)) return false;
    const json = (status: number, body: unknown) => {
      res.statusCode = status;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify(body));
    };
    if (pathname === "/api/superres/gpus") {
      if (req.method !== "GET") {
        json(405, { ok: false, error: "仅支持 GET" });
        return true;
      }
      void refreshGpus().then((list) => json(200, { ok: true, gpus: list }));
      return true;
    }
    if (req.method !== "POST") {
      json(405, { ok: false, error: "仅支持 POST" });
      return true;
    }
    const model = String(req.headers["x-model"] ?? "");
    const ep = req.headers["x-ep"] === "dml" ? "dml" : "cpu";
    void (async () => {
      try {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of req as AsyncIterable<Buffer>) {
          size += chunk.length;
          if (size > TILE_BYTES) break;
          chunks.push(chunk);
        }
        if (!MODELS.has(model) || size !== TILE_BYTES) {
          json(400, { ok: false, error: "模型或图块尺寸非法" });
          return;
        }
        // 拷进新缓冲：Buffer 的起始偏移不保证 4 字节对齐
        const input = new Float32Array(3 * TILE * TILE);
        Buffer.from(input.buffer).set(Buffer.concat(chunks));
        const gpuKey = decodeURIComponent(String(req.headers["x-gpu"] ?? ""));
        if (pathname === "/api/superres/check") {
          json(200, await check(model, input, gpuKey));
          return;
        }
        // 抽查过的卡中途不见了就报错，不能悄悄换成没抽查过的另一张
        const list = ep === "dml" && gpuKey ? await (gpus ?? refreshGpus()) : [];
        const gpu = gpuKey ? list.find((g) => g.key === gpuKey) : DEFAULT_GPU;
        if (ep === "dml" && !gpu) throw new Error("选定的显卡已不可用");
        const out = await runTile(ep, model, input, gpu);
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/octet-stream");
        res.end(Buffer.from(out.data.buffer, out.data.byteOffset, out.data.byteLength));
      } catch (e) {
        json(500, { ok: false, error: messageOf(e) });
      }
    })();
    return true;
  }

  return { check, runTile, handle };
}
