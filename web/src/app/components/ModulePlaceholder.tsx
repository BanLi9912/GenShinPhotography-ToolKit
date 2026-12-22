import type { ModuleInfo } from "../modules";
import { PrintScene } from "../../ui/PrintScene";
import type { PrintSceneName } from "../../ui/PrintScene";

/**
 * 模块空状态占位页（§6.4：不允许大白屏）。
 * 展示模块编号、名称与定位，待各模块按路线图落地后替换。
 */
export function ModulePlaceholder({ module }: { module: ModuleInfo }) {
  return (
    <section className="ystk-empty">
      <div className="ystk-empty__body">
        <PrintScene scene={module.id as PrintSceneName} />
        <h1 className="ystk-empty__title">{module.name}还在搭建</h1>
        <p className="ystk-empty__hint">{module.tagline}</p>
      </div>
    </section>
  );
}
