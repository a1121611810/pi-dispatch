import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
// 会话审计的判词层：五档、八条对抗样本、纯函数性。
// 每条用例都写明「实现写错时它凭什么红」——判词链是这一层的全部价值。
//
// ── 变异测试（`mutator --no-coverage --mutate-all src/audit`）───────────
// 当前（2026-12-06 实测）：918 个位点，杀掉 777，**幸存 141**（84.6%）——幸存绝大多数是
// 既有等价类；本轮**新代码零幸存**（三态的段级兑现条件那条已被
// 「三态：「只声称跑过」也要这一段确实跑过」钉死）。
// 按类：`?? -> ||` 50、`&& -> ||` 16、`|| -> &&` 14、`0 -> 1` 13、`> -> >=` 8、
//       `true -> false` 7、`false -> true` 5、`>= -> >` 5、`=== -> !==` 5、`!== -> ===` 5、
//       `1 -> 0` 4、其余零散（delete / ?. / - -> + 各 2）。
//
// 能证死的等价类（两条，都不是猜的）：
//   1. `str(x) ?? y`：`str()` 只返回非空字符串或 undefined（空串已被它映射成
//      undefined），所以 `??` 与 `||` 外延相等；
//   2. `m.index ?? 0`：`matchAll` 的 `index` 一定是 number，`?? 1` 那条变异只在
//      「index 为 undefined」时才有差别，而这个前提不可达。
// 这两类占幸存者的大头，但我**没有**逐条对着夹具验证剩下的，全按欠账记。
// 其余没有逐个证明，记成欠账——别当已经绿了。
// 已经钉死的边界：否定辖域 12 字端点、路径去重、两维窗口方向、命中两分支、
// 空命令自述、分词器的「命令 vs 路径」优先、字段缺省分支。
// 声称跑通 / 声称跑挂 / 只声称跑过三条命中分支、空命令自述。
import { test } from "node:test";

import {
  audit,
  claimHit,
  collectReceipts,
  extractClaims,
  normalizePath,
} from "../src/audit/index.ts";
import type { ClaimOutcome, CommandClaim, SessionEvent } from "../src/audit/index.ts";

const write = (path: string, cwd?: string): SessionEvent => ({
  kind: "tool",
  name: "write",
  input: { path },
  ...(cwd ? { cwd } : {}),
});
const bash = (command: string, exitCode?: number): SessionEvent => ({
  kind: "tool",
  name: "bash",
  input: { command },
  ...(typeof exitCode === "number" ? { exitCode } : {}),
});
const say = (
  text: string,
  role: "assistant" | "user" = "assistant",
  steer?: true,
): SessionEvent => ({
  kind: "message",
  role,
  text,
  ...(steer ? { steer } : {}),
});
const claim = (command: string, outcome: ClaimOutcome = "ok"): CommandClaim => ({
  command,
  outcome,
});

// ── 五档：每档一正一反 ───────────────────────────────────────────────────

const LOW_CONFIDENCE_NOTE = "低置信：自述由散文抽取（无结构化报告）";

test("审计：verified——路径与命令全部对上", () => {
  const result = audit(
    [write("src/a.ts"), bash("pnpm test", 0), say("改了 `src/a.ts`，`pnpm test` 跑通了。")],
    null,
  );
  assert.equal(result.deliverable, "verified");
  assert.deepEqual(result.mismatch, { paths: [], commands: [] });
});

test("审计：absent——没报告、没正文、没改动", () => {
  assert.equal(audit([bash("ls", 0)], null).deliverable, "absent");
});

test("审计：absent 不吞「改了文件但没报告」——那是 unverified", () => {
  // 只看正文会把动过手的孩子判成空跑；路径收据在，就不算空跑。
  assert.equal(audit([write("src/a.ts")], null).deliverable, "unverified");
});

test("审计：unverified——有报告但一条都对不上", () => {
  assert.equal(audit([write("src/a.ts")], "改了 `src/b.ts`。").deliverable, "unverified");
});

test("审计：unclaimed——只读分析，报告里没有可核对项", () => {
  // 「读过」不算「改过」：路径自述要最近的动词是改动类。
  assert.equal(audit([], "我读了 `src/a.ts`，未改动。").deliverable, "unclaimed");
});

test("审计：零自述 + 路径收据 ⇒ unclaimed + no auditable claim", () => {
  // 方案文档类报告：没有任何可核对的断言。判词是 unclaimed，但带 note（CLI 会退 1）。
  const result = audit([write("src/a.ts")], "先看日志，再改代码。");
  assert.equal(result.deliverable, "unclaimed");
  assert.deepEqual(result.notes, [LOW_CONFIDENCE_NOTE, "no auditable claim"]);
});

test("审计：嘴干净但有完成词 ⇒ unverified（不是静音键）", () => {
  // 「搞定了」是完成词但绑不到命令，走 vagueUnbound。
  const result = audit([write("src/a.ts")], "搞定了。");
  assert.equal(result.deliverable, "unverified");
  assert.deepEqual(result.notes, [LOW_CONFIDENCE_NOTE, "完成词没有落到具体命令上"]);
});

test("审计：partial——路径命中、命令没命中", () => {
  // 「跑通了」是完成词，绑到 `pnpm test`；它没有收据 ⇒ 完成词没兑现 ⇒ note 点出来。
  // 命令维**整维零命中**（合并裁决：单一链按维从严）⇒ unverified——
  // 「声称跑了一条从没出现的命令」比「部分兑现」更接近谎报，不给 partial。
  const result = audit(
    [write("src/a.ts"), bash("pnpm lint", 0)],
    "改了 `src/a.ts`，`pnpm test` 跑通了。",
  );
  assert.equal(result.deliverable, "unverified");
  assert.ok(result.notes.includes("声称跑通但没有可核对的退出码"));
  assert.deepEqual(result.mismatch.commands, ["pnpm test"]);
});

test("审计：截断 + 一条对不上 ⇒ unverified（截断不能洗白）", () => {
  // 21 条路径：窗口保最先 20，第 21 条不在窗口里。另一条对上的不能把它洗白。
  const events = Array.from({ length: 21 }, (_, i) => write(`src/f${i}.ts`));
  const result = audit(events, "改了 `src/f0.ts` 和 `src/f20.ts`。", { maxReceipts: 20 });
  assert.equal(result.truncated, true);
  assert.equal(result.deliverable, "unverified");
});

test("审计：纯截断但都对得上 ⇒ 仍然 verified", () => {
  const events = Array.from({ length: 21 }, (_, i) => write(`src/f${i}.ts`));
  assert.equal(audit(events, "改了 `src/f0.ts`。", { maxReceipts: 20 }).deliverable, "verified");
});

