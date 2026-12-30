import { execFile } from "node:child_process";

export interface ProcessRow {
  pid: number;
  ppid: number;
  pgid: number;
}

export function parseProcessTable(output: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of output.split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 3) continue;
    const pid = Number(parts[0]);
    const ppid = Number(parts[1]);
    const pgid = Number(parts[2]);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid) || !Number.isInteger(pgid)) continue;
    if (pid <= 0) continue;
    rows.push({ pid, ppid, pgid });
  }
  return rows;
}

export function planDescendantKill(
  rows: readonly ProcessRow[],
  rootPid: number,
  selfPid = process.pid,
  selfPgid = 0,
): number[] {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return [];
  const byParent = new Map<number, ProcessRow[]>();
  for (const row of rows) {
    if (row.pid <= 0) continue;
    const list = byParent.get(row.ppid) || [];
    list.push(row);
    byParent.set(row.ppid, list);
  }
  const visited = new Set<number>([rootPid]);
  const leavesFirst: number[] = [];
  const walk = (pid: number): void => {
    for (const child of byParent.get(pid) || []) {
      if (visited.has(child.pid)) continue;
      visited.add(child.pid);
      walk(child.pid);
      if (child.pid !== selfPid && !(selfPgid > 0 && child.pgid === selfPgid)) {
        leavesFirst.push(child.pid);
      }
    }
  };
  walk(rootPid);
  if (rootPid !== selfPid) leavesFirst.push(rootPid);
  return leavesFirst;
}

/**
 * 固定名单在宽限后的幸存筛选：只看固定名单内的 PID（根中途退出导致子进程 reparent 也不丢），
 * 排除自身 pid 与自身 pgid 的非根行；不做第二次 PPID 后代搜索。
 */
export function survivingTreeTargets(
  rows: readonly ProcessRow[],
  fixedTargets: readonly number[],
  selfPid: number,
  selfPgid: number,
  rootPid: number,
): number[] {
  const liveByPid = new Map(rows.map((row) => [row.pid, row]));
  const out: number[] = [];
  for (const pid of fixedTargets) {
    if (pid <= 0 || pid === selfPid || out.includes(pid)) continue;
    const row = liveByPid.get(pid);
    if (!row) continue;
    if (pid !== rootPid && selfPgid > 0 && row.pgid === selfPgid) continue;
    out.push(pid);
  }
  return out;
}

export interface ProcessTreeDeps {
  readTable?: () => Promise<string>;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  sleep?: (ms: number) => Promise<void>;
  selfPid?: number;
  selfPgid?: number;
  termGraceMs?: number;
  /** 调用方（如 stop）提前抓好的固定目标名单，传了就绝不在根死后重新找 PPID 树。 */
  fixedTargets?: readonly number[];
}

function defaultReadTable(): Promise<string> {
  return new Promise((resolvePromise) => {
    execFile(
      "ps",
      ["-eo", "pid=,ppid=,pgid="],
      { encoding: "utf8", timeout: 2000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => {
        resolvePromise(error ? "" : String(stdout));
      },
    );
  });
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    const timer = setTimeout(resolvePromise, ms);
    timer.unref();
  });
}

function defaultKill(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(pid, sig);
  } catch {
    // ESRCH：进程已退出
  }
}

function ownIds(deps: ProcessTreeDeps): { selfPid: number; selfPgid: number } {
  const selfPid = deps.selfPid ?? process.pid;
  if (deps.selfPgid !== undefined) return { selfPid, selfPgid: deps.selfPgid };
  const getpgid = (process as unknown as { getpgid?: (pid: number) => number }).getpgid;
  if (typeof getpgid !== "function") return { selfPid, selfPgid: 0 };
  try {
    const pgid = getpgid.call(process, selfPid);
    return { selfPid, selfPgid: Math.max(0, pgid) };
  } catch {
    return { selfPid, selfPgid: 0 };
  }
}

export async function captureProcessTreeTargets(
  rootPid: number,
  deps: Pick<ProcessTreeDeps, "readTable" | "selfPid" | "selfPgid"> = {},
): Promise<number[]> {
  const readTable = deps.readTable || defaultReadTable;
  const { selfPid, selfPgid } = ownIds(deps);
  try {
    return planDescendantKill(parseProcessTable(await readTable()), rootPid, selfPid, selfPgid);
  } catch {
    return rootPid > 0 && rootPid !== selfPid ? [rootPid] : [];
  }
}

export async function signalDescendantTree(
  rootPid: number,
  signal: NodeJS.Signals,
  deps: ProcessTreeDeps = {},
): Promise<number[]> {
  const readTable = deps.readTable || defaultReadTable;
  const kill = deps.kill || defaultKill;
  const { selfPid, selfPgid } = ownIds(deps);
  let text = "";
  try {
    text = await readTable();
  } catch {
    return [];
  }
  const targets = planDescendantKill(parseProcessTable(text), rootPid, selfPid, selfPgid);
  for (const pid of targets) kill(pid, signal);
  return targets;
}

/**
 * SIGTERM（固定目标名单先叶后根）→ 宽限（默认 2s）→ 仍存活名单成员 SIGKILL。
 * 宽限前后都不再按新 PPID 表重找后代，避免根死掉、子进程 reparent 后漏杀。
 */
export async function terminateExternalTree(
  rootPid: number,
  deps: ProcessTreeDeps = {},
): Promise<void> {
  const sleep = deps.sleep || defaultSleep;
  const readTable = deps.readTable || defaultReadTable;
  const kill = deps.kill || defaultKill;
  const { selfPid, selfPgid } = ownIds(deps);
  const fixed = deps.fixedTargets
    ? [...deps.fixedTargets]
    : await captureProcessTreeTargets(rootPid, { readTable, selfPid, selfPgid });
  for (const pid of fixed) {
    if (pid > 0 && pid !== selfPid) kill(pid, "SIGTERM");
  }
  await sleep(deps.termGraceMs ?? 2000);
  let rows: ProcessRow[] = [];
  try {
    rows = parseProcessTable(await readTable());
  } catch {
    rows = [];
  }
  const survivors = survivingTreeTargets(rows, fixed, selfPid, selfPgid, rootPid);
  for (const pid of survivors) kill(pid, "SIGKILL");
}
