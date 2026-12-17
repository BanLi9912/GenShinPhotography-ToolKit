import { useSyncExternalStore } from "react";
import * as visualStore from "../search/visual/store";
import { useLibraryStore } from "../store";

/** 侧栏图标轨与收起态状态微胶囊共用的实时摘要 Hook（与 VisionWidget 同源读取 store） */
export function useVisionSummary() {
  const vision = useLibraryStore((s) => s.vision);
  const visionPending = useLibraryStore((s) => s.visionPending);
  const visionBatchRequest = useLibraryStore((s) => s.visionBatchRequest);
  const items = useLibraryStore((s) => s.items);
  const scan = useLibraryStore((s) => s.scan);
  const analysis = useLibraryStore((s) => s.analysis);
  const tagger = useLibraryStore((s) => s.tagger);
  const visStatus = useSyncExternalStore(
    visualStore.subscribeVisualStatus,
    visualStore.getVisualStatus,
  );

  const { running, total, done, failed, cost, blockedReason, abortReason } = vision;
  const jobKind: "scan" | "analysis" | "tagger" | "visual" | null = scan.running
    ? "scan"
    : analysis.running
      ? "analysis"
      : tagger.running
        ? "tagger"
        : visStatus.syncing
          ? "visual"
          : null;
  const jobPct =
    jobKind === "scan"
      ? scan.total > 0
        ? Math.min(100, Math.round((scan.done / scan.total) * 100))
        : 0
      : jobKind === "analysis"
        ? analysis.total > 0
          ? Math.min(100, Math.round((analysis.done / analysis.total) * 100))
          : 0
        : jobKind === "tagger"
          ? tagger.total > 0
            ? Math.min(100, Math.round((tagger.done / tagger.total) * 100))
            : 0
          : jobKind === "visual"
            ? visStatus.pending > 0
              ? Math.min(100, Math.round((visStatus.done / visStatus.pending) * 100))
              : 0
            : 0;
  const pct =
    jobKind !== null
      ? jobPct
      : running
        ? total > 0
          ? Math.min(100, Math.round((done / total) * 100))
          : 0
        : total > 0
          ? Math.min(100, Math.round((done / total) * 100))
          : 0;

  const isBusy = jobKind !== null || running;
  const needsConfirm = visionPending || visionBatchRequest !== null;
  const hasError = !isBusy && !needsConfirm && (failed > 0 || blockedReason !== null);
  const allDoneOk =
    jobKind === null &&
    !running &&
    !blockedReason &&
    !visionPending &&
    total > 0 &&
    done + failed === total &&
    failed === 0;

  const shortText =
    jobKind === "scan"
      ? scan.total > 0
        ? `扫描 ${scan.done}/${scan.total}`
        : `已扫 ${scan.done} 张`
      : jobKind === "analysis"
        ? `${analysis.stage === "thumbs" ? "缩略图" : "分析"} ${analysis.done}/${analysis.total}`
        : jobKind === "tagger"
          ? `角色 ${tagger.done}/${tagger.total}`
          : jobKind === "visual"
            ? `向量 ${visStatus.done}/${visStatus.pending}`
            : visionBatchRequest !== null
              ? `批量识图 · ${visionBatchRequest.ids.length} 张`
              : visionPending
                ? "待识图确认"
                : running
                  ? `识图 ${done}/${total}`
                  : blockedReason
                    ? "识图未启动"
                    : done + failed < total
                      ? abortReason
                        ? `已中止 · ${abortReason}`
                        : `已中止 ${done}/${total}`
                      : failed > 0
                        ? `识图失败 ${failed}`
                        : `已识图 ${items.filter((i) => (i.visionVersion ?? 0) >= 1).length}/${items.length}`;

  const dotCls = isBusy
    ? " is-running"
    : needsConfirm
      ? " is-pending"
      : hasError
        ? " is-error"
        : allDoneOk
          ? " is-ok"
          : "";

  return {
    isBusy,
    needsConfirm,
    hasError,
    allDoneOk,
    showMiniPill: isBusy || needsConfirm || hasError,
    pct,
    shortText,
    dotCls,
    costAmount: cost.amount.toFixed(2),
  };
}