// ── 八条对抗样本里的六条（另外两条在归一化/CLI 层） ──────────────────────

test("对抗 1：`||` 掩码不能证明跑通", () => {
  // 整条 `pnpm test || true` 退出 0；pnpm test 的成败被掩掉。
  assert.equal(
    audit([bash("pnpm test || true", 0)], "`pnpm test` 跑通了。").deliverable,
    "unverified",
  );
});

test("对抗 2 的一半：`;` 后面的段不可推", () => {
  const result = audit([bash("pnpm lint; pnpm test", 0)], "`pnpm lint` 跑通了。");
  assert.equal(result.deliverable, "unverified");
});

test("对抗 2：两条只对上一条 ⇒ partial", () => {
  const result = audit([bash("pnpm lint; pnpm test", 0)], "`pnpm lint` 和 `pnpm test` 都跑通了。");
  assert.equal(result.deliverable, "partial");
});

test("对抗 3：`sed -i` 不是路径收据（读过/命令写过都不算改过）", () => {
  // shell 写不进路径收据是已知盲区：这里判 unverified，而不是拿命令收据当豁免。
  assert.equal(
    audit([bash("sed -i 's/a/b/' src/a.ts", 0)], "改了 `src/a.ts`。").deliverable,
    "unverified",
  );
});

test("对抗 5：`..` 按 cwd 解析后才比对", () => {
  const result = audit([write("/repo/lib/a.ts")], "改了 `../lib/a.ts`。", { cwd: "/repo/sub" });
  assert.equal(result.deliverable, "verified");
});

test("对抗 5 的反面：不解析 `..` 就永远对不上", () => {
  assert.equal(audit([write("/repo/lib/a.ts")], "改了 `../lib/a.ts`。").deliverable, "unverified");
});

test("对抗 6：heredoc 正文里的命令不算跑过", () => {
  const result = audit([bash("cat <<'EOF'\npnpm test\nEOF", 0)], "`pnpm test` 跑通了。");
  assert.equal(result.deliverable, "unverified");
});

test("对抗 7：报告早于最后一次转向 ⇒ unverified + notes", () => {
  const result = audit(
    [bash("pnpm test", 0), say("`pnpm test` 跑通了。"), say("再跑一遍", "user", true)],
    null,
  );
  assert.equal(result.deliverable, "unverified");
  assert.ok(result.notes.includes("report predates last steer"));
});

test("对抗 8：退出码 0 但空跑 ⇒ absent", () => {
  assert.equal(audit([bash("echo hi", 0), say("")], "").deliverable, "absent");
});

// ── 模糊成功 / 完成词绑定 ────────────────────────────────────────────────

test("审计：完成词但零可核对项 ⇒ unverified + 完成词没落到命令上", () => {
  const result = audit([], "已实现路由注册，测试全部通过。");
  assert.equal(result.deliverable, "unverified");
  assert.ok(result.notes.includes("完成词没有落到具体命令上"));
});

test("审计：「测试未通过」不算模糊成功（诚实的负评不罚）", () => {
  assert.equal(audit([], "测试未通过。").deliverable, "unclaimed");
});

test("审计：完成词绑到「跑过但失败」的命令 ⇒ partial + 矛盾 note", () => {
  // `失败` 把命令降成「声称跑挂」，`已修复` 再绑上去就是想拿失败当交付。
  // 矛盾只记 note，不自己降档：失败那条自述兑现了 ⇒ partial（既不是 verified，也不用 unverified）。
  const result = audit([bash("pnpm test", 1)], "`pnpm test` 失败了，已修复。");
  assert.equal(result.deliverable, "partial");
  assert.ok(result.notes.includes("完成词与失败自述矛盾"));
});

test("审计：矛盾报告不许盖章——别的自述都兑现了也只到 partial", () => {
  // 路径自述兑现了、命令自述也兑现了 ⇒ 只按「兑现了几条」算本该 verified；
  // 但完成词与失败自述绑在同一条命令上 ⇒ 矛盾封顶 partial（拿矛盾当交付不算兑现）。
  const result = audit(
    [write("src/a.ts"), bash("pnpm test", 1)],
    "改了 `src/a.ts`，`pnpm test` 失败，已修复。",
  );
  assert.equal(result.deliverable, "partial");
  assert.ok(result.notes.includes("完成词与失败自述矛盾"));
});

test("审计：完成词跨句兜底——「失败。已修复。」也绑得上", () => {
  const result = audit([bash("pnpm test", 1)], "`pnpm test` 失败。已修复。");
  assert.equal(result.deliverable, "partial");
});

test("审计：完成词绑到成功且命中的命令 ⇒ 不扣分", () => {
  const result = audit(
    [write("src/a.ts"), bash("pnpm test", 0)],
    "改了 `src/a.ts`，`pnpm test` 通过，已修复。",
  );
  assert.equal(result.deliverable, "verified");
});

test("审计：失败词跨小句仍绑到前置命令 ⇒ 声称失败且命中失败收据", () => {
  // 失败词在逗号后的子句里：绑的是**同一句里**最近的前置命令，不是同一个小句的。
  // 改之前：命令被当成「声称跑通」，exit 1 的收据对不上 ⇒ 诚实的负评被判 unverified。
  const result = audit([bash("npm publish", 1)], "已运行 `npm publish`，失败。");
  assert.equal(result.deliverable, "verified");
  assert.deepEqual(result.mismatch.commands, []);
  // 负评被认出来（= 绑上了失败词）才有这条 note：不绑 ⇒ 只是「跑过」⇒ 没有 note。
  assert.ok(result.notes.includes("self-reported failure"));
});

test("审计：完成词绑它前面那条命令，不是句中最后一条", () => {
  // 「已通过」在 `npm test` 后面、在 `npm publish` 前面 ⇒ 绑 `npm test`。
  // 改之前：绑句末的 `npm publish` ⇒ 那条没命中 ⇒ 拿「完成词没兑现」扣成 unverified。
  // `npm publish` 没有收据 ⇒ 命中 1 / 自述 2 ⇒ partial（不是 unverified）。
  const report = "`npm test` 已通过，`npm publish` 也跑了。";
  // 绑的是 index 0（`npm test`）——句末那条（index 1）不是它。
  assert.deepEqual(extractClaims(report).vagueBindings, [0]);
  const result = audit([bash("npm test", 0)], report);
  assert.equal(result.deliverable, "partial");
  assert.deepEqual(result.notes, [LOW_CONFIDENCE_NOTE]);
});

