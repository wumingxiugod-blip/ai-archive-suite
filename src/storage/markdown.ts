import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { ARCHIVE_SCHEMA_VERSION } from "../schema_doc.ts";
import { toTaipeiTime } from "../time.ts";
import type { ConversationBranch, DeletedMessageRecord, PersistedAuditEvent, StoredMessage } from "./types.ts";
import { PLATFORM_LABELS } from "./utils.ts";

export interface WriteFilesInput {
  folder_relpath: string;
  platform: string;
  account_id: string;
  external_id: string;
  title: string;
  url: string;
  source_type: string;
  model_name?: string;
  system_prompt?: string;
  custom_instructions?: string;
  project_name?: string;
  model_params?: Record<string, string | number | boolean>;
  has_sensitive?: boolean;
  sensitive_types?: string[];
  branches?: ConversationBranch[];
  created_at: string;
  updated_at: string;
  last_seen_at?: string;
  is_deleted: boolean;
  deleted_at: string;
  messages: StoredMessage[];
  deleted_messages: DeletedMessageRecord[];
}

export function writeConversationFiles(
  ctx: { db: DatabaseSync; archive_dir: string; save_raw_json: boolean },
  conv: WriteFilesInput
): void {
  const convDir = path.join(ctx.archive_dir, conv.folder_relpath);
  fs.mkdirSync(convDir, { recursive: true });
  const depth = conv.folder_relpath.split("/").filter(Boolean).length;
  const relPrefix = "../".repeat(depth);

  const yamlEscape = (val: string) => String(val || "").replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const branches = conv.branches || [];
  const modelParams = conv.model_params || {};
  const sensitiveTypes = conv.sensitive_types || [];

  const lines: string[] = [
    "---",
    `schema_version: ${ARCHIVE_SCHEMA_VERSION}`,
    `platform: "${yamlEscape(conv.platform)}"`,
    `account_id: "${yamlEscape(conv.account_id)}"`,
    `external_id: "${yamlEscape(conv.external_id)}"`,
    `title: "${yamlEscape(conv.title)}"`,
    `url: "${yamlEscape(conv.url)}"`,
    `source_type: "${yamlEscape(conv.source_type)}"`,
    ...(conv.model_name ? [`model_name: "${yamlEscape(conv.model_name)}"`] : []),
    ...(conv.project_name ? [`project_name: "${yamlEscape(conv.project_name)}"`] : []),
    `has_sensitive: ${conv.has_sensitive ? "true" : "false"}`,
    ...(sensitiveTypes.length > 0
      ? [`sensitive_types: [${sensitiveTypes.map((t) => `"${yamlEscape(t)}"`).join(", ")}]`]
      : []),
    ...(branches.length > 0 ? [`branch_count: ${branches.length}`] : []),
    `created_at: "${yamlEscape(conv.created_at)}"`,
    `updated_at: "${yamlEscape(conv.updated_at)}"`,
    ...(conv.last_seen_at ? [`last_seen_at: "${yamlEscape(conv.last_seen_at)}"`] : []),
    `is_deleted: ${conv.is_deleted ? "true" : "false"}`,
    ...(conv.deleted_at ? [`deleted_at: "${yamlEscape(conv.deleted_at)}"`] : []),
    `message_count: ${conv.messages.length}`,
    `deleted_message_count: ${conv.deleted_messages.length}`,
    "---",
    "",
    `# ${conv.title}${conv.account_id !== "default" ? ` (${conv.account_id})` : ""}`,
    "",
  ];

  const paramEntries = Object.entries(modelParams);
  if (
    conv.model_name ||
    conv.project_name ||
    conv.system_prompt ||
    conv.custom_instructions ||
    paramEntries.length > 0
  ) {
    lines.push("## Model & Settings");
    lines.push("");
    if (conv.model_name) lines.push(`- **Model**: \`${conv.model_name}\``);
    if (conv.project_name) lines.push(`- **Project / GPT / Gem**: ${conv.project_name}`);
    if (paramEntries.length > 0) {
      lines.push(
        `- **Parameters**: ${paramEntries.map(([k, v]) => `\`${k}=${String(v)}\``).join(", ")}`
      );
    }
    lines.push("");
    if (conv.system_prompt) {
      lines.push("<details><summary>System Instructions</summary>");
      lines.push("");
      lines.push(conv.system_prompt);
      lines.push("");
      lines.push("</details>");
      lines.push("");
    }
    if (conv.custom_instructions) {
      lines.push("<details><summary>Custom Instructions</summary>");
      lines.push("");
      lines.push(conv.custom_instructions);
      lines.push("");
      lines.push("</details>");
      lines.push("");
    }
  }

  const roleDisplay: Record<string, string> = {
    user: "User",
    assistant: PLATFORM_LABELS[conv.platform] || conv.platform,
    system: "System",
    tool: "Tool",
    other: "Source",
    activity: "Activity",
  };

  for (const m of conv.messages) {
    const label = m.speaker || roleDisplay[m.role] || m.role;
    const modelTag = m.model_name ? ` · \`${m.model_name}\`` : "";
    const tsTag = m.timestamp_source === "captured" ? " (captured)" : "";
    const ts = m.created_at ? ` · \`${m.created_at}\`${tsTag}` : "";
    const edited = m.edited_at ? ` · *(edited ${m.edited_at})*` : "";
    const sensTag =
      m.sensitive_tags && m.sensitive_tags.length > 0
        ? ` · [SENSITIVE: ${m.sensitive_tags.join(", ")}]`
        : "";
    lines.push(`## ${label}${modelTag}${ts}${edited}${sensTag}`);
    lines.push("");
    if (m.content_md) {
      lines.push(m.content_md);
      lines.push("");
    }
    for (const att of m.attachments || []) {
      if (!att.relpath) continue;
      const mdPath = `${relPrefix}${att.relpath}`;
      if (m.content_md.includes(mdPath)) continue;
      const alt = att.alt || "attachment";
      if ((att.mime || "").startsWith("image/")) {
        lines.push(`![${alt}](${mdPath})`);
      } else {
        lines.push(`[${alt}](${mdPath})`);
      }
      lines.push("");
    }
    if (m.citations && m.citations.length > 0) {
      lines.push("<details><summary>Sources (" + m.citations.length + ")</summary>");
      lines.push("");
      m.citations.forEach((c, idx) => {
        const cTitle = c.title || c.domain || c.url;
        lines.push(`${idx + 1}. [${cTitle}](${c.url})`);
      });
      lines.push("");
      lines.push("</details>");
      lines.push("");
    }
    if (m.previous_versions && m.previous_versions.length > 0) {
      lines.push("<details><summary>Previous Versions</summary>");
      lines.push("");
      m.previous_versions.forEach((v, idx) => {
        lines.push(`- **Version ${idx + 1}** (edited \`${v.edited_at}\`):`);
        lines.push("");
        lines.push(v.content_md);
        lines.push("");
      });
      lines.push("</details>");
      lines.push("");
    }
  }

  if (branches.length > 0) {
    lines.push("---");
    lines.push("");
    lines.push(`## Alternate Branches (${branches.length})`);
    lines.push("");
    branches.forEach((branch, bIdx) => {
      const forkHint =
        branch.fork_after_seq !== undefined ? ` (forked after #${branch.fork_after_seq})` : "";
      lines.push(`### Branch ${bIdx + 1}: \`${branch.branch_id}\`${forkHint}`);
      lines.push("");
      for (const bm of branch.messages) {
        const bLabel = bm.speaker || roleDisplay[bm.role] || bm.role;
        const bModel = bm.model_name ? ` · \`${bm.model_name}\`` : "";
        const bTs = bm.created_at ? ` · \`${bm.created_at}\`` : "";
        lines.push(`#### ${bLabel}${bModel}${bTs}`);
        lines.push("");
        lines.push(bm.content_md);
        lines.push("");
      }
    });
  }

  if (conv.deleted_messages.length > 0) {
    lines.push("---");
    lines.push("");
    lines.push(`## Deleted Messages Archive (${conv.deleted_messages.length})`);
    lines.push("");
    for (const dm of conv.deleted_messages) {
      const label = dm.speaker || roleDisplay[dm.role] || dm.role;
      const seenWindow = dm.last_seen_at ? ` · last seen \`${dm.last_seen_at}\`` : "";
      lines.push(
        `### [DELETED ${dm.deleted_at}] ${label} · originally \`${dm.created_at || dm.first_seen_at}\`${seenWindow}`
      );
      lines.push("");
      lines.push(dm.content_md);
      lines.push("");
    }
  }

  fs.writeFileSync(path.join(convDir, "conversation.md"), `${lines.join("\n").trimEnd()}\n`, "utf8");

  if (ctx.save_raw_json) {
    let convEvents: PersistedAuditEvent[] = [];
    try {
      const crow = ctx.db
        .prepare("SELECT id FROM conversations WHERE platform = ? AND account_id = ? AND external_id = ?")
        .get(conv.platform, conv.account_id, conv.external_id) as Record<string, unknown> | undefined;
      if (crow?.id) {
        const erows = ctx.db
          .prepare(
            `SELECT event_type, occurred_at, recorded_at, last_seen_at, platform, account_id,
                    conversation_title, role, speaker, seq, content_preview, previous_content, new_content
             FROM audit_events
             WHERE conversation_id = ?
             ORDER BY id ASC`
          )
          .all(Number(crow.id)) as Array<Record<string, unknown>>;
        convEvents = erows.map((r) => ({
          event_type: String(r.event_type || ""),
          occurred_at: String(r.occurred_at || ""),
          recorded_at: String(r.recorded_at || ""),
          last_seen_at: String(r.last_seen_at || ""),
          platform: String(r.platform || conv.platform),
          account_id: String(r.account_id || conv.account_id),
          external_id: conv.external_id,
          conversation_title: String(r.conversation_title || conv.title),
          role: String(r.role || ""),
          speaker: String(r.speaker || ""),
          seq: Number(r.seq ?? -1),
          content_preview: String(r.content_preview || ""),
          previous_content: String(r.previous_content || ""),
          new_content: String(r.new_content || ""),
        }));
      }
    } catch {
      convEvents = [];
    }
    fs.writeFileSync(
      path.join(convDir, "raw.json"),
      `${JSON.stringify({ schema_version: ARCHIVE_SCHEMA_VERSION, ...conv, events: convEvents }, null, 2)}\n`,
      "utf8"
    );
  }
}
