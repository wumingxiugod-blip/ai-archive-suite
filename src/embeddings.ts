import type { JobProgressReport } from "./job_progress.ts";
import { isLoopbackHttpUrl } from "./config.ts";
import type { ArchiveStorage, ConversationSummary } from "./storage.ts";

export interface EmbeddingConfig {
  enabled: boolean;
  endpoint: string;
  model: string;
}

export interface HybridSearchHit {
  conversation_id: number;
  platform: string;
  account_id: string;
  title: string;
  snippet: string;
  updated_at: string;
  message_count: number;
  has_sensitive: boolean;
  hybrid_score: number;
  match_sources: Array<"fts" | "semantic">;
  semantic_similarity?: number;
}

export interface HybridSearchResult {
  query: string;
  mode: "hybrid" | "fts_only";
  fallback_reason?: string;
  hits: HybridSearchHit[];
}

export interface EmbeddingReindexResult {
  ok: boolean;
  indexed: number;
  skipped: number;
  failed: number;
  model: string;
  error?: string;
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (!a.length || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i];
    const vb = b[i];
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

/**
 * Reciprocal Rank Fusion (RRF) combining ranked conversation ID lists from FTS5 and dense vectors.
 */
export function reciprocalRankFusion(
  ftsRankedIds: number[],
  semanticRankedIds: number[],
  k: number = 60
): Array<{ id: number; score: number }> {
  const scores = new Map<number, number>();
  ftsRankedIds.forEach((id, idx) => {
    scores.set(id, (scores.get(id) || 0) + 1 / (k + idx + 1));
  });
  semanticRankedIds.forEach((id, idx) => {
    scores.set(id, (scores.get(id) || 0) + 1 / (k + idx + 1));
  });
  return Array.from(scores.entries())
    .map(([id, score]) => ({ id, score }))
    .sort((a, b) => b.score - a.score);
}

/**
 * Fetches an embedding vector strictly from a local loopback HTTP endpoint
 * (Ollama `/api/embeddings` / `/api/embed` or OpenAI-compatible `/v1/embeddings`).
 */
export async function fetchLocalEmbedding(
  endpoint: string,
  model: string,
  text: string,
  timeoutMs: number = 15_000
): Promise<number[]> {
  const trimmedUrl = String(endpoint || "").trim();
  const trimmedModel = String(model || "").trim();
  if (!isLoopbackHttpUrl(trimmedUrl)) {
    throw new Error("語意向量端點僅允許本機位址（127.0.0.1 / localhost / ::1）");
  }
  if (!trimmedModel) {
    throw new Error("請先在設定中填寫本機 Embedding 模型名稱（例如 nomic-embed-text）");
  }

  const inputText = String(text || "").slice(0, 8000);
  const isOpenAiCompat = /\/v1\/embeddings/i.test(trimmedUrl);
  const isOllamaEmbed = /\/api\/embed(?:\/)?$/i.test(trimmedUrl);
  const body = isOpenAiCompat
    ? { model: trimmedModel, input: inputText }
    : isOllamaEmbed
      ? { model: trimmedModel, input: inputText }
      : { model: trimmedModel, prompt: inputText };

  const resp = await fetch(trimmedUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!resp.ok) {
    throw new Error(`本機 Embedding 服務回傳 HTTP ${resp.status}`);
  }
  const data = (await resp.json()) as {
    embedding?: number[];
    embeddings?: number[][];
    data?: Array<{ embedding?: number[] }>;
  };

  const vec =
    (Array.isArray(data?.embedding) ? data.embedding : null) ||
    (Array.isArray(data?.embeddings?.[0]) ? data.embeddings[0] : null) ||
    (Array.isArray(data?.data?.[0]?.embedding) ? data.data[0].embedding : null);

  if (!vec || vec.length === 0 || !vec.every((n) => typeof n === "number" && Number.isFinite(n))) {
    throw new Error("本機 Embedding 服務回傳格式無法解析");
  }
  return vec;
}

export async function reindexConversationEmbeddings(
  storage: ArchiveStorage,
  cfg: EmbeddingConfig,
  options?: { limit?: number; onProgress?: JobProgressReport }
): Promise<EmbeddingReindexResult> {
  const model = String(cfg.model || "").trim();
  if (!cfg.enabled) {
    return { ok: false, indexed: 0, skipped: 0, failed: 0, model, error: "尚未啟用本機語意搜尋" };
  }
  if (!isLoopbackHttpUrl(cfg.endpoint)) {
    return {
      ok: false,
      indexed: 0,
      skipped: 0,
      failed: 0,
      model,
      error: "Embedding 端點必須為本機位址（127.0.0.1 / localhost）",
    };
  }
  if (!model) {
    return { ok: false, indexed: 0, skipped: 0, failed: 0, model, error: "尚未設定 Embedding 模型名稱" };
  }

  const limit = Math.max(1, Math.min(500, options?.limit ?? 100));
  const targets = storage.listConversationsForEmbedding(model, limit);
  let indexed = 0;
  let skipped = 0;
  let failed = 0;

  let processedTargets = 0;
  options?.onProgress?.({ phase: "建立語意索引", done: 0, total: targets.length });
  for (const t of targets) {
    options?.onProgress?.({ phase: "建立語意索引", done: processedTargets, total: targets.length });
    processedTargets += 1;
    if (!t.text.trim()) {
      skipped += 1;
      continue;
    }
    try {
      const vector = await fetchLocalEmbedding(cfg.endpoint, model, t.text);
      storage.saveConversationEmbedding({
        conversation_id: t.id,
        model,
        vector,
        content_hash: t.content_hash,
      });
      indexed += 1;
    } catch {
      failed += 1;
      if (failed >= 3 && indexed === 0) {
        return {
          ok: false,
          indexed,
          skipped,
          failed,
          model,
          error: "無法連線本機 Embedding 服務，請確認本機模型服務已啟動。",
        };
      }
    }
  }

  return { ok: failed === 0 || indexed > 0, indexed, skipped, failed, model };
}

function summaryToHybridHit(item: ConversationSummary, rankIdx: number): HybridSearchHit {
  return {
    conversation_id: item.id,
    platform: item.platform,
    account_id: item.account_id,
    title: item.title,
    snippet: item.snippet || "",
    updated_at: item.updated_at,
    message_count: item.message_count,
    has_sensitive: item.has_sensitive,
    hybrid_score: 1 / (60 + rankIdx + 1),
    match_sources: ["fts"],
  };
}

/**
 * P3-4: Hybrid Search combining FTS5 lexical hits + local loopback vector similarity via RRF.
 * Automatically and silently falls back to FTS5 when semantic search is disabled or unavailable.
 */
export async function hybridSearch(
  storage: ArchiveStorage,
  query: string,
  cfg: EmbeddingConfig,
  options?: { platform?: string; limit?: number }
): Promise<HybridSearchResult> {
  const limit = Math.max(1, Math.min(100, options?.limit ?? 30));
  const ftsRes = storage.listConversations({
    query,
    platform: options?.platform || "",
    limit,
    offset: 0,
  });
  const ftsItems = ftsRes.items;

  const ftsFallback = (reason: string): HybridSearchResult => ({
    query,
    mode: "fts_only",
    fallback_reason: reason,
    hits: ftsItems.map((item, i) => summaryToHybridHit(item, i)),
  });

  if (!cfg.enabled || !cfg.model.trim() || !isLoopbackHttpUrl(cfg.endpoint)) {
    return ftsFallback("semantic_disabled");
  }

  const storedVectors = storage.listConversationEmbeddings(cfg.model.trim());
  if (storedVectors.length === 0) {
    return ftsFallback("no_embeddings_indexed");
  }

  let queryVec: number[];
  try {
    queryVec = await fetchLocalEmbedding(cfg.endpoint, cfg.model.trim(), query, 8000);
  } catch {
    return ftsFallback("embedding_endpoint_unreachable");
  }

  const indexById = new Map(storage.listAllConversationIndexEntries().map((e) => [e.id, e]));
  const scored = storedVectors
    .filter((v) => {
      if (!options?.platform) return true;
      const meta = indexById.get(v.conversation_id);
      return meta ? meta.platform === options.platform : false;
    })
    .map((v) => ({
      ...v,
      similarity: cosineSimilarity(queryVec, v.vector),
    }))
    .filter((v) => v.similarity > 0.2)
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, limit);