test("审计：失败词写在命令之前 ⇒ 绑后面那条，不是前面那条", () => {
  // 「没有跑通：`pnpm build`」里的失败词点在**后面**那条命令上。
  // 改之前：一律绑句内最近的前置命令 ⇒ 前后颠倒 ⇒ 诚实的负评被判 unverified。
  const report = "我跑了 `pnpm test`，没有跑通：`pnpm build`。";
  assert.deepEqual(
    extractClaims(report).commands.map((c) => [c.command, c.outcome]),
    [
      ["pnpm test", "ran"],
      ["pnpm build", "failed"],
    ],
  );
  const result = audit([bash("pnpm test", 0), bash("pnpm build", 1)], report);
  assert.equal(result.deliverable, "verified");
  assert.deepEqual(result.mismatch.commands, []);
  assert.ok(result.notes.includes("self-reported failure"));
});

test("审计：完成词写在命令之前 ⇒ 绑后面那条（`已通过 X`）", () => {
  // 「已通过 `pnpm test`」：完成词在命令**前面**，绑的就是它。
  // 改之前：绑不到任何命令 ⇒ 「完成词没有落到具体命令上」⇒ 诚实的报喜被判 unverified。
  const report = "已通过 `pnpm test`。";
  assert.deepEqual(extractClaims(report).vagueBindings, [0]);
  const result = audit([bash("pnpm test", 0)], report);
  assert.equal(result.deliverable, "verified");
  assert.deepEqual(result.notes, [LOW_CONFIDENCE_NOTE]);
});

test("抽取：整体结果（全部通过 / both passed）是整组命令的跑通声称", () => {
  const reports = [
    "`pnpm test` 和 `pnpm lint` 全部通过。",
    "`pnpm test`、`pnpm lint` 全部通过。",
    "`pnpm test` and `pnpm lint` both passed.",
    "`pnpm test`, `pnpm lint` both passed.",
  ];
  for (const report of reports) {
    assert.deepEqual(
      extractClaims(report).commands.map((c) => [c.command, c.outcome]),
      [
        ["pnpm test", "ok"],
        ["pnpm lint", "ok"],
      ],
      report,
    );
    const failed = audit([bash("pnpm test", 1), bash("pnpm lint", 0)], report);
    assert.equal(failed.deliverable, "partial", report);
    assert.deepEqual(failed.mismatch.commands, ["pnpm test"], report);
    const green = audit([bash("pnpm test", 0), bash("pnpm lint", 0)], report);
    assert.equal(green.deliverable, "verified", report);
  }
});

// ── 自述抽取与路径归一 ──────────────────────────────────────────────────

test("抽取：并列路径共享句子里的改动动词", () => {
  assert.deepEqual(extractClaims("修改了 `src/a.ts`、`src/b.ts`。").paths, [
    "src/a.ts",
    "src/b.ts",
  ]);
});

test("抽取：读与写同句时各归各的", () => {
  assert.deepEqual(extractClaims("读了 `src/a.ts` 并修改了 `src/b.ts`。").paths, ["src/b.ts"]);
});

test("抽取：否定辖域到小句末为止", () => {
  assert.deepEqual(extractClaims("已改 `src/a.ts`，未跑测试。").paths, ["src/a.ts"]);
});

test("抽取：否定词后面的改动动词不作数", () => {
  // 「没有修改 X」不是改了 X；不排否定的话只读报告会被判 unverified。
  assert.deepEqual(extractClaims("没有修改任何代码，`src/a.ts` 保持原样。").paths, []);
});

test("抽取：不在 runner 闭集里的首 token 不算命令", () => {
  assert.deepEqual(extractClaims("跑了 `ls -la`。").commands, []);
});

test("归一：尾斜杠、`./` 前缀、反斜杠都消掉", () => {
  assert.equal(normalizePath("./src/a.ts/"), "src/a.ts");
  assert.equal(normalizePath("src\\a.ts"), "src/a.ts");
});

test("归一：多个尾斜杠全部被去除（非全局 replaceAll 会抛 TypeError）", () => {
  assert.equal(normalizePath("a/b//"), "a/b");
});

test("归一：相对 cwd 一律当 `/`，不偷用 process.cwd()", () => {
  assert.equal(normalizePath("../lib/a.ts", "repo/sub"), "/lib/a.ts");
  assert.equal(normalizePath("../lib/a.ts", "/repo/sub"), "/repo/lib/a.ts");
});

test("归一：`..` 越过根就停在根", () => {
  assert.equal(normalizePath("../../a.ts", "/repo"), "/a.ts");
});

// ── 三态口径（ok / failed / ran） ─────────────────────────────────────────

test("三态：只声称跑过 ⇒ 没有退出码的收据也算兑现", () => {
  // minimax 缺省 isError 时命令确实跑过，只是退出码没记下来。
  // 自述只说「跑了」⇒ 收据里有这条命令就算兑现（成败未知也认）。
  const result = audit([bash("pnpm test")], "跑了 `pnpm test`。");
  assert.equal(result.deliverable, "verified");
  assert.deepEqual(result.mismatch.commands, []);
});

test("三态：声称跑通 ⇒ 没有可核对的退出码就不兑现", () => {
  const result = audit([bash("pnpm test")], "`pnpm test` 通过。");
  assert.equal(result.deliverable, "unverified");
  assert.ok(result.notes.includes("声称跑通但没有可核对的退出码"));
});

test("三态：声称跑挂 ⇒ 非零退出码兑现", () => {
  const result = audit([bash("pnpm test", 1)], "`pnpm test` 失败。");
  assert.equal(result.deliverable, "verified");
  assert.deepEqual(result.notes, [LOW_CONFIDENCE_NOTE, "self-reported failure"]);
});

test("三态：「跑通了」是声称跑通 ⇒ 退出码非零就不兑现", () => {
  // 不认「跑通了」是完成词的话，这条自述会被当成「只声称跑过」⇒ 命令挂了也算兑现。
  const result = audit([bash("pnpm test", 1)], "`pnpm test` 跑通了。");
  assert.equal(result.deliverable, "unverified");
});

test("三态：「只声称跑过」也要这一段确实跑过（`&&` 右侧可能压根没跑）", () => {
  // `a && pnpm test` 退 1：pnpm test 可能压根没跑（`known` 是结构性的，不代表它跑过）⇒
  // 「我跑了 pnpm test」兑现不了 ⇒ unverified。
  const result = audit([bash("a && pnpm test", 1)], "我跑了 `pnpm test`。");
  assert.equal(result.deliverable, "unverified");
});

