import { create } from "zustand";
import { persist } from "zustand/middleware";

export type Theme = "dark" | "light";

interface ThemeState {
  theme: Theme;
  toggleTheme: () => void;
}

/**
 * 主题状态（§3.3：主题归 app/ 应用壳）。
 * 深色为默认（暗房玻璃外观，见 design.md §10）；选择经 localStorage 持久化，
 * 键名 `ystk-theme`——index.html 的防闪烁内联脚本依赖此键名。
 */
export const useThemeStore = create<ThemeState>()(
  persist(
    (set) => ({
      theme: "dark",
      toggleTheme: () =>
        set((s) => ({ theme: s.theme === "dark" ? "light" : "dark" })),
    }),
    { name: "ystk-theme" },
  ),
);
