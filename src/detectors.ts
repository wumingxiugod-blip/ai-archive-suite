import { sanitizeExternalUrl } from "./storage/utils.ts";

export interface CitationItem {
  url: string;
  title?: string;
  domain?: string;
  snippet?: string;
}

export interface BranchMessage {
  node_id?: string;
  parent_node_id?: string;
  role: string;
  speaker?: string;
  content_md: string;
  created_at?: string;
  model_name?: string;
  citations?: CitationItem[];
  sensitive_tags?: string[];
}

export interface ConversationBranch {
  branch_id: string;
  fork_after_node_id?: string;
  fork_after_seq?: number;
  leaf_node_id?: string;
  messages: BranchMessage[];
}

export const SENSITIVE_TAG_LABELS: Record<string, string> = {
  openai_key: "OpenAI API Key",
  anthropic_key: "Anthropic API Key",
  google_api_key: "Google API Key",
  github_token: "GitHub Token",
  slack_token: "Slack Token",
  aws_access_key: "AWS Access Key",
  stripe_key: "Stripe Key",
  private_key: "Private Key (PEM)",
  jwt_token: "JWT Token",
  bearer_token: "Bearer Token",
  generic_secret: "Password / Secret Assignment",
};

interface SecretPatternRule {
  tag: string;
  pattern: RegExp;
}

const SECRET_RULES: SecretPatternRule[] = [
  {
    tag: "anthropic_key",
    pattern: /\bsk-ant-(?:api\d{2}-)?[A-Za-z0-9_-]{20,}\b/,
  },
  {
    tag: "openai_key",
    // Matches sk-proj-..., sk-svcacct-..., or classic sk-<48 chars> (excluding sk-ant- and sk_live/test)
    pattern: /\bsk-(?:proj-|svcacct-|admin-)?(?!ant-)[A-Za-z0-9_-]{20,}\b/,
  },
  {
    tag: "google_api_key",
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/,
  },
  {
    tag: "github_token",
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{30,}\b/,
  },
  {
    tag: "slack_token",
    pattern: /\bxox(?:b|p|a|r|s)-[0-9A-Za-z-]{15,}\b/,
  },
  {
    tag: "aws_access_key",
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  },
  {
    tag: "stripe_key",
    pattern: /\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{20,}\b/,
  },
  {
    tag: "private_key",
    pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/,
  },
  {
    tag: "jwt_token",
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  },
  {
    tag: "bearer_token",
    pattern: /\bAuthorization\s*:\s*Bearer\s+[A-Za-z0-9._~+/-]{20,}\b/i,
  },
];

const GENERIC_SECRET_ASSIGNMENT_RE =
  /\b(?:api[_-]?key|secret[_-]?key|access[_-]?token|db[_-]?password|database[_-]?password|client[_-]?secret|password|passwd|pwd)\b\s*(?:=|:)\s*([^\r\n]+)/gi;

const PLACEHOLDER_VALUE_RE =
  /^(?:true|false|null|undefined|none|nil|nan|str|int|float|bool|string|number|boolean|any|unknown|optional|your[_-].*|changeme.*|example.*|placeholder.*|redacted.*|dummy.*|test_?value.*|\*{3,}|x{4,}|<[^>]+>)$/i;