  if (scored.length === 0) {
    return ftsFallback("no_semantic_matches");
  }

  const ftsByConv = new Map<number, ConversationSummary>();
  const ftsConvOrder: number[] = [];
  for (const item of ftsItems) {
    if (!ftsByConv.has(item.id)) {
      ftsByConv.set(item.id, item);
      ftsConvOrder.push(item.id);
    }
  }

  const semByConv = new Map(scored.map((s) => [s.conversation_id, s]));
  const fused = reciprocalRankFusion(
    ftsConvOrder,
    scored.map((s) => s.conversation_id)
  ).slice(0, limit);

  const hits: HybridSearchHit[] = [];
  for (const item of fused) {
    const ftsHit = ftsByConv.get(item.id);
    const semHit = semByConv.get(item.id);
    const sources: Array<"fts" | "semantic"> = [];
    if (ftsHit) sources.push("fts");
    if (semHit) sources.push("semantic");

    if (ftsHit) {
      hits.push({
        conversation_id: ftsHit.id,
        platform: ftsHit.platform,
        account_id: ftsHit.account_id,
        title: ftsHit.title,
        snippet: ftsHit.snippet || "",
        updated_at: ftsHit.updated_at,
        message_count: ftsHit.message_count,
        has_sensitive: ftsHit.has_sensitive,
        hybrid_score: item.score,
        match_sources: sources,
        ...(semHit ? { semantic_similarity: Math.round(semHit.similarity * 1000) / 1000 } : {}),
      });
    } else if (semHit) {
      const convDetail = storage.getConversation(semHit.conversation_id);
      const idxMeta = indexById.get(semHit.conversation_id);
      hits.push({
        conversation_id: semHit.conversation_id,
        platform: convDetail?.platform || idxMeta?.platform || "unknown",
        account_id: convDetail?.account_id || idxMeta?.account_id || "default",
        title: convDetail?.title || idxMeta?.title || "(無標題)",
        snippet: `語意相似度 ${(semHit.similarity * 100).toFixed(1)}%（點擊開啟完整對話）`,
        updated_at: convDetail?.updated_at || idxMeta?.updated_at || "",
        message_count: convDetail?.messages.length || idxMeta?.message_count || 0,
        has_sensitive: Boolean(convDetail?.has_sensitive || idxMeta?.has_sensitive),
        hybrid_score: item.score,
        match_sources: sources,
        semantic_similarity: Math.round(semHit.similarity * 1000) / 1000,
      });
    }
  }

  return {
    query,
    mode: "hybrid",
    hits,
  };
}