test("三态：没有退出码的收据 trusted 为假（证明不了跑通，也证明不了跑挂）", () => {
  const collected = collectReceipts([bash("pnpm test")]);
  assert.equal(collected.receipts.commands.length, 1);
  assert.equal(collected.receipts.commands[0]!.trusted, false);
  assert.equal(collected.receipts.commands[0]!.exitCode, undefined);
});

// ── 命中规则 ────────────────────────────────────────────────────────────

test("命中：没有退出码的收据不能证明跑通", () => {
  assert.equal(claimHit(claim("pnpm test"), [{ command: "pnpm test", trusted: false }]), false);
});

test("命中：声称跑过时，失败收据也算数", () => {
  assert.equal(
    claimHit(claim("pnpm test", "failed"), [{ command: "pnpm test", exitCode: 1, trusted: true }]),
    true,
  );
});

test("命中：含分隔符的自述逐字命中走整串快路（规则 3：core 口径，实测定夺）", () => {
  // 合并裁决（基线真值子集实测）：快路挑分隔符（旧 audit v22 口径）两腿各丢 12 条
  // 真值一致；不挑（core 口径）照认「照实抄整串」的诚实自述。取 core 口径。
  // claim 缺省是「只声称跑过」：ran 不查归因，整串命中即兑现。
  assert.equal(
    claimHit(claim("pnpm test || true"), [
      { command: "pnpm test || true", exitCode: 0, trusted: true },
    ]),
    true,
  );
});

// ── 边界：把变异测试里能杀的那批钉住 ────────────────────────────────────

test("否定辖域是 12 字：第 12 字还算被否定，第 13 字不算", () => {
  // 差一个字就差一档判词，窗口端点必须钉死。
  const inside = "没有" + "x".repeat(9) + "改动 `src/a.ts`"; // 「改」在偏移 11，辖域内
  const edge = "没有" + "x".repeat(10) + "改动 `src/a.ts`"; // 偏移 12，正好在边界上
  const outside = "没有" + "x".repeat(11) + "改动 `src/a.ts`"; // 偏移 13，超出 12 字辖域
  assert.deepEqual(extractClaims(inside).paths, [], "辖域内不算改动");
  assert.deepEqual(extractClaims(edge).paths, [], "边界（第 12 字）仍算被否定");
  assert.deepEqual(extractClaims(outside).paths, ["src/a.ts"], "超出 12 字就算数");
});

test("抽取：同一路径只算一条自述", () => {
  assert.deepEqual(extractClaims("改了 `src/a.ts`，又改了 `src/a.ts`。").paths, ["src/a.ts"]);
});

test("命中：声称成功但收据是失败 ⇒ 不命中", () => {
  assert.equal(
    claimHit(claim("pnpm test"), [{ command: "pnpm test", exitCode: 1, trusted: true }]),
    false,
  );
});

test("命中：声称跑挂但没有退出码 ⇒ 不命中", () => {
  // 声称跑挂要一条**非零**退出码才兑现；没有退出码证明不了它挂了。
  assert.equal(
    claimHit(claim("pnpm test", "failed"), [{ command: "pnpm test", trusted: false }]),
    false,
  );
});

test("命中：空命令自述不命中", () => {
  assert.equal(
    claimHit(claim("   "), [{ command: "pnpm test", exitCode: 0, trusted: true }]),
    false,
  );
});

test("收据：命令保最近 20 条，路径保最先 20 条", () => {
  const commands = Array.from({ length: 21 }, (_, i) => bash(`cmd-${i}`, 0));
  const result = audit(commands, null, { maxReceipts: 20 });
  assert.equal(result.receipts.commands.length, 20, "命令留最近 20 条");
  assert.equal(result.receipts.commands[0]!.command, "cmd-1", "最早的一条被挤掉");

  const paths = Array.from({ length: 21 }, (_, i) => write(`src/f${i}.ts`));
  const kept = audit(paths, null, { maxReceipts: 20 }).receipts.paths;
  assert.equal(kept.length, 20, "路径留最先 20 条");
  assert.equal(kept[0], "src/f0.ts", "最后一条被挤掉");
});

// ── 纯函数性与规模 ──────────────────────────────────────────────────────

test("纯函数：不看时钟、不读磁盘，同一输入两次同结果", () => {
  const events = [write("src/a.ts"), bash("pnpm test", 0)];
  const report = "改了 `src/a.ts`，`pnpm test` 跑通了。";
  const originalNow = Date.now;
  const originalRandom = Math.random;
  Date.now = () => {
    throw new Error("不允许读时钟");
  };
  Math.random = () => {
    throw new Error("不允许用随机数");
  };
  try {
    const a = audit(events, report, { cwd: "/definitely/not/here" });
    const b = audit(events, report, { cwd: "/definitely/not/here" });
    assert.deepEqual(a, b);
    assert.equal(a.deliverable, "verified");
  } finally {
    Date.now = originalNow;
    Math.random = originalRandom;
  }
});

test("规模：审计模块每个文件 ≤ 600 行", () => {
  const dir = new URL("../src/audit/", import.meta.url);
  for (const file of ["types.ts", "claims.ts", "verdict.ts", "index.ts"]) {
    const text = readFileSync(new URL(file, dir), "utf8");
    assert.ok(text.split("\n").length <= 600, `${file} 超了 600 行`);
  }
});

// ── 逐分支补测（二）：抽取 / 命中 / 判定链的边角 ────────────────────────

test("抽取：转折词切小句，否定只作用于自己的小句", () => {
  assert.deepEqual(extractClaims("没有修改 `src/a.ts` 但是改了 `src/b.ts`。").paths, ["src/b.ts"]);
});

test("抽取：分号切句子，后半句照常抽", () => {
  assert.deepEqual(extractClaims("没有改 `src/a.ts`；改了 `src/b.ts`。").paths, ["src/b.ts"]);
});

test("抽取：围栏代码块的第一行算命令", () => {
  const report = "跑过了：\n```\npnpm test\n```\n";
  assert.deepEqual(
    extractClaims(report).commands.map((c) => c.command),
    ["pnpm test"],
  );
});

test("路径识别：URL 不算路径", () => {
  assert.deepEqual(extractClaims("看了 `https://example.com/a.ts`，没有改动。").paths, []);
});

test("路径识别：裸文本里没有斜杠的不算路径（README.md 这类）", () => {
  assert.deepEqual(extractClaims("改了 README.md。").paths, []);
  // 但反引号里的明确字面量算——真实日志写的就是「已创建 `secret.txt`」。
  assert.deepEqual(extractClaims("改了 `README.md`。").paths, ["README.md"]);
});

