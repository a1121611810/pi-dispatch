export type BlindArm = "pi" | "freehand";

export interface BlindAbSample {
  pairId: string;
  arm: BlindArm;
  passed: boolean;
  infraFailed?: boolean;
}

export interface BlindArmSummary {
  assigned: number;
  succeeded: number;
  infraFailed: number;
  /** ITT：分子只算 succeeded，分母恒为最初分配数 assigned。 */
  ittPassRate: number;
  /** 完成者口径：仅在 succeeded + 非 infra 失败上算（透明附列，不替代 ITT）。 */
  completerCount: number;
  completerPassRate: number;
}

export interface BlindAbSummary {
  totalAssigned: number;
  pi: BlindArmSummary;
  freehand: BlindArmSummary;
}

function summarizeArm(samples: readonly BlindAbSample[], arm: BlindArm): BlindArmSummary {
  const assignedRows = samples.filter((s) => s.arm === arm);
  const assigned = assignedRows.length;
  const succeeded = assignedRows.filter((s) => s.passed && !s.infraFailed).length;
  const infraFailed = assignedRows.filter((s) => s.infraFailed === true).length;
  const completerCount = assigned - infraFailed;
  return {
    assigned,
    succeeded,
    infraFailed,
    ittPassRate: assigned > 0 ? succeeded / assigned : 0,
    completerCount,
    completerPassRate: completerCount > 0 ? succeeded / completerCount : 0,
  };
}

/**
 * A/B 汇总：主指标强制 ITT 分母。
 * 若给 `{ assigned, results }`，分母只认最初分配的 assigned（结果缺失/infra 崩都在分母里）；
 * 若直接给数组，每个元素代表一个最初分配的样本（调用方不得预先剔除 infra 样本）。
 */
export function summarizeBlindAb(
  input:
    | readonly BlindAbSample[]
    | {
        assigned: ReadonlyArray<{ pairId: string; arm: BlindArm }>;
        results: readonly BlindAbSample[];
      },
): BlindAbSummary {
  let samples: BlindAbSample[];
  if (Array.isArray(input)) {
    samples = input.map((s) => ({ ...s }));
  } else {
    const boxed = input as {
      assigned: ReadonlyArray<{ pairId: string; arm: BlindArm }>;
      results: readonly BlindAbSample[];
    };
    samples = boxed.assigned.map((slot) => {
      const found = boxed.results.find((r) => r.pairId === slot.pairId && r.arm === slot.arm);
      return found
        ? { ...found }
        : { pairId: slot.pairId, arm: slot.arm, passed: false, infraFailed: true };
    });
  }
  return {
    totalAssigned: samples.length,
    pi: summarizeArm(samples, "pi"),
    freehand: summarizeArm(samples, "freehand"),
  };
}

export type BlindEvalPhase = "blind" | "scores-written" | "revealed";

/**
 * 盲评揭盲状态机：在 scores 写入持久层（persistScores 同步完成）之前，
 * 绝不调用 readKey；reveal() 幂等返回缓存 key，不重复读盘。
 */
export class BlindEvalStage {
  #phase: BlindEvalPhase = "blind";
  #keyCache: unknown;
  readonly #io: {
    persistScores: (scores: unknown) => void;
    readKey: () => unknown;
  };

  constructor(io: { persistScores: (scores: unknown) => void; readKey: () => unknown }) {
    this.#io = io;
  }

  get phase(): BlindEvalPhase {
    return this.#phase;
  }

  recordScores(scores: unknown): void {
    if (this.#phase !== "blind") throw new Error("scores 已写入，不能改写后再揭盲");
    this.#io.persistScores(scores);
    this.#phase = "scores-written";
  }

  reveal(): unknown {
    if (this.#phase === "blind") {
      throw new Error("盲评评分尚未写入 scores.json，禁止读取 unblinding-key");
    }
    if (this.#phase === "scores-written") {
      this.#keyCache = this.#io.readKey();
      this.#phase = "revealed";
    }
    return this.#keyCache;
  }
}

/** 盲评包元数据卫生检查：不允许 backend / freehand 标签混入 A/B 目录内容。 */
export function blindPackIsClean(texts: readonly string[]): boolean {
  return texts.every((text) => !/\b(?:backend|freehand)\b/i.test(text));
}
