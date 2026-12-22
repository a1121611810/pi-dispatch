import { defineConfig } from "rolldown";

// 五个入口：
//   dist/index.js          pi 扩展（宿主提供 @earendil-works/*，不能打进产物）
//   dist/audit.js          会话审计的库面
//   dist/pi-dispatch.js    门面 CLI（带 shebang，package.json 的 bin 指向它）
//   dist/session-audit.js  CLI（带 shebang，package.json 的 bin 指向它）
//   dist/playbook.js       playbook CLI（带 shebang，package.json 的 bin 指向它）
//   dist/pi-dispatch-config.js  config CLI（带 shebang，package.json 的 bin 指向它）
// 扩展入口不 import 审计模块——它的产物必须逐字节不变。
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
    input: "src/bin/config.ts",
    platform: "node",
    output: {
      file: "dist/pi-dispatch-config.js",
      format: "esm",
      banner: "#!/usr/bin/env node",
    },
  },
]);
