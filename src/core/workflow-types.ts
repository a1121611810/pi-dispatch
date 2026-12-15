// 执行者 Workflow 树的纯类型。零运行期导出。
// 落点 <bucket>/tasks/<taskId>/workflow.jsonl：追加不覆盖，一轮 plan 建树，后续 revise 打补丁。

export type WorkflowNodeStatus =
  | "pending"
  | "active"
  | "paused"
  | "done"
  | "superseded"
  | "retired";

export interface WorkflowRevision {
  round: number;
  /** 墙钟毫秒。 */
  at: number;
  from: WorkflowNodeStatus | null;
  to: WorkflowNodeStatus;
  progress?: [number, number];
  /** 必填：变更原因。 */
  note: string;
  /** 工具调用幂等键。 */
  callId?: string;
}

export interface WorkflowNode {
  id: string;
  parent?: string;
  title: string;
  doneWhen?: string;
  /** 同级权重，缺省 1。 */
  weight?: number;
  status: WorkflowNodeStatus;
  retireReason?: "superseded" | "canceled" | "replaced";
  history: WorkflowRevision[];
}

interface WorkflowEventBase {
  v: 1;
  seq: number;
  at: number;
  taskId: string;
  round: number;
  note: string;
  /** 单条事件超 64 KiB 时文本被截，置这一位。 */
  clipped?: true;
}

export type WorkflowEvent =
  | (WorkflowEventBase & { kind: "plan"; root: WorkflowNode[] })
  | (WorkflowEventBase & {
      kind: "revise";
      patches: Array<{
        id: string;
        status: WorkflowNodeStatus;
        progress?: [number, number];
        note: string;
      }>;
    })
  | (WorkflowEventBase & {
      kind: "lifecycle";
      status: "exited" | "paused" | "canceled" | "resumed";
    });