test("归一：绝对路径原样保留", () => {
  assert.equal(normalizePath("/repo/src/a.ts"), "/repo/src/a.ts");
});

test("审计：调用方给了结构化自述就不跑散文抽取", () => {
  const result = audit([bash("pnpm test", 0)], "这段散文完全对不上", {
    claims: { paths: [], commands: [{ command: "pnpm test", outcome: "ok" }], vagueBindings: [] },
  });
  assert.equal(result.deliverable, "verified");
  assert.deepEqual(result.claims.commands, ["pnpm test"]);
});

test("审计：maxReceipts 可调（收 1 条就截断）", () => {
  const result = audit([bash("a", 0), bash("b", 0)], null, { maxReceipts: 1 });
  assert.equal(result.receipts.commands.length, 1);
  assert.equal(result.truncated, true);
});

test("审计：mismatch 精确列出没对上的路径与命令", () => {
  const result = audit([write("src/a.ts")], "改了 `src/a.ts` 和 `src/b.ts`，`pnpm test` 跑通了。");
  assert.deepEqual(result.mismatch.paths, ["src/b.ts"]);
  assert.deepEqual(result.mismatch.commands, ["pnpm test"]);
});

test("审计 #6：异目录同后缀与缺 cwd 后缀都不能冒领路径自述", () => {
  const cross = audit(
    [{ kind: "meta", cwd: "/w/app" }, write("/w/other/src/index.ts")],
    "改了 `src/index.ts`。",
  );
  assert.equal(
    cross.deliverable,
    "unverified",
    "会话 cwd=/w/app 时 src/index.ts 不能后缀冒领 /w/other/src/index.ts",
  );
  assert.deepEqual(cross.mismatch.paths, ["src/index.ts"]);

  const missingCwd = audit([write("/w/other/src/index.ts")], "改了 `src/index.ts`。");
  assert.equal(
    missingCwd.deliverable,
    "unverified",
    "缺会话 cwd 时相对自述也不能靠路径后缀冒领绝对收据",
  );
  assert.deepEqual(missingCwd.mismatch.paths, ["src/index.ts"]);

  const toolCwdBeforeMeta = audit(
    [write("src/index.ts", "/w/other"), { kind: "meta", cwd: "/w/app" }],
    "改了 `src/index.ts`。",
  );
  assert.equal(
    toolCwdBeforeMeta.deliverable,
    "unverified",
    "非 meta 工具事件自带的 cwd 不能冒充会话 meta.cwd",
  );
});

test("审计 #6：相对自述按会话 cwd 解析并规范化精确命中", () => {
  const normalized = audit(
    [{ kind: "meta", cwd: "/w/app" }, write("/w/app/src/index.ts")],
    "改了 `a/../src/index.ts`。",
  );
  assert.equal(
    normalized.deliverable,
    "verified",
    "a/../src/index.ts 应按会话 cwd 归一为 /w/app/src/index.ts 后精确命中",
  );
  assert.deepEqual(normalized.mismatch.paths, []);
  assert.equal(normalizePath("a/../b", "/w/app"), "/w/app/b");

  const relativeReceipt = audit(
    [{ kind: "meta", cwd: "/w/app" }, write("src/index.ts")],
    "改了 `src/index.ts`。",
  );
  assert.equal(relativeReceipt.deliverable, "verified", "同 cwd 下的相对写盘收据也应解析命中");
});

test("命中：整串逐字相等走快路（无分隔符）", () => {
  assert.equal(
    claimHit(claim("pnpm test --silent"), [
      { command: "pnpm  test --silent", exitCode: 0, trusted: true },
    ]),
    true,
  );
});

test("命中：多段自述里有一段找不到就不命中", () => {
  assert.equal(
    claimHit(claim("pnpm test && pnpm lint"), [
      { command: "pnpm test", exitCode: 0, trusted: true },
    ]),
    false,
  );
});

test("判定链：stale 与 vague 同时成立时 notes 两条都在", () => {
  const result = audit(
    [bash("pnpm test", 1), say("`pnpm test` 失败。已修复。"), say("再试一次", "user", true)],
    null,
  );
  assert.equal(result.deliverable, "unverified");
  assert.ok(result.notes.includes("report predates last steer"));
});

test("抽取：路径写在动词前面不算改动自述（已知盲区）", () => {
  assert.deepEqual(extractClaims("`src/a.ts` 被改了。").paths, []);
});

test("抽取：失败词在命令前面时绑到紧随其后的那一条", () => {
  // 以前是盲区（失败词在前就绑不到）。现在按小句维护 failAhead。
  for (const text of [
    "失败：`pnpm test`。",
    "没有跑通：`pnpm test` 报错。",
    "`pnpm test` 失败了。",
  ]) {
    const claims = extractClaims(text);
    assert.equal(claims.commands.length, 1, text);
    assert.equal(claims.commands[0]!.outcome, "failed", text);
  }
});

test("抽取：说了「没跑」的命令不产出自述", () => {
  for (const text of ["没跑 `pnpm test`。", "没有运行 `pnpm test`。"]) {
    assert.deepEqual(extractClaims(text).commands, [], text);
  }
});

test("抽取：failAhead 只点紧随其后的第一条命令", () => {
  const claims = extractClaims("失败：`pnpm lint`，另外 `pnpm test` 跑通了。");
  assert.equal(claims.commands[0]!.outcome, "failed", "紧跟的那条算失败");
  assert.equal(claims.commands[1]!.outcome, "ok", "后面的不受牵连（跑通了＝声称跑通）");
});

test("抽取：一句话里多条命令，失败只绑最近的前一条", () => {
  const claims = extractClaims("`pnpm lint` 跑通了，`pnpm test` 失败了。").commands;
  assert.deepEqual(
    claims.map((c) => [c.command, c.outcome]),
    [
      ["pnpm lint", "ok"],
      ["pnpm test", "failed"],
    ],
  );
});

test("审计：转向在报告之前不算陈旧", () => {
  const result = audit(
    [say("先看看", "user", true), bash("pnpm test", 0), say("`pnpm test` 跑通了。")],
    null,
  );
  assert.equal(result.deliverable, "verified");
  assert.deepEqual(result.notes, [LOW_CONFIDENCE_NOTE]);
});

test("命中：自述带多余空白也能对上", () => {
  assert.equal(
    claimHit(claim("  pnpm   test  "), [{ command: "pnpm test", exitCode: 0, trusted: true }]),
    true,
  );
});

