import {
  handleJsonRpc as coreHandleJsonRpc,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type McpHandlerOptions as CoreMcpHandlerOptions,
} from "@engram/core";
import { defaultSkillsRoot, readSkillMarkdown } from "./skills.js";

export type { JsonRpcId, JsonRpcRequest, JsonRpcResponse } from "@engram/core";

export type McpHandlerOptions = Omit<
  CoreMcpHandlerOptions,
  "readSkillMarkdown"
>;

export async function handleJsonRpc(
  body: JsonRpcRequest,
  authorization: string | undefined,
  opts: McpHandlerOptions,
): Promise<{
  status: number;
  response: JsonRpcResponse | null;
  headers?: Record<string, string>;
}> {
  const skillsRoot = opts.skillsRoot ?? defaultSkillsRoot();
  return coreHandleJsonRpc(body, authorization, {
    ...opts,
    skillsRoot,
    readSkillMarkdown: (root) => readSkillMarkdown(root ?? skillsRoot),
  });
}

export function getSkillMarkdownFile(skillsRoot?: string): string {
  return readSkillMarkdown(skillsRoot ?? defaultSkillsRoot());
}
