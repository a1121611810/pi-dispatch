# 发版

这条 loop 从「决定发版」到「npm 上能装」，全部步骤都是实测过的（v0.1.1 走过一遍完整链路，含 CI 发布）。

## 触发

人决定发版。没有自动发版——版本号选错一个字符就发出去撤不回来。

## 步骤

### 1. 写 CHANGELOG 条目

按下面 8 步走。**EN/ZH 文件结构的切换必须和本版同一次发版**：默认文件只放 0.7.0 起的英文，
老段留在 `CHANGELOG.zh-CN.md`。砍掉这次改动会静默把「0.7.0」推给 0.6.x 的用户。

1. 看 diff，分两栏：**使用者能感知** / **内部账目**。只把前者写进条目。
2. 在 `CHANGELOG.md` 顶部写**英文**条目：`## [x.y.z] - YYYY-MM-DD`，按下面的规则写：
   主语是使用者；先说行为后说机制；要动手就给可复制的命令；只留用户能对照的事实；
   内部符号不进。
3. 英文条目过一遍 `humanizer:humanizer`（口吻样本 = `README.md`）。
4. 从**润色后**的英文翻成中文，写进 `CHANGELOG.zh-CN.md` 对应的版本段——两份天然对齐。
5. 中文条目过一遍 `humanizer-zh`（样本 = 现有中文条目）。
6. 跑四条检查（C1–C4，走 `pnpm test`，规则在 `scripts/changelog.ts`）。
7. 人判自查表，五问：升级后我看到什么变化？要动手吗？每个名词和数字我能对照吗？
   机制细节去哪了？条目里有没有内部路径或脚本名？
8. 机制细节补进 `docs/spec/core-spec.html`；条目里只留用户能用的结论。

过 humanizer 时守住这几条：保留全部事实、数字、行内代码、命令与路径原样；不新增原文没有
的事实；保留否定与限定（「不再」「仅」「可能」不能改成「一定」）；每条的首句结论与末尾
影响说明都不能删；不得把内部路径或脚本名补回条目。

判断依据是 diff，不是记忆：先看这次到底改了什么，再写。

### 2. 改版本号

```bash
node -e "const fs=require('fs');const p=JSON.parse(fs.readFileSync('package.json','utf8'));p.version='x.y.z';fs.writeFileSync('package.json',JSON.stringify(p,null,2)+'\n')"
```

### 3. 重建 dist 并跑门禁

dist 入库（`pi install git:` 靠它），所以版本号改完也要重建一次：

```bash
export TMPDIR=$(getconf DARWIN_USER_TEMP_DIR)   # 本机必须，否则 worktree 用例假红
pnpm build
pnpm exec oxfmt --check && pnpm lint && pnpm check && pnpm test && pnpm check:privacy
pnpm build:check                                # 提交后才有意义：产物与源码一致
```

### 4. 提交并推

`main` 受保护，但管理员可绕过——作者的常规路径是直接推：

```bash
git add -A
git commit -m "chore(release): x.y.z"
git push origin main
```

（非管理员只能走 PR，且必须 `gate` 绿。）

### 5. 打 tag

tag 是这次发布的身份：它指着 tarball 构建自的那个 commit。

```bash
git tag vX.Y.Z          # 注意：tag 是 v 前缀 + package.json 的 version，必须逐字相同
git push origin vX.Y.Z
```

## CI 会做什么

`.github/workflows/ci.yml` 有两个 job：

```
gate    每次 push / PR 都跑：install → build → fmt/lint/check/test/privacy/breakpoints
publish 只在 push tag v* 时跑（needs: gate）：
        1. 校验 tag 与 package.json 的 version 一致，不一致就红
        2. pnpm install --frozen-lockfile（devDeps 要有，构建要它）
        3. pnpm build → npm run prepack（prepack 会再 build 一次）
        4. npm publish --access public
           认证走 npm trusted publishing（OIDC），没有 NPM_TOKEN
           attestation 由 npm 自动生成，不需要 --provenance
```

**publish 自己先跑一遍 gate**：tag 是人打的，不能只信上一次 run 的结论。代价是同一个 commit 的 gate 会跑两遍（push main 一次、tag 一次），一次多约 7 分钟。这个冗余是故意的。

## 失败怎么处理

| 症状                                           | 原因                                             | 处理                                |
| ---------------------------------------------- | ------------------------------------------------ | ----------------------------------- |
| `tag vX.Y.Z 与 package.json 版本 x.y.z 不一致` | tag 和 version 没对上                            | 改 version 或重打 tag               |
| `ENEEDAUTH` / PUT 404                          | trusted publisher 的 workflow 文件名或 repo 填错 | 去 npmjs 设置页改，删 tag 重打      |
| prepublishOnly 挂了                            | CI 环境暴露了本地没跑到的门禁问题                | 本地复现（注意 `TMPDIR`），修完重发 |
| 版本已存在（`E403 cannot publish over`）       | 重复发同一个版本号                               | bump 到新版本                       |

重发前先删 tag，否则 push 会被拒：

```bash
git tag -d vX.Y.Z && git push origin :refs/tags/vX.Y.Z
```

## 外部前置（一次性，已完成）

- 仓库公开（attestation 需要）
- npm 上 `@goodali` scope 归作者，包名 `@goodali/pi-dispatch` 未被占用
- npm 上配好 trusted publisher：publisher = GitHub Actions，org = `a1121611810`，repo = `pi-dispatch`，workflow filename = **`ci.yml`**（不是 `publish.yml`——发布 job 写在 ci.yml 里）
- Publishing access 收到最严一档（disallow bypass-2fa tokens）：OIDC 不受影响，本地手动发布要 OTP

## 不做的事

- **不在本地手动 `npm publish`**：CI 出来的 tarball 带 provenance，能追到 commit 和 workflow；本地发的追不到。
- **不跳过 gate**：`--no-verify`、临时删测试都不行。门禁红就是有问题。
- **不为了「让 CI 过去」改断言**。