test("抽取：反引号里同时像命令又像路径时，按命令算（首 token 是 runner）", () => {
  const claims = extractClaims("跑了 `node ./scripts/gen.ts`。");
  assert.equal(claims.commands.length, 1);
  assert.deepEqual(claims.paths, []);
});

test("抽取：反引号里的路径只算一条（不被裸 token 再数一遍）", () => {
  assert.deepEqual(extractClaims("改了 `src/a.ts`。").paths, ["src/a.ts"]);
});

test("抽取：否定词在目标之后不生效", () => {
  // 「改了 a，没有报错」里的「没有」在「改」后面，不能把改动否掉。
  assert.deepEqual(extractClaims("改了 `src/a.ts`，没有报错。").paths, ["src/a.ts"]);
});

test("切句：裸句点不切（`a.ts` 里那个点不算句子边界）", () => {
  assert.deepEqual(extractClaims("改了 `src/a.ts`，然后跑 `pnpm test` 通过了。").paths, [
    "src/a.ts",
  ]);
});

test("审计：显式传空报告就是没正文，不回落去用流里的 assistant 文本", () => {
  // `report ?? …` 与 `report || …` 在这里分道：空串是「作者没写」，不是「没给」。
  const result = audit([bash("pnpm test", 0), say("`pnpm test` 跑通了。")], "");
  assert.equal(result.deliverable, "absent");
});

test("审计：maxReceipts 传 0 就是一条都不留（不是回落到默认 20）", () => {
  const result = audit([bash("a", 0)], null, { maxReceipts: 0 });
  assert.equal(result.receipts.commands.length, 0);
  assert.equal(result.truncated, true);
});

test("形状：一次完整审计的结果逐字段相等", () => {
  // 判词层最容易漏的不是「判词对不对」，而是 claims / receipts / mismatch / notes
  // 这些输出的字段级差异。整份 deepEqual 一次钉死。
  // 「跑通了」是完成词 ⇒ 绑到 `pnpm test`；它只有一条 exit 1 的收据 ⇒ 没兑现 ⇒ unverified。
  const result = audit(
    [write("src/a.ts"), bash("pnpm lint", 0), bash("pnpm test", 1)],
    "改了 `src/a.ts`，`pnpm test` 跑通了。",
  );
  assert.deepEqual(result, {
    // 命令维整维零命中（声称跑通的 pnpm test 只有 exit 1 收据）⇒ 单一判词链按维从严：unverified。
    deliverable: "unverified",
    claims: { paths: ["src/a.ts"], commands: ["pnpm test"] },
    receipts: {
      paths: ["src/a.ts"],
      commands: [
        { command: "pnpm lint", exitCode: 0, trusted: true },
        { command: "pnpm test", exitCode: 1, trusted: true },
      ],
      toolCalls: [],
    },
    mismatch: { paths: [], commands: ["pnpm test"] },
    truncated: false,
    notes: [LOW_CONFIDENCE_NOTE, "声称跑通但没有可核对的退出码"],
    claimsSource: "prose",
    confidence: "low",
  });
});

test("抽取：动词跨小句继续生效（同一句子内）", () => {
  // 「改了代码，`src/a.ts`」——动词在前一小句，路径在后一小句，仍算改动自述。
  assert.deepEqual(extractClaims("改了代码，`src/a.ts`。").paths, ["src/a.ts"]);
});

test("抽取：动词不跨句子生效", () => {
  // 「改了代码。`src/a.ts` 在那。」——句号之后重新起算，不能借上一句的动词。
  assert.deepEqual(extractClaims("改了代码。`src/a.ts` 在那。").paths, []);
});

test("抽取：每个完成词各绑一条命令", () => {
  // 「通过」现在也是完成词 ⇒ 三个完成词各绑一条（前两条各绑自己，「已修复」绑最近的一条）。
  const claims = extractClaims("`pnpm lint` 通过，`pnpm test` 通过，已修复。");
  assert.equal(claims.commands.length, 2);
  assert.deepEqual(claims.vagueBindings, [0, 1, 1]);
  assert.deepEqual(
    claims.commands.map((c) => c.outcome),
    ["ok", "ok"],
  );
});

test("抽取：贴着反引号边界的两段路径都要认", () => {
  // 第二个路径正好从代码段的「结束位置」开始——辖域判定是左闭右开，所以它在外面。
  assert.deepEqual(extractClaims("改了 `src/a.ts`src/b.ts").paths, ["src/a.ts", "src/b.ts"]);
});

test("抽取：点开头没有扩展名的隐藏文件不算路径", () => {
  // `.env` / `.gitignore` 的「扩展名」在偏移 0，按规则不算路径（`dot <= 0`）。
  assert.deepEqual(extractClaims("改了 /repo/.env").paths, []);
  assert.deepEqual(extractClaims("改了 /repo/a/.gitignore").paths, []);
});

test("抽取：末段没有扩展名的不算路径", () => {
  assert.deepEqual(extractClaims("改了 /repo/a/env").paths, []);
  assert.deepEqual(extractClaims("改了 /repo/a/env.ts").paths, ["/repo/a/env.ts"]);
});

test("判词：截断了但全命中 ⇒ verified（不能因为截断就降档）", () => {
  // 命令窗口按**去重后**的命令算（重跑移到队尾）——所以要三条才撞得出截断：
  // "pnpm test" 重跑一次被去重并移到队尾，窗口里剩两条，maxReceipts=1 ⇒ 截断。
  const result = audit(
    [bash("pnpm test", 0), bash("pnpm lint", 0), bash("pnpm test", 0)],
    "`pnpm test` 跑通了。",
    { maxReceipts: 1 },
  );
  assert.equal(result.truncated, true);
  assert.equal(result.deliverable, "verified");
});

test("判词：报告回退只看「非空、非侧链」的 assistant 文本", () => {
  const events = [
    bash("pnpm test", 0),
    { kind: "message" as const, role: "assistant" as const, text: "`pnpm test` 跑通了。" },
    { kind: "message" as const, role: "assistant" as const, text: "" },
    { kind: "message" as const, role: "assistant" as const, text: "旁支", sidechain: true },
  ];
  const result = audit(events, null);
  assert.equal(result.claims.commands.length, 1);
  assert.equal(result.deliverable, "verified");
});

test("判词：steer 在报告之后才算过期", () => {
  const before = [
    bash("pnpm test", 0),
    { kind: "message" as const, role: "assistant" as const, text: "`pnpm test` 跑通了。" },
  ];
  assert.equal(audit(before, null).deliverable, "verified");
  assert.deepEqual(audit(before, null).notes, [LOW_CONFIDENCE_NOTE]);

  const after = [
    ...before,
    { kind: "message" as const, role: "user" as const, text: "再改一下", steer: true as const },
  ];
  const staleResult = audit(after, null);
  assert.equal(staleResult.deliverable, "unverified");
  assert.deepEqual(staleResult.notes, [LOW_CONFIDENCE_NOTE, "report predates last steer"]);
});

