/**
 * Modular Web Platform Adapters for all 9 supported Web AI platforms:
 * ChatGPT, Claude, Gemini, Google AI Mode (udm=50), Grok, DeepSeek, Qwen, Kimi, Copilot.
 *
 * Each adapter is isolated so if one site changes its DOM selectors, only that entry needs updating.
 */
(function (root) {
  "use strict";

  function hashStr(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16);
  }

  function queryFirst(selectors) {
    for (const sel of selectors) {
      const nodes = document.querySelectorAll(sel);
      if (nodes && nodes.length > 0) return Array.from(nodes);
    }
    return [];
  }

  function extractAlternating(nodes, inferRole, domToMd) {
    const messages = [];
    nodes.forEach((node, idx) => {
      const role = inferRole(node, idx);
      const { markdown, images } = domToMd(node);
      if (markdown || images.length) {
        messages.push({
          role,
          content: markdown,
          attachments: images.map(img => ({ original_url: img.original_url, alt: img.alt }))
        });
      }
    });
    return messages;
  }

  const ADAPTERS = [
    {
      platform: "chatgpt",
      label: "ChatGPT",
      match: (url) => /^https:\/\/(chatgpt\.com|chat\.openai\.com)\//i.test(url),
      getConversationId: (url) => {
        const m = url.match(/\/c\/([a-zA-Z0-9_-]+)/);
        return m ? m[1] : "chatgpt_" + hashStr(url + document.title);
      },
      getTitle: () => (document.title || "ChatGPT").replace(/\s*[-|]\s*ChatGPT$/i, "").trim() || "ChatGPT Conversation",
      extractMessages: (domToMd) => {
        const nodes = queryFirst(["[data-message-author-role]", "article[data-testid^='conversation-turn']"]);
        return extractAlternating(nodes, (el, idx) => {
          const attr = el.getAttribute("data-message-author-role");
          if (attr) return attr === "user" ? "user" : "assistant";
          const inner = el.querySelector("[data-message-author-role]");
          if (inner) return inner.getAttribute("data-message-author-role") === "user" ? "user" : "assistant";
          return idx % 2 === 0 ? "user" : "assistant";
        }, domToMd);
      }
    },
    {
      platform: "claude",
      label: "Claude",
      match: (url) => /^https:\/\/claude\.ai\//i.test(url),
      getConversationId: (url) => {
        const m = url.match(/\/chat\/([a-zA-Z0-9_-]+)/);
        return m ? m[1] : "claude_" + hashStr(url);
      },
      getTitle: () => (document.title || "Claude").replace(/\s*[-|]\s*Claude$/i, "").trim() || "Claude Conversation",
      extractMessages: (domToMd) => {
        const nodes = queryFirst([
          "[data-testid='user-message'], .font-claude-message, [data-testid='chat-message-content']",
          "main [class*='Message'], main article"
        ]);
        return extractAlternating(nodes, (el, idx) => {
          if (el.matches("[data-testid='user-message']") || (el.className || "").includes("user")) return "user";
          if ((el.className || "").includes("claude")) return "assistant";
          return idx % 2 === 0 ? "user" : "assistant";
        }, domToMd);
      }
    },
    {
      platform: "gemini",
      label: "Gemini",
      match: (url) => /^https:\/\/gemini\.google\.com\//i.test(url),
      getConversationId: (url) => {
        const m = url.match(/\/app\/([a-zA-Z0-9_-]+)/);
        return m ? m[1] : "gemini_" + hashStr(url);
      },
      getTitle: () => (document.title || "Gemini").replace(/\s*[-|]\s*(Google\s*)?Gemini$/i, "").trim() || "Gemini Conversation",
      extractMessages: (domToMd) => {
        const nodes = queryFirst([
          "user-query, model-response",
          ".user-query-container, .model-response-text"
        ]);
        return extractAlternating(nodes, (el, idx) => {
          const tag = el.tagName.toLowerCase();
          if (tag === "user-query" || (el.className || "").includes("user-query")) return "user";
          return "assistant";
        }, domToMd);
      }
    },
    {
      platform: "google_ai",
      label: "Google AI Mode",
      match: (url) => /^https:\/\/www\.google\.com\/search/i.test(url) && /[?&]udm=50(?:&|$)/i.test(url),
      getConversationId: (url) => {
        const u = new URL(url);
        const mtid = u.searchParams.get("mtid");
        if (mtid) return "gai_" + mtid.trim();
        const q = u.searchParams.get("q") || document.title || "ai_mode";
        const mst = u.searchParams.get("mstk") || u.searchParams.get("ved") || "";
        return "gai_" + hashStr(q + ":" + mst.slice(0, 16));
      },
      getTitle: () => {
        try {
          const u = new URL(location.href);
          const mtid = u.searchParams.get("mtid");
          if (mtid) {
            const btn = Array.from(document.querySelectorAll("nav button[data-thread-id]"))
              .find(b => b.getAttribute("data-thread-id") === mtid);
            const labelEl = btn && btn.querySelector(".Se0jFd");
            if (labelEl && labelEl.textContent.trim()) return labelEl.textContent.trim();
          }
          const q = u.searchParams.get("q");
          if (q && q.trim()) return q.trim();
        } catch (_) {}
        const main = Array.from(document.querySelectorAll("div[role='main'], main"))
          .find(el => (el.textContent || "").trim().length > 0);
        const firstPrompt = main && Array.from(main.querySelectorAll(".ilZyRc span[jsname='y5v2y'], .ilZyRc"))
          .find(el => !el.closest("nav") && (el.textContent || "").trim().length > 0);
        if (firstPrompt && firstPrompt.textContent.trim()) {
          return firstPrompt.textContent.trim().split(/\r?\n/)[0].slice(0, 80);
        }
        return (document.title || "Google AI Mode").replace(/\s*-\s*Google.*$/i, "").trim();
      },
      extractMessages: (domToMd) => {
        const mains = Array.from(document.querySelectorAll("div[role='main'], main"));
        const mainArea = mains.find(el => {
          const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : { width: 1, height: 1 };
          return (el.textContent || "").trim().length > 0 && rect.width > 0 && rect.height > 0;
        }) || mains.find(el => (el.textContent || "").trim().length > 0);
        if (!mainArea) return [];

        const hasAimc = mainArea.querySelectorAll("[data-subtree='aimc']").length > 0;
        const selector = hasAimc ? ".ilZyRc, [data-subtree='aimc']" : ".ilZyRc, [data-scope-id='turn']";
        const nodes = Array.from(mainArea.querySelectorAll(selector));
        const msgs = [];

        for (const el of nodes) {
          if (el.closest("nav")) continue;
          if (el.matches(".ilZyRc")) {
            const promptNode = el.querySelector("span[jsname='y5v2y']") || el.querySelector(".sUKAcb");
            const quoteNode = el.querySelector(".i0TXVb");
            let markdown = "";
            let images = [];
            if (promptNode) {
              const res = domToMd(promptNode);
              markdown = res.markdown;
              images = res.images;
              if (quoteNode) {
                const qText = (quoteNode.textContent || "").trim();
                if (qText) {
                  const quoted = qText.split(/\r?\n/).map(l => `> ${l}`).join("\n");
                  markdown = markdown ? `${quoted}\n\n${markdown}` : quoted;
                }
              }
            } else {
              const res = domToMd(el);
              markdown = res.markdown;
              images = res.images;
            }
            if (markdown || images.length) {
              msgs.push({
                role: "user",
                content: markdown,
                attachments: images.map(img => ({ original_url: img.original_url, alt: img.alt }))
              });
            }
          } else {
            if (el.parentElement && el.parentElement.closest(hasAimc ? "[data-subtree='aimc']" : "[data-scope-id='turn']")) continue;
            const { markdown, images } = domToMd(el);
            if (markdown || images.length) {
              msgs.push({
                role: "assistant",
                content: markdown,
                attachments: images.map(img => ({ original_url: img.original_url, alt: img.alt }))
              });
            }
          }
        }

        if (msgs.length > 0 && !msgs.some(m => m.role === "user")) {
          try {
            const q = new URL(location.href).searchParams.get("q");
            if (q && q.trim()) {
              msgs.unshift({ role: "user", content: q.trim(), attachments: [] });
            }
          } catch (_) {}
        }
        return msgs;
      }
    },
    {
      platform: "grok",
      label: "Grok",
      match: (url) => /^https:\/\/(grok\.com|x\.com\/i\/grok)/i.test(url),
      getConversationId: (url) => {
        const m = url.match(/\/chat\/([a-zA-Z0-9_-]+)/) || url.match(/conversation=([a-zA-Z0-9_-]+)/);
        return m ? m[1] : "grok_" + hashStr(url);
      },
      getTitle: () => (document.title || "Grok").replace(/\s*[-|/]\s*Grok$/i, "").trim() || "Grok Conversation",
      extractMessages: (domToMd) => {
        const nodes = queryFirst([
          "[data-testid='message-bubble'], .message-bubble",
          "main [class*='message'], main article"
        ]);
        return extractAlternating(nodes, (el, idx) => {
          const cls = ((el.className || "") + " " + (el.getAttribute("data-role") || "")).toLowerCase();
          if (cls.includes("user") || cls.includes("human") || cls.includes("items-end")) return "user";
          if (cls.includes("assistant") || cls.includes("grok") || cls.includes("items-start")) return "assistant";
          return idx % 2 === 0 ? "user" : "assistant";
        }, domToMd);
      }
    },
    {
      platform: "deepseek",
      label: "DeepSeek",
      match: (url) => /^https:\/\/chat\.deepseek\.com\//i.test(url),
      getConversationId: (url) => {
        const m = url.match(/\/s\/([a-zA-Z0-9_-]+)/);
        return m ? m[1] : "deepseek_" + hashStr(url);
      },
      getTitle: () => (document.title || "DeepSeek").replace(/\s*[-|]\s*DeepSeek$/i, "").trim() || "DeepSeek Conversation",
      extractMessages: (domToMd) => {
        const nodes = queryFirst([
          ".ds-message, [class*='ds-markdown'], [data-testid='message']",
          "main [class*='message']"
        ]);
        return extractAlternating(nodes, (el, idx) => {
          const cls = (el.className || "").toLowerCase();
          if (cls.includes("markdown") || el.querySelector(".ds-markdown")) return "assistant";
          if (cls.includes("user")) return "user";
          return idx % 2 === 0 ? "user" : "assistant";
        }, domToMd);
      }
    },
    {
      platform: "qwen",
      label: "Qwen",
      match: (url) => /^https:\/\/(chat\.qwen\.ai|tongyi\.aliyun\.com|qianwen\.aliyun\.com)\//i.test(url),
      getConversationId: (url) => {
        const m = url.match(/\/c\/([a-zA-Z0-9_-]+)/) || url.match(/sessionId=([a-zA-Z0-9_-]+)/);
        return m ? m[1] : "qwen_" + hashStr(url);
      },
      getTitle: () => (document.title || "Qwen").replace(/\s*[-|]\s*(Qwen|通義千問|通义千问)$/i, "").trim() || "Qwen Conversation",
      extractMessages: (domToMd) => {
        const nodes = queryFirst([
          "[class*='chat-message'], [class*='message-item'], [data-role]",
          "main article, main [class*='bubble']"
        ]);
        return extractAlternating(nodes, (el, idx) => {
          const role = (el.getAttribute("data-role") || el.className || "").toLowerCase();
          if (role.includes("user") || role.includes("question")) return "user";
          if (role.includes("assistant") || role.includes("answer")) return "assistant";
          return idx % 2 === 0 ? "user" : "assistant";
        }, domToMd);
      }
    },
    {
      platform: "kimi",
      label: "Kimi",
      match: (url) => /^https:\/\/(kimi\.moonshot\.cn|(?:www\.)?kimi\.com)\//i.test(url),
      getConversationId: (url) => {
        const m = url.match(/\/chat\/([a-zA-Z0-9_-]+)/);
        return m ? m[1] : "kimi_" + hashStr(url);
      },
      getTitle: () => (document.title || "Kimi").replace(/\s*[-|]\s*Kimi.*$/i, "").trim() || "Kimi Conversation",
      extractMessages: (domToMd) => {
        const nodes = queryFirst([
          "[class*='chat-content-item'], [class*='segment-user'], [class*='segment-assistant']",
          "main [class*='message']"
        ]);
        return extractAlternating(nodes, (el, idx) => {
          const cls = (el.className || "").toLowerCase();
          if (cls.includes("user")) return "user";
          if (cls.includes("assistant") || cls.includes("kimi")) return "assistant";
          return idx % 2 === 0 ? "user" : "assistant";
        }, domToMd);
      }
    },
    {
      platform: "copilot",
      label: "Microsoft Copilot",
      match: (url) => /^https:\/\/copilot\.microsoft\.com\//i.test(url),
      getConversationId: (url) => {
        const m = url.match(/\/chats\/([a-zA-Z0-9_-]+)/);
        return m ? m[1] : "copilot_" + hashStr(url);
      },
      getTitle: () => (document.title || "Copilot").replace(/\s*[-|]\s*(Microsoft\s*)?Copilot$/i, "").trim() || "Copilot Conversation",
      extractMessages: (domToMd) => {
        const nodes = queryFirst([
          "[data-content='user-message'], [data-content='ai-message']",
          "[class*='user-message'], [class*='ai-message'], main article"
        ]);
        return extractAlternating(nodes, (el, idx) => {
          const dc = (el.getAttribute("data-content") || el.className || "").toLowerCase();
          if (dc.includes("user")) return "user";
          if (dc.includes("ai") || dc.includes("bot") || dc.includes("assistant")) return "assistant";
          return idx % 2 === 0 ? "user" : "assistant";
        }, domToMd);
      }
    }
  ];

  function getAdapterForUrl(url) {
    return ADAPTERS.find(a => a.match(url)) || null;
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = { ADAPTERS, getAdapterForUrl };
  } else {
    root.AIArchiveAdapters = { ADAPTERS, getAdapterForUrl };
  }
})(typeof window !== "undefined" ? window : globalThis);