const CODE_COMPONENT_RE = /(?:\.|\(|\)|\[|\]|\$\{|\{\{|\}\}|=>|->)/;

function shannonEntropy(value: string): number {
  if (!value) return 0;
  const freq = new Map<string, number>();
  for (const ch of value) {
    freq.set(ch, (freq.get(ch) || 0) + 1);
  }
  let entropy = 0;
  for (const count of freq.values()) {
    const p = count / value.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function countCharClasses(value: string): number {
  let classes = 0;
  if (/[a-z]/.test(value)) classes += 1;
  if (/[A-Z]/.test(value)) classes += 1;
  if (/[0-9]/.test(value)) classes += 1;
  if (/[^A-Za-z0-9]/.test(value)) classes += 1;
  return classes;
}

function isLikelyGenericSecret(text: string): boolean {
  GENERIC_SECRET_ASSIGNMENT_RE.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = GENERIC_SECRET_ASSIGNMENT_RE.exec(text)) !== null) {
    const rhs = (match[1] || "").trim();
    if (!rhs) continue;

    // Case 1: Quoted string literal ("..." or '...')
    const quotedMatch = /^(['"])([^'"\r\n]{6,})\1/.exec(rhs);
    if (quotedMatch) {
      const literal = quotedMatch[2].trim();
      if (literal.length < 8) continue;
      if (PLACEHOLDER_VALUE_RE.test(literal)) continue;
      // Reject template interpolation or code expressions inside quotes like "${DB_PASSWORD}"
      if (literal.includes("${") || literal.includes("{{") || /^\$[A-Z0-9_]+$/.test(literal)) {
        continue;
      }
      if (/^(?:os\.environ|process\.env|getpass\.|request\.)/i.test(literal)) continue;
      return true;
    }

    // Case 2: Unquoted value — must NOT contain code/env/type-annotation syntax
    const rawToken = rhs.split(/[\s,;#]/)[0]?.trim() || "";
    if (rawToken.length < 8) continue;
    if (CODE_COMPONENT_RE.test(rawToken)) continue;
    if (/^\$[A-Z0-9_]+$/i.test(rawToken)) continue;
    if (PLACEHOLDER_VALUE_RE.test(rawToken)) continue;
    if (/^https?:\/\//i.test(rawToken)) continue;

    // Must look like a genuine secret or high-entropy token (not a plain type name or English word)
    const classes = countCharClasses(rawToken);
    const entropy = shannonEntropy(rawToken);
    const isHighEntropyToken = rawToken.length >= 16 && entropy >= 3.2;
    const isMixedSecret = rawToken.length >= 8 && classes >= 2 && entropy >= 2.6;
    if (isHighEntropyToken || isMixedSecret) {
      return true;
    }
  }

  return false;
}

/**
 * Detects potential API keys, tokens, private keys, or password assignments in text.
 * Non-destructive: NEVER modifies or redacts the input text so archive fidelity is preserved.
 */
export function detectSensitivePatterns(text: string): string[] {
  if (!text || typeof text !== "string") return [];
  const found: string[] = [];
  for (const rule of SECRET_RULES) {
    if (rule.pattern.test(text)) {
      found.push(rule.tag);
    }
  }
  if (isLikelyGenericSecret(text)) {
    found.push("generic_secret");
  }
  return found;
}

export function sanitizeCitations(raw: unknown): CitationItem[] {
  if (!Array.isArray(raw)) return [];
  const seenUrls = new Set<string>();
  const out: CitationItem[] = [];

  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const cleanUrl = sanitizeExternalUrl(String(obj.url || obj.href || obj.link || ""));
    if (!cleanUrl || seenUrls.has(cleanUrl)) continue;
    seenUrls.add(cleanUrl);

    let domain = String(obj.domain || "").trim().slice(0, 120);
    if (!domain) {
      try {
        domain = new URL(cleanUrl).hostname.replace(/^www\./i, "");
      } catch {
        domain = "";
      }
    }

    const title = String(obj.title || obj.label || "").trim().slice(0, 240);
    const snippet = String(obj.snippet || obj.description || "").trim().slice(0, 400);

    const entry: CitationItem = { url: cleanUrl };
    if (title) entry.title = title;
    if (domain) entry.domain = domain;
    if (snippet) entry.snippet = snippet;
    out.push(entry);
    if (out.length >= 60) break;
  }

  return out;
}

export const ALLOWED_MODEL_PARAM_KEYS = new Set([
  "temperature",
  "top_p",
  "top_k",
  "max_output_tokens",
  "thinking_budget",
  "reasoning_effort",
  "thinking_level",
  "seed",
  "frequency_penalty",
  "presence_penalty",
  "google_search",
  "code_execution",
  "structured_output",
  "safety_settings",
]);

/**
 * Strictly preserves only allowlisted model parameter keys (F4).
 */
export function sanitizeModelParams(raw: unknown): Record<string, string | number | boolean> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const normKey = k.trim().toLowerCase().replace(/[^a-z0-9_]/g, "_").slice(0, 40);
    if (!normKey || !ALLOWED_MODEL_PARAM_KEYS.has(normKey)) continue;
    if (typeof v === "number" && Number.isFinite(v)) {
      out[normKey] = Math.round(v * 10000) / 10000;
    } else if (typeof v === "boolean") {
      out[normKey] = v;
    } else if (typeof v === "string" && v.trim()) {
      out[normKey] = v.trim().slice(0, 160);
    }
  }
  return out;
}

export function sanitizeBranches(raw: unknown): ConversationBranch[] {
  if (!Array.isArray(raw)) return [];
  const out: ConversationBranch[] = [];

  for (let idx = 0; idx < raw.length; idx++) {
    const item = raw[idx];
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const rawMsgs = Array.isArray(obj.messages) ? obj.messages : [];
    const msgs: BranchMessage[] = [];

    for (const rm of rawMsgs) {
      if (!rm || typeof rm !== "object") continue;
      const m = rm as Record<string, unknown>;
      const contentMd = String(m.content_md ?? m.content ?? "").trim();
      if (!contentMd) continue;
      const role = String(m.role || "assistant").trim().toLowerCase();
      const citations = sanitizeCitations(m.citations);
      const sensitiveTags = detectSensitivePatterns(contentMd);

      const entry: BranchMessage = {
        role,
        content_md: contentMd,
      };
      if (m.node_id) entry.node_id = String(m.node_id).trim().slice(0, 120);
      if (m.parent_node_id) entry.parent_node_id = String(m.parent_node_id).trim().slice(0, 120);
      if (m.speaker) entry.speaker = String(m.speaker).trim().slice(0, 120);
      if (m.created_at) entry.created_at = String(m.created_at).trim().slice(0, 64);
      if (m.model_name) entry.model_name = String(m.model_name).trim().slice(0, 120);
      if (citations.length > 0) entry.citations = citations;
      if (sensitiveTags.length > 0) entry.sensitive_tags = sensitiveTags;
      msgs.push(entry);
    }

    if (msgs.length === 0) continue;

    const branch: ConversationBranch = {
      branch_id: String(obj.branch_id || `branch_${idx + 1}`).trim().slice(0, 120),
      messages: msgs,
    };
    if (obj.fork_after_node_id) {
      branch.fork_after_node_id = String(obj.fork_after_node_id).trim().slice(0, 120);
    }
    if (typeof obj.fork_after_seq === "number" && Number.isFinite(obj.fork_after_seq)) {
      branch.fork_after_seq = Math.max(-1, Math.round(obj.fork_after_seq));
    }
    if (obj.leaf_node_id) {
      branch.leaf_node_id = String(obj.leaf_node_id).trim().slice(0, 120);
    }
    out.push(branch);
    if (out.length >= 100) break;
  }

  return out;
}

export interface PrivacyRedactionContext {
  thirdPartyNames?: string[];
  personPlaceholders?: Map<string, string>;
}

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
// Taiwan mobile (09xx-xxx-xxx / 09xxxxxxxx), Taiwan landline (02-xxxx-xxxx / (02) xxxx-xxxx), and international phones
const PHONE_RE =
  /(?:\+\d{1,3}[-\s]?(?:\(?\d{1,4}\)?[-\s]?)\d{3,4}[-\s]?\d{3,4}|\b09\d{2}[-\s]?\d{3}[-\s]?\d{3}\b|\(?0[2-8]\)?[-\s]?\d{3,4}[-\s]?\d{4}\b)/g;
const HANDLE_RE = /(?<![A-Za-z0-9._%+-])@[A-Za-z0-9_][A-Za-z0-9_.-]{1,31}\b/g;
const EXPLICIT_ACCOUNT_ID_RE =
  /\b((?:LINE|IG|Instagram|FB|Discord|Telegram|WeChat|Twitter|X)\s*(?:ID|帳號|account)\s*[:：]\s*)([A-Za-z0-9_.-]{3,40})/gi;

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Optional non-destructive export-time privacy redaction (C5).
 * Masks emails, phone numbers, @handles / explicit platform account IDs, and known third-party names.
 * NEVER mutates stored archive records.
 */
export function redactPrivacyText(text: string, ctx?: PrivacyRedactionContext): string {
  if (!text || typeof text !== "string") return "";
  let out = text;

  // 1. Emails first so @domain is not partially matched as a handle
  out = out.replace(EMAIL_RE, "[EMAIL]");

  // 2. Phone numbers
  out = out.replace(PHONE_RE, "[PHONE]");

  // 3. Explicit platform account IDs & @handles
  out = out.replace(EXPLICIT_ACCOUNT_ID_RE, "$1[ACCOUNT]");
  out = out.replace(HANDLE_RE, "[ACCOUNT]");

  // 4. Known third-party names (longest-first for deterministic replacement)
  const names = (ctx?.thirdPartyNames || [])
    .map((n) => n.trim())
    .filter((n) => n.length >= 2);
  if (names.length > 0) {
    const map = ctx?.personPlaceholders || new Map<string, string>();
    const uniqueSorted = Array.from(new Set(names)).sort((a, b) => b.length - a.length);
    for (const name of uniqueSorted) {
      const key = name.toLowerCase();
      let placeholder = map.get(key);
      if (!placeholder) {
        placeholder = `[PERSON_${map.size + 1}]`;
        map.set(key, placeholder);
      }
      const isAsciiWord = /^[A-Za-z0-9 _.-]+$/.test(name);
      const pattern = isAsciiWord
        ? new RegExp(`\\b${escapeRegExp(name)}\\b`, "gi")
        : new RegExp(escapeRegExp(name), "g");
      out = out.replace(pattern, placeholder);
    }
  }

  return out;
}