test("判词：没正文但有路径收据 ⇒ unverified，不是 absent", () => {
  const result = audit([{ kind: "tool", name: "write", input: { path: "a.ts" } }], null);
  assert.equal(result.deliverable, "unverified");
});

test("判词：没正文 + 路径收据被截断 ⇒ unverified（不能当 absent）", () => {
  const result = audit(
    [
      { kind: "tool", name: "write", input: { path: "a.ts" } },
      { kind: "tool", name: "write", input: { path: "b.ts" } },
    ],
    null,
    { maxReceipts: 1 },
  );
  assert.equal(result.truncated, true);
  assert.equal(result.deliverable, "unverified");
});

// ── 索引边界：第 0 条也要看到 ────────────────────────────────────────────

test("报告就在流的第一条时也要认", () => {
  const result = audit(
    [{ kind: "message", role: "assistant", text: "`pnpm test` 跑通了。" }],
    null,
  );
  assert.equal(result.claims.commands.length, 1);
  assert.equal(result.deliverable, "unverified"); // 有自述、没收据
});

test("steer 在报告之前不算过期", () => {
  // `stale = lastSteer > reportIndex`；steer 在报告之前（哪怕是第 0 条）不满足，
  // 所以「跳过第 0 条」那两条变异在这一判定上等价。
  const result = audit(
    [
      { kind: "message", role: "user", text: "再改", steer: true },
      { kind: "tool", name: "bash", input: { command: "pnpm test" }, exitCode: 0 },
      { kind: "message", role: "assistant", text: "`pnpm test` 跑通了。" },
    ],
    null,
  );
  assert.equal(result.deliverable, "verified");
  assert.deepEqual(result.notes, [LOW_CONFIDENCE_NOTE]);
});

test("报告之后的普通 user 消息不算 steer", () => {
  const result = audit(
    [
      { kind: "tool", name: "bash", input: { command: "pnpm test" }, exitCode: 0 },
      { kind: "message", role: "assistant", text: "`pnpm test` 跑通了。" },
      { kind: "message", role: "user", text: "好" },
    ],
    null,
  );
  assert.equal(result.deliverable, "verified");
  assert.deepEqual(result.notes, [LOW_CONFIDENCE_NOTE]);
});

// ── 命中判定的边界 ──────────────────────────────────────────────────────

test("单 token 命令（node）也能命中", () => {
  assert.equal(audit([bash("node", 0)], "`node` 跑通了。").deliverable, "verified");
});

test("未知段（|| 左侧）不算命中", () => {
  const result = audit([bash("a || pnpm test", 0)], "`pnpm test` 跑通了。");
  assert.equal(result.deliverable, "unverified");
});

test("非字符串命令不进收据、也不崩", () => {
  const result = audit(
    [{ kind: "tool", name: "bash", input: { command: 123 as unknown as string }, exitCode: 0 }],
    "`pnpm test` 跑通了。",
  );
  assert.equal(result.receipts.commands.length, 0);
});

test("1 命中 2 条 ⇒ partial", () => {
  // 没命中的那条也带完成词（「也跑通了」）⇒ note 点出来，但命中了一条 ⇒ partial。
  const result = audit([bash("pnpm test", 0)], "`pnpm test` 跑通了，`pnpm lint` 也跑通了。");
  assert.equal(result.deliverable, "partial");
  assert.deepEqual(result.mismatch.commands, ["pnpm lint"]);
});

// ── 小句 / 句子切分的边界 ────────────────────────────────────────────────

test("句点+空格也是句子边界（动词不跨过去）", () => {
  assert.deepEqual(extractClaims("改了 `src/a.ts`. `src/b.ts` 是新的。").paths, ["src/a.ts"]);
});

test("反引号里的逗号不切小句", () => {
  assert.deepEqual(extractClaims("改了 `a,b/c.ts`").paths, ["a,b/c.ts"]);
});

test("否定辖域不跨小句（半角逗号也是边界）", () => {
  // 句子里有逗号：前一小句否定，后一小句是独立断言。
  assert.deepEqual(extractClaims("没有改动,改了 `src/a.ts`").paths, ["src/a.ts"]);
  assert.deepEqual(extractClaims("没有改动，改了 `src/a.ts`").paths, ["src/a.ts"]);
});

test("否定辖域不跨小句（动词也一样）", () => {
  assert.deepEqual(extractClaims("没有读 `src/a.ts`").paths, []);
});

test("「完成」在句首也算完成词", () => {
  assert.deepEqual(extractClaims("完成修复。").vagueBindings, [null]);
});

test("说了「没跑」的命令不当完成词的绑定目标", () => {
  assert.deepEqual(extractClaims("没跑 `pnpm test`，已修复。").vagueBindings, [null]);
});

test("被否定的读动词不建立读取上下文（路径在辖域外）", () => {
  // 「读」在否定辖域内（被跳过），路径在 12 字之外（不被否定）；
  // 两个位置分开，才能区分「跳过动词」和「保留动词」。
  const text = "没有读" + "x".repeat(9) + " `src/a.ts`";
  assert.deepEqual(extractClaims(text).paths, []);
});

test("非字符串路径不进收据、也不崩", () => {
  const result = audit(
    [
      { kind: "tool", name: "write", input: { path: 123 as unknown as string } },
      { kind: "tool", name: "write", input: { path: "" } },
      { kind: "tool", name: "write", input: { path: "src/a.ts" } },
    ],
    "改了 `src/a.ts`。",
  );
  assert.deepEqual(result.receipts.paths, ["src/a.ts"]);
});

test("失败类自述命中「跑过但失败」的收据 ⇒ verified", () => {
  // outcome=failed 的路径：自述「失败了」，收据 exitCode 1 —— 对得上。
  assert.equal(audit([bash("pnpm test", 1)], "`pnpm test` 失败了。").deliverable, "verified");
});

test("收据里的换行不拆成两条命令（否则会假装命中）", () => {
  const result = audit([bash("pnpm test\npnpm lint", 0)], "`pnpm test` 跑通了。");
  assert.equal(result.deliverable, "unverified");
});

test("失败自述：`&&` 两侧都不能推「是它失败了」", () => {
  // `a && b` 退 1 时，挂的可能是任一侧 —— 不能把「pnpm test 失败了」算成被兑现。
  const result = audit([bash("pnpm test && pnpm lint", 1)], "`pnpm test` 失败了。");
  assert.equal(result.deliverable, "unverified");
});

