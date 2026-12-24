import { defineConfig } from "rolldown";

// 八个入口：
//   dist/mcp.js            MCP stdio server（带 shebang，SDK 全打包，pi-dispatch mcp 透传）
//   dist/index.js          pi 派发扩展（宿主提供 @earendil-works/*，不能打进产物）
//   dist/audit-extension.js pi 原生审计扩展（session_audit 工具 + /audit 命令）
//   dist/audit.js          会话审计的库面
//   dist/pi-dispatch.js    门面 CLI（带 shebang，package.json 的 bin 指向它）
//   dist/session-audit.js  CLI（带 shebang，package.json 的 bin 指向它）
//   dist/playbook.js       playbook CLI（带 shebang，package.json 的 bin 指向它）
//   dist/pi-dispatch-config.js  config CLI（带 shebang，package.json 的 bin 指向它）
// src/index.ts 不 import 审计模块——dist/index.js 必须逐字节不变。
export default defineConfig([
  {
    input: "src/index.ts",
    platform: "node",
    external: [/^@earendil-works\//, "@ast-grep/napi"],
    output: { file: "dist/index.js", format: "esm" },
  },
  {
    input: "src/audit/index.ts",
    platform: "node",
    output: { file: "dist/audit.js", format: "esm" },
  },
  {
    input: "src/bin/pi-dispatch.ts",
    platform: "node",
    output: {
      file: "dist/pi-dispatch.js",
      format: "esm",
      banner: "#!/usr/bin/env node",
    },
  },
  {
    input: "src/bin/session-audit.ts",
    platform: "node",
    output: {
      file: "dist/session-audit.js",
      format: "esm",
      banner: "#!/usr/bin/env node",
    },
  },
  {
    input: "src/bin/playbook.ts",
    platform: "node",
    output: {
      file: "dist/playbook.js",
      format: "esm",
      banner: "#!/usr/bin/env node",
    },
  },
  {
    input: "src/audit-extension.ts",
    platform: "node",
    external: [/^@earendil-works\//, "@ast-grep/napi"],
    output: { file: "dist/audit-extension.js", format: "esm" },
  },
  {
    input: "src/bin/mcp.ts",
    platform: "node",
    output: {
      file: "dist/mcp.js",
      format: "esm",
      banner: "#!/usr/bin/env node",
    },
  },
  {
    input: "src/bin/config.ts",
    platform: "node",
    output: {
      file: "dist/pi-dispatch-config.js",
      format: "esm",
      banner: "#!/usr/bin/env node",
    },
  },
]);
