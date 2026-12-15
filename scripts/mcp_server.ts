import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.ts";
import { assertSqliteFts5Available } from "../src/runtime_check.ts";
import { ArchiveStorage } from "../src/storage.ts";
import { APP_VERSION } from "../src/version.ts";

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
  };
}

export const MCP_TOOLS = [
  {
    name: "archive_search",
    description:
      "全文搜尋本機 AI 對話、社群訊息、活動紀錄與個人筆記封存庫（唯讀）。預設排除標記為敏感的對話。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "搜尋關鍵字（支援中文與英文）" },
        platform: { type: "string", description: "可選：限定平台（如 chatgpt, claude, line, notes）" },
        limit: { type: "number", description: "最多回傳筆數（1-50，預設 15）" },
        exclude_sensitive: {
          type: "boolean",
          description: "是否排除含敏感標記的對話（預設 true）",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "archive_get_conversation",
    description: "依對話 ID 取得完整訊息內容與中繼資料（唯讀）。預設拒絕回傳含敏感標記的對話。",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "number", description: "對話數字 ID" },
        include_deleted: { type: "boolean", description: "是否包含已刪除訊息（預設 false）" },
        exclude_sensitive: {
          type: "boolean",
          description: "是否拒絕讀取含敏感標記的對話（預設 true）",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "archive_timeline_day",
    description: "讀取指定台北日期（YYYY-MM-DD）的跨平台時間軸訊息紀錄（唯讀）。",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "台北日期，格式 YYYY-MM-DD" },
        limit: { type: "number", description: "最多回傳筆數（1-200，預設 80）" },
        exclude_sensitive: {
          type: "boolean",
          description: "是否排除含敏感標記的對話訊息（預設 true）",
        },
      },
      required: ["date"],
    },
  },
  {
    name: "archive_list_life_stages_and_people",
    description: "列出使用者已建立的人生階段（Life Stages）與跨平台人物通訊錄（People）。",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
];

function toolTextResult(payload: unknown, isError = false) {
  return {
    content: [
      {
        type: "text",
        text: typeof payload === "string" ? payload : JSON.stringify(payload, null, 2),
      },
    ],
    ...(isError ? { isError: true } : {}),
  };
}

/**
 * P3-3: Pure JSON-RPC 2.0 MCP request dispatcher (read-only).
 * Exported so both stdio transport and unit tests share identical logic.
 */
