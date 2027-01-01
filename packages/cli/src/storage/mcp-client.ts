export interface RemoteMcpClientOptions {
  url: string;
  apiKey: string;
  fetchImpl?: typeof fetch;
}

interface McpToolCallResponse {
  result?: {
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
    content?: Array<{ type: string; text?: string }>;
  };
  error?: { code: number; message: string };
}

export interface RemoteMcpClient {
  readonly endpoint: string;
  callTool<T = Record<string, unknown>>(
    name: string,
    args?: Record<string, unknown>,
  ): Promise<T>;
  callToolText(
    name: string,
    args?: Record<string, unknown>,
  ): Promise<string>;
}

export function normalizeMcpUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  return trimmed.endsWith("/mcp") ? trimmed : `${trimmed}/mcp`;
}

/**
 * Minimal stateless Streamable HTTP MCP JSON-RPC client for remote
 * Engram Team / Cloud instances (used by `push`, remote `export`, `compile-rules`).
 */
export function createRemoteMcpClient(
  opts: RemoteMcpClientOptions,
): RemoteMcpClient {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const endpoint = normalizeMcpUrl(opts.url);
  let nextId = 1;

  async function requestToolResult(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<NonNullable<McpToolCallResponse["result"]>> {
    const res = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${opts.apiKey}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: nextId++,
        method: "tools/call",
        params: {
          name,
          arguments: args,
        },
      }),
    });

    const rawText = await res.text();
    if (!res.ok) {
      throw new Error(
        `MCP HTTP ${res.status} calling ${name} at ${endpoint}: ${rawText.slice(0, 300)}`,
      );
    }

    let body: McpToolCallResponse;
    try {
      body = JSON.parse(rawText) as McpToolCallResponse;
    } catch {
      throw new Error(
        `Invalid JSON response calling ${name} at ${endpoint}: ${rawText.slice(0, 300)}`,
      );
    }

    if (body.error) {
      throw new Error(
        `MCP JSON-RPC error (${body.error.code}) calling ${name}: ${body.error.message}`,
      );
    }

    const toolRes = body.result;
    if (!toolRes) {
      throw new Error(`Empty MCP result calling ${name}`);
    }

    if (toolRes.isError) {
      const errText = toolRes.content?.[0]?.text ?? JSON.stringify(toolRes);
      throw new Error(`MCP tool ${name} failed: ${errText}`);
    }

    return toolRes;
  }

  async function callTool<T = Record<string, unknown>>(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<T> {
    const toolRes = await requestToolResult(name, args);

    if (toolRes.structuredContent !== undefined) {
      return toolRes.structuredContent as T;
    }

    const text = toolRes.content?.[0]?.text;
    if (text) {
      return JSON.parse(text) as T;
    }

    return {} as T;
  }

  async function callToolText(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<string> {
    const toolRes = await requestToolResult(name, args);
    return toolRes.content?.[0]?.text ?? "";
  }

  return { endpoint, callTool, callToolText };
}
