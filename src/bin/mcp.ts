// pi-dispatch 的 MCP stdio server：唯一工具 audit_session，与 pi 原生 session_audit 共用 runAudit。
// 协议纪律：stdout 只写 MCP JSON-RPC；任何诊断日志只能走 console.error（runner 本身不写 console）。

import { fileURLToPath } from "node:url";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import {
  AUDIT_TOOL_PARAMETERS,
  runAudit,
  summarizeAudit,
  type RunAuditOptions,
  type RunAuditOutcome,
} from "./audit-runner.ts";
import { isDirectInvocation } from "./entry-guard.ts";

export const MCP_TOOL_NAME = "audit_session";
export const MCP_SERVER_NAME = "pi-dispatch-audit";
export const MCP_TOOL_DESCRIPTION =
  "独立审计工具（不依赖 pi 扩展）。若宿主已提供原生 session_audit 工具，优先用原生工具。";

export type AuditCallToolResult = {
  content: Array<{ type: "text"; text: string }>;
  structuredContent: Record<string, unknown>;
  isError?: true;
};

/** 工具结果转换（纯函数）：业务判词 0/1 绝不带 isError；解析/用法失败（exitCode 2）才 isError: true。 */
export function toCallToolResult(outcome: RunAuditOutcome): AuditCallToolResult {
  const summary = summarizeAudit(outcome);
  const structuredContent: Record<string, unknown> = { ...summary };
  return {
    content: [{ type: "text", text: JSON.stringify(summary) }],
    structuredContent,
    ...(outcome.exitCode === 2 ? { isError: true as const } : {}),
  };
}

/** tools/list 声明（纯函数，inputSchema 与 pi 原生 session_audit 共用同一常量）。 */
export function listAuditTools(): {
  tools: Array<{
    name: string;
    description: string;
    inputSchema: typeof AUDIT_TOOL_PARAMETERS;
  }>;
} {
  return {
    tools: [
      {
        name: MCP_TOOL_NAME,
        description: MCP_TOOL_DESCRIPTION,
        inputSchema: AUDIT_TOOL_PARAMETERS,
      },
    ],
  };
}

export function createMcpServer(): Server {
  const server = new Server(
    { name: MCP_SERVER_NAME, version: "0.14.0" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, () => listAuditTools());
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const args = (request.params.arguments ?? {}) as RunAuditOptions;
    const outcome = await runAudit(args);
    return toCallToolResult(outcome);
  });
  return server;
}

export async function startMcpServer(): Promise<void> {
  const server = createMcpServer();
  await server.connect(new StdioServerTransport());
}

if (isDirectInvocation(process.argv[1], fileURLToPath(import.meta.url))) {
  startMcpServer().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
