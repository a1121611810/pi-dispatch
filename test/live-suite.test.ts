import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

import { LIVE_SUITE_SCRIPTS, planLiveSuite, runLiveSuiteCli } from "../scripts/live-suite.ts";

test("统一手动真机入口：不带 --suite 默认 modes 且参数原样透传；各 --suite 指向真实脚本文件", () => {
  assert.equal(Object.keys(LIVE_SUITE_SCRIPTS).length, 5);
  assert.deepEqual(planLiveSuite([]), {
    script: "scripts/verify-modes.ts",
    forwardArgs: [],
  });
  assert.deepEqual(planLiveSuite(["--model", "x/y", "--allow-skip"]), {
    script: "scripts/verify-modes.ts",
    forwardArgs: ["--model", "x/y", "--allow-skip"],
  });
  assert.deepEqual(planLiveSuite(["--suite=fh-switch", "--model", "m"]), {
    script: "scripts/verify-freehand-switch.ts",
    forwardArgs: ["--model", "m"],
  });
  assert.deepEqual(planLiveSuite(["--pairs", "4", "--suite", "blind-ab"]), {
    script: "scripts/blind-ab.ts",
    forwardArgs: ["--pairs", "4"],
  });
});

test("统一手动真机入口：未知套件/缺参数值退 2 且绝不启动子进程", () => {
  assert.ok("error" in planLiveSuite(["--suite", "nope"]));
  assert.ok("error" in planLiveSuite(["--suite"]));
  assert.ok("error" in planLiveSuite(["--suite", "modes", "--suite", "blind-ab"]));

  let spawned = 0;
  const errs: string[] = [];
  const code = runLiveSuiteCli(["--suite", "unknown"], {
    spawn: (() => {
      spawned++;
      return { status: 0 };
    }) as unknown as typeof spawnSync,
    err: (s) => errs.push(s),
  });
  assert.equal(code, 2);
  assert.equal(spawned, 0);
  assert.ok(errs.join("\n").includes("未知"));
});

test("统一手动真机入口：子进程退出码原样透传，异常信号退出非零", () => {
  const statuses: Array<number | null> = [7, 0, null];
  const codes = statuses.map((status) =>
    runLiveSuiteCli(["--suite", "blind-route"], {
      spawn: (() => ({ status })) as unknown as typeof spawnSync,
    }),
  );
  assert.deepEqual(codes, [7, 0, 1]);
});
