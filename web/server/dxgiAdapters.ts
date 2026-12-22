/**
 * 列出本机显卡，编号与 DirectML 的 deviceId 一致（都按 DXGI EnumAdapters 的顺序）。
 *
 * onnxruntime-node 不提供列举接口，WMI 的顺序又与 DXGI 无关，所以用系统自带的
 * PowerShell 直接调 DXGI。拿不到时返回空数组，调用方按「系统默认显卡」处理。
 */
import { execFile } from "node:child_process";
import { join } from "node:path";

export interface GpuAdapter {
  /** DirectML deviceId；接显示器、改系统设置后可能变化，不要拿它做持久化 */
  index: number;
  /** 持久化用的标识：显卡名，同名的第二张起加「 #2」 */
  key: string;
  /** 专用显存（MB）；核显通常很小 */
  vramMb: number;
}

const SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class YstkDxgi {
  [DllImport("dxgi.dll")] static extern int CreateDXGIFactory1(ref Guid riid, out IntPtr factory);
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct Desc1 {
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string Description;
    public uint VendorId, DeviceId, SubSysId, Revision;
    public UIntPtr DedicatedVideo, DedicatedSystem, SharedSystem;
    public long Luid; public uint Flags;
  }
  delegate int EnumAdapters1(IntPtr self, uint index, out IntPtr adapter);
  delegate int GetDesc1(IntPtr self, out Desc1 desc);
  static T Method<T>(IntPtr obj, int slot) {
    IntPtr table = Marshal.ReadIntPtr(obj);
    return (T)(object)Marshal.GetDelegateForFunctionPointer(Marshal.ReadIntPtr(table, slot * IntPtr.Size), typeof(T));
  }
  public static void Print() {
    Guid iid = new Guid("770aae78-f26f-4dba-a829-253c83d1b387"); IntPtr factory, adapter;
    if (CreateDXGIFactory1(ref iid, out factory) != 0) return;
    EnumAdapters1 next = Method<EnumAdapters1>(factory, 12);
    for (uint i = 0; next(factory, i, out adapter) == 0; i++) {
      Desc1 d;
      if (Method<GetDesc1>(adapter, 10)(adapter, out d) == 0)
        Console.WriteLine(i + "|" + d.Flags + "|" + (d.DedicatedVideo.ToUInt64() >> 20) + "|" + d.Description);
      Marshal.Release(adapter);
    }
    Marshal.Release(factory);
  }
}
'@
[YstkDxgi]::Print()
`;

/** 解析「编号|标志|显存MB|名称」；标志非 0 的是软件渲染或远程适配器，不列出 */
export function parseAdapters(text: string): GpuAdapter[] {
  const seen = new Map<string, number>();
  const gpus: GpuAdapter[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^(\d+)\|(\d+)\|(\d+)\|(.+)$/.exec(line.trim());
    if (!match || match[2] !== "0") continue;
    const name = match[4].trim();
    const nth = (seen.get(name) ?? 0) + 1;
    seen.set(name, nth);
    gpus.push({
      index: Number(match[1]),
      key: nth > 1 ? `${name} #${nth}` : name,
      vramMb: Number(match[3]),
    });
  }
  return gpus;
}

export function listGpuAdapters(): Promise<GpuAdapter[]> {
  if (process.platform !== "win32") return Promise.resolve([]);
  const powershell = join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32/WindowsPowerShell/v1.0/powershell.exe",
  );
  // EncodedCommand 要求 UTF-16LE；免去写临时脚本文件和执行策略限制
  const encoded = Buffer.from(SCRIPT, "utf16le").toString("base64");
  return new Promise((resolve) => {
    execFile(
      powershell,
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
      { windowsHide: true, timeout: 15_000 },
      (err, stdout) => resolve(err ? [] : parseAdapters(stdout)),
    );
  });
}