export function handleMcpRequest(
  storage: ArchiveStorage,
  req: JsonRpcRequest
): JsonRpcResponse | null {
  const id = req.id === undefined ? null : req.id;

  // JSON-RPC notifications have no id and expect no response
  if (req.method === "notifications/initialized" || req.method === "notifications/cancelled") {
    return null;
  }

  if (req.method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (req.method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: {
          tools: {},
        },
        serverInfo: {
          name: "ai-archive-suite-mcp",
          version: APP_VERSION,
        },
      },
    };
  }

  if (req.method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: { tools: MCP_TOOLS },
    };
  }

  if (req.method === "tools/call") {
    const params = req.params || {};
    const toolName = String(params.name || "");
    const args = (params.arguments && typeof params.arguments === "object"
      ? params.arguments
      : {}) as Record<string, unknown>;

    if (toolName === "archive_search") {
      const query = String(args.query || "").trim();
      if (!query) {
        return { jsonrpc: "2.0", id, result: toolTextResult({ error: "缺少搜尋關鍵字 query" }, true) };
      }
      const platform = typeof args.platform === "string" ? args.platform.trim() : "";
      const limit = Math.max(1, Math.min(50, Number(args.limit) || 15));
      const excludeSensitive = args.exclude_sensitive !== false;
      const res = storage.listConversations({
        query,
        platform: platform || "",
        limit: excludeSensitive ? limit * 2 : limit,
        offset: 0,
      });
      const filtered = excludeSensitive
        ? res.items.filter((h) => !h.has_sensitive).slice(0, limit)
        : res.items.slice(0, limit);
      return {
        jsonrpc: "2.0",
        id,
        result: toolTextResult({
          query,
          exclude_sensitive: excludeSensitive,
          count: filtered.length,
          hits: filtered.map((h) => ({
            conversation_id: h.id,
            platform: h.platform,
            account_id: h.account_id,
            title: h.title,
            updated_at: h.updated_at,
            message_count: h.message_count,
            snippet: h.snippet || "",
          })),
        }),
      };
    }

    if (toolName === "archive_get_conversation") {
      const convId = Number(args.id);
      if (!Number.isInteger(convId) || convId <= 0) {
        return { jsonrpc: "2.0", id, result: toolTextResult({ error: "無效的對話 ID" }, true) };
      }
      const excludeSensitive = args.exclude_sensitive !== false;
      const includeDeleted = Boolean(args.include_deleted);
      const detail = storage.getConversation(convId);
      if (!detail) {
        return { jsonrpc: "2.0", id, result: toolTextResult({ error: "找不到該對話" }, true) };
      }
      if (excludeSensitive && detail.has_sensitive) {
        return {
          jsonrpc: "2.0",
          id,
          result: toolTextResult(
            {
              error: "此對話包含敏感資訊標記，預設已阻擋回傳；若確認要讀取請傳入 exclude_sensitive: false。",
              conversation_id: detail.id,
              title: detail.title,
              has_sensitive: true,
            },
            true
          ),
        };
      }
      return {
        jsonrpc: "2.0",
        id,
        result: toolTextResult({
          id: detail.id,
          platform: detail.platform,
          account_id: detail.account_id,
          title: detail.title,
          created_at: detail.created_at,
          updated_at: detail.updated_at,
          model_name: detail.model_name,
          system_prompt: detail.system_prompt,
          messages: detail.messages.map((m) => ({
            seq: m.seq,
            role: m.role,
            speaker: m.speaker,
            content_md: m.content_md,
            created_at: m.created_at,
            model_name: m.model_name,
          })),
          ...(includeDeleted ? { deleted_messages: detail.deleted_messages } : {}),
        }),
      };
    }

    if (toolName === "archive_timeline_day") {
      const date = String(args.date || "").trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return { jsonrpc: "2.0", id, result: toolTextResult({ error: "日期格式必須為 YYYY-MM-DD" }, true) };
      }
      const limit = Math.max(1, Math.min(200, Number(args.limit) || 80));
      const excludeSensitive = args.exclude_sensitive !== false;
      const res = storage.getTimelineMessages({
        date,
        limit,
        offset: 0,
      });
      const sensitiveCache = new Map<number, boolean>();
      const items = excludeSensitive
        ? res.items.filter((m) => {
            let isSens = sensitiveCache.get(m.conversation_id);
            if (isSens === undefined) {
              const c = storage.getConversation(m.conversation_id);
              isSens = Boolean(c?.has_sensitive);
              sensitiveCache.set(m.conversation_id, isSens);
            }
            return !isSens;
          })
        : res.items;
      return {
        jsonrpc: "2.0",
        id,
        result: toolTextResult({
          date,
          exclude_sensitive: excludeSensitive,
          total: items.length,
          messages: items.map((m) => ({
            conversation_id: m.conversation_id,
            platform: m.platform,
            conversation_title: m.conversation_title,
            role: m.role,
            speaker: m.speaker,
            content_md: m.content_md,
            created_at: m.created_at,
            taipei_time: m.taipei_time,
          })),
        }),
      };
    }

    if (toolName === "archive_list_life_stages_and_people") {
      return {
        jsonrpc: "2.0",
        id,
        result: toolTextResult({
          life_stages: storage.listLifeStages(),
          people: storage.listPeople(),
        }),
      };
    }

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `未知工具：${toolName}` },
    };
  }

  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `不支援的 MCP 方法：${req.method}` },
  };
}

function startStdioMcpServer() {
  const cfg = loadConfig();
  const storage = new ArchiveStorage({
    archive_dir: cfg.archive_dir,
    read_only: true,
    skip_readme_write: true,
    skip_audit_log_write: true,
  });

  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      try {
        const req = JSON.parse(line) as JsonRpcRequest;
        const resp = handleMcpRequest(storage, req);
        if (resp) {
          process.stdout.write(`${JSON.stringify(resp)}\n`);
        }
      } catch (err) {
        const errResp: JsonRpcResponse = {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32700,
            message: `JSON 解析失敗：${err instanceof Error ? err.message : String(err)}`,
          },
        };
        process.stdout.write(`${JSON.stringify(errResp)}\n`);
      }
    }
  });

  process.stdin.on("end", () => {
    storage.close();
  });
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  assertSqliteFts5Available();
  startStdioMcpServer();
}