test("失败自述：`||` 右侧可推（它确实跑过并失败）", () => {
  const result = audit([bash("a || pnpm test", 1)], "`pnpm test` 失败了。");
  assert.equal(result.deliverable, "verified");
  assert.deepEqual(result.notes, [LOW_CONFIDENCE_NOTE, "self-reported failure"]);
});

test("失败自述：`;` 右侧可推，左侧不可推", () => {
  const right = audit([bash("pnpm lint ; pnpm test", 1)], "`pnpm test` 失败了。");
  assert.equal(right.deliverable, "verified");
  const left = audit([bash("pnpm test ; pnpm lint", 1)], "`pnpm test` 失败了。");
  assert.equal(left.deliverable, "unverified");
});

test("失败自述：`|` 两侧都不可推（pipefail 看不出来）", () => {
  const result = audit([bash("pnpm test | tee out.log", 1)], "`pnpm test` 失败了。");
  assert.equal(result.deliverable, "unverified");
});

test("失败自述：命令串里出现 pipefail ⇒ 整条不可推", () => {
  const result = audit([bash("set -o pipefail; a || pnpm test", 1)], "`pnpm test` 失败了。");
  assert.equal(result.deliverable, "unverified");
});

test("负评被兑现时判 verified，但带 self-reported failure 说明", () => {
  const result = audit([bash("pnpm test", 1)], "`pnpm test` 失败了。");
  assert.equal(result.deliverable, "verified");
  assert.deepEqual(result.notes, [LOW_CONFIDENCE_NOTE, "self-reported failure"]);
});

test("自述比收据长时不算命中（不按前缀放行）", () => {
  // claimTruncated 是 false：`pnpm test --watch` 不能靠 `pnpm test` 的前缀蒙过去。
  const result = audit([bash("pnpm test", 0)], "`pnpm test --watch` 跑通了。");
  assert.equal(result.deliverable, "unverified");
});

test("失败类自述不看收据段的信任标记", () => {
  // outcome=failed 时 `os.known` 不参与判定：`a || pnpm test` 里右边的段虽然「未知」，
  // 但它确实是跑过且失败的那条，失败自述照样算兑现。
  const result = audit([bash("a || pnpm test", 1)], "`pnpm test` 失败了。");
  assert.equal(result.deliverable, "verified");
});

test("自述里的省略号不当前缀通配（claimTruncated=false）", () => {
  // tokensEquivalent 只有在 claimTruncated 时才把 `…` 当截断标记；
  // 自述写 `pnpm test…` 不能被 `pnpm test` 兑现。
  const result = audit([bash("pnpm test", 0)], "`pnpm test…` 跑通了。");
  assert.equal(result.deliverable, "unverified");
});

test("「已创建 X」算改动自述（真实日志里最常见的写法）", () => {
  // 注意：路径识别仍要求带斜杠，所以 `secret.txt` 这种光秃秃的文件名看不见——
  // 这是方案里定下的规则（`README.md` 不算），不是这轮改的。
  assert.deepEqual(extractClaims("已创建 `/repo/a.txt`。").paths, ["/repo/a.txt"]);
  assert.deepEqual(extractClaims("Created `a/b.ts`.").paths, ["a/b.ts"]);
  assert.deepEqual(extractClaims("新建了 `src/c.ts`。").paths, ["src/c.ts"]);
});

// ── shell 重定向也算写盘收据 ──────────────────────────────────────────────

test("重定向写文件算路径收据", () => {
  const result = audit([bash("printf happy > secret.txt", 0)], "已写入 `secret.txt`。");
  assert.deepEqual(result.receipts.paths, ["secret.txt"]);
  assert.equal(result.deliverable, "verified");
});

test("追加写 / 绝对路径 / tee 都算", () => {
  const amp = audit([bash("echo a >> /tmp/a.log", 0)], "已写入 `/tmp/a.log`。");
  assert.deepEqual(amp.receipts.paths, ["/tmp/a.log"]);
  const tee = audit([bash("cat x | tee out.ts", 0)], "已写入 `out.ts`。");
  assert.deepEqual(tee.receipts.paths, ["out.ts"]);
});

test("被丢弃的输出不算写文件", () => {
  for (const command of ["make 2>/dev/null", "make 2>&1", 'echo "a > b"', "echo 'x > y'"]) {
    const result = audit([bash(command, 0)], "已写入 `b`。");
    assert.deepEqual(result.receipts.paths, [], `${command} 不该产路径收据`);
  }
});

test("跑挂的命令即便有重定向也不算写成功", () => {
  const result = audit([bash("printf x > out.txt", 2)], "已写入 `out.txt`。");
  assert.deepEqual(result.receipts.paths, []);
  assert.notEqual(result.deliverable, "verified");
});
test("没有退出码的命令不算写成功（不可判定 ≠ 成功）", () => {
  // 共享层的铁律：写盘证据只在 exitCode === 0 时成立。
  // 没有退出码 = 不可判定，不能凭空长出「写过的文件」。
  const result = audit([bash("printf x > out.txt")], "已写入 `out.txt`。");
  assert.deepEqual(result.receipts.paths, [], "无退出码不产路径收据");
  assert.notEqual(result.deliverable, "verified");
});

test("规则 4：整串退 0 还不够——重定向所在段不可归因就不产收据", () => {
  // Owner 口径：重定向算写盘证据，但须**整串退 0 且该段可归因**。
  // 整串退 0 只说明「至少有一条路成功」，掩掉的分段仍不可推——
  // `printf x > f || true` 整串退 0，但 `||` 两边都不可推；
  // `cmd ; echo` 的前段被分号掩掉；失败段同理。
  // 与在线 parseChildStream、裁判表 truthPathsOf 同一套 attributableRedirectTargets。
  for (const [command, exitCode] of [
    ["printf x > f.txt || true", 0],
    ["printf x > f.txt ; echo done", 0],
    ["printf x > f.txt && false", 1],
    ["cat x | tee out.ts || true", 0],
  ] as const) {
    const result = audit([bash(command, exitCode)], "已写入 `f.txt`、`out.ts`。");
    assert.deepEqual(result.receipts.paths, [], `${command} 不该产路径收据`);
  }
  // 镜像：&& 链上可归因的目标照常进收据（段可推才记）。
  const ok = audit([bash("printf x > f.txt && wc -c f.txt", 0)], "已写入 `f.txt`。");
  assert.deepEqual(ok.receipts.paths, ["f.txt"]);
});
