import { defineConfig } from "vite-plus";

// vite-plus 在本仓只做三件事：任务编排（vp run）、提交钩子（vp config / .vite-hooks）、CI（setup-vp）。
//
// 静态分析不走 `vp check`：它带自己那份 tsrs，和仓里钉的 tsrs 是两个类型检查事实源，
// 结论可能不一致。lint/fmt 的配置因此放在各自原生文件里（.oxlintrc.json / .oxfmtrc.json），
// 格式化器与类型检查器都用仓里钉的版本。
export default defineConfig({
  run: {
    tasks: {
      // 一条命令跑完静态检查 + 单测 + 隐私门禁 + dist 产物一致性（CI 与本地共用同一入口）。
      gate: {
        command: [
          "pnpm exec oxfmt --check",
          "pnpm lint",
          "pnpm check",
          "pnpm test",
          "pnpm check:privacy",
          "pnpm build:check",
        ],
        cache: false,
      },
      // 破坏点：改源码 → 指名用例必须红 → 复原。一次只能跑一个。
      "gate:breakpoints": { command: "pnpm check:breakpoints", cache: false },
      // 纪律检查：比工作区与 base 的差（收尾清单：src 行为变了要有测试与破坏点）。
      "gate:discipline": { command: "pnpm check:discipline", cache: false },
    },
  },
});
