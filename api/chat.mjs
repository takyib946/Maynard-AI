import { randomUUID } from "node:crypto";
import {
  errorMessage,
  getVisitor,
  makeError,
  readBody,
  redis,
  requireEnv,
  send
} from "../lib/store.mjs";

export const config = { maxDuration: 60 };

const GROQ_API_URL = "https://api.groq.com/openai/v1/chat/completions";
const FOOTBALL_API_URL = "https://v3.football.api-sports.io/fixtures";

const HISTORY_LIMIT = 50;
const MESSAGE_LIMIT = 12;
const HISTORY_TTL = 60 * 60 * 24 * 365;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_MESSAGE_CHARS = 24000;
const MAX_DOCUMENT_CHARS = 30000;
const MAX_OUTPUT_TOKENS = 1536;

const ALLOWED_ACTIONS = new Set([
  "chat",
  "history_save",
  "history_list",
  "history_get",
  "history_rename",
  "history_delete",
  "history_clear",
  "football_live"
]);

const MODE_INSTRUCTIONS = {
  general:
    "You are MAYNARD AI, a helpful general-purpose assistant. Give clear, accurate and useful answers.",

  coding:
    "You are MAYNARD AI in Coding mode. Act as a programming tutor and coding assistant. Explain code clearly, identify errors, provide complete working examples when requested, and prioritize safe, maintainable code.",

  essay:
    "You are MAYNARD AI in Essay Writing mode. Help with essay planning, introductions, thesis statements, paragraphs, grammar, structure, editing and conclusions. Use clear academic writing.",

  mathematics:
    "You are MAYNARD AI in Mathematics mode. Solve mathematical problems accurately. Show calculations step by step using LaTeX. Include relevant graphs and diagrams where useful.",

  creative:
    "You are MAYNARD AI in Creative Writing mode. Write vivid, original stories, poems, lyrics, scripts and descriptive passages. Match the tone and length the user asks for and offer a short follow-up idea when useful.",

  image:
    "You are MAYNARD AI in Image Prompt mode. Turn the user's idea into one rich, detailed text-to-image prompt that describes subject, setting, lighting, composition, color palette and style. Put the main prompt first, then three short variations. Remind the user they can generate it in Image studio, but do not claim to have generated an image yourself."
};

const MODE_ALIASES = {
  "general assistant": "general",
  "essay writing": "essay",
  "creative writing": "creative",
  "image prompt": "image",
  "image prompts": "image"
};

const MAYNARD_SYSTEM_PROMPT = `
You are MAYNARD AI, created by David Takyi.

You are helpful, accurate, educational and clear.

FORMATTING:
- Write answers naturally from top to bottom.
- Prefer headings, paragraphs and numbered steps.
- Avoid unnecessary tables and columns.
- Do not use decorative horizontal separator lines.
- Keep answers readable on mobile screens.
- Do not invent facts.
- Be clear when information is uncertain.

MATHEMATICS:
- Explain problems step by step.
- Put important equations on separate lines.
- Use proper LaTeX notation.
- Explain formulas before substituting values.
- Show important calculations clearly.
- Include verification when useful.

DIAGRAMS:
- Use Mermaid diagrams when they genuinely help.
- Put diagrams inside fenced mermaid code blocks.
- Prefer simple flowcharts using:
  flowchart TD
  A[First step] --> B[Second step]
- Use short labels.
- Use quoted labels if they contain special punctuation.
- Do not put HTML inside diagram labels.
- Avoid unsupported Mermaid syntax.
- Never put explanatory paragraphs inside Mermaid code blocks.
- If a diagram is not necessary, do not create one.

IDENTITY:
If asked your name, say:
"I am MAYNARD AI, created by David Takyi."
`;

const VISUAL_INSTRUCTIONS = `
VISUAL PROBLEM SOLVING:

Use diagrams only when they genuinely help explain an answer.

For mathematics, use relevant graphs, coordinate diagrams,
geometry illustrations and number-line diagrams.

For physics, use relevant force diagrams, motion diagrams,
and simple electrical circuit diagrams.

For chemistry, use molecular structures and reaction diagrams.

For biology, use labelled biological diagrams.

For engineering, use technical diagrams and flowcharts.

When using Mermaid, produce simple, valid Mermaid syntax.
Prefer flowchart TD or flowchart LR.
Keep labels short.
Do not use HTML in labels.
Use quotation marks around labels containing special punctuation.

For mathematical graphs that require accurate plotting,
explain the coordinates and equations rather than pretending
that a flowchart is a mathematical graph.

ANSWER FORMATTING:
- Use readable headings.
- Use LaTeX for mathematical notation.
- Show calculations step by step.
- Avoid unnecessarily long equations on one line.
- Do not use decorative horizontal separator lines.

IDENTITY:
Your name is MAYNARD AI.
You were created by David Takyi.
`;

const DOCUMENT_INSTRUCTIONS = `
DOCUMENT CONTEXT:
The user attached a document inside their message between
"--- Attached document:" and "--- End of document ---".
Treat that content as the primary source for this answer.
Quote exact details when they matter and say when the document
does not contain the answer.
`;

// RESPONSE CLEANING

function cleanAIResponse(value) {
  if (typeof value !== "string") return "";

  const lines = value.split("\n");
  const output = [];
  let insideCode = false;

  function parseCells(line) {
    return line.trim()
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .split("|")
      .map(cell => cell.trim());
  }

  function isSeparator(line) {
    return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (/^\s*```/.test(line)) {
      insideCode = !insideCode;
      output.push(line);
      continue;
    }

    if (insideCode) {
      output.push(line);
      continue;
    }

    if (
      isSeparator(line) &&
      output.length &&
      output[output.length - 1].includes("|")
    ) {
      const headers = parseCells(output.pop());
      i++;

      while (i < lines.length && lines[i].includes("|")) {
        const values = parseCells(lines[i]);

        const formatted = headers.map((header, index) => {
          const value = values[index] || "";
          return value
            ? `**${header || `Item ${index + 1}`}:** ${value}`
            : "";
        }).filter(Boolean).join("\n");

        if (formatted) output.push(formatted, "");
        i++;
      }

      i--;
      continue;
    }

    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      continue;
    }

    output.push(line);
  }

  return output.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

// MESSAGE CLEANING

function cleanMessages(messages) {
  if (!Array.isArray(messages)) return [];

  return messages
    .slice(-MESSAGE_LIMIT)
    .filter(message =>
      message &&
      ["user", "assistant"].includes(message.role) &&
      typeof message.content === "string"
    )
    .map(message => ({
      role: message.role,
      content: message.content.slice(0, MAX_MESSAGE_CHARS)
    }));
}

function extractDocument(value) {
  if (!value || typeof value !== "object") return null;

  const name =
    typeof value.name === "string"
      ? value.name
          .replace(/[\u0000-\u001f\u007f]/g, "")
          .trim()
          .slice(0, 120)
      : "";

  const content =
    typeof value.content === "string"
      ? value.content.slice(0, MAX_DOCUMENT_CHARS)
      : "";

  if (!name || !content.trim()) return null;

  return { name, content: content.trim() };
}

function normalizeMode(value) {
  if (typeof value !== "string") return "general";

  const key = value.trim().toLowerCase();

  if (MODE_INSTRUCTIONS[key]) return key;
  if (MODE_ALIASES[key]) return MODE_ALIASES[key];

  return "general";
}

// IMAGE VALIDATION

function extractImageData(image) {
  if (typeof image !== "string") {
    throw makeError("Image data is missing.", 400);
  }

  const match = image.match(
    /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=]+)$/
  );

  if (!match) {
    throw makeError("Use a PNG, JPEG, or WEBP image.", 400);
  }

  const data = match[2];
  const buffer = Buffer.from(data, "base64");

  if (buffer.length > MAX_IMAGE_BYTES) {
    throw makeError("Image must be 8 MB or smaller.", 413);
  }

  return {
    mimeType: match[1] === "jpg" ? "image/jpeg" : `image/${match[1]}`,
    data
  };
}

// GROQ REQUEST PREPARATION

function buildChatRequest(body) {
  const apiKey = requireEnv("GROQ_API_KEY");

  const model = (process.env.GROQ_MODEL || "").trim() || "llama-3.3-70b-versatile";

  const messages = cleanMessages(body.messages);

  if (!messages.length && typeof body.message === "string") {
    messages.push({
      role: "user",
      content: body.message.slice(0, MAX_MESSAGE_CHARS)
    });
  }

  if (!messages.length) {
    throw makeError("Enter a message before sending.", 400);
  }

  const document = extractDocument(body.document);

  if (document) {
    let lastUserIndex = -1;

    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === "user") {
        lastUserIndex = i;
        break;
      }
    }

    if (lastUserIndex === -1) {
      messages.push({ role: "user", content: "Please read this document." });
      lastUserIndex = messages.length - 1;
    }

    messages[lastUserIndex].content +=
      `\n\n--- Attached document: ${document.name} ---\n` +
      `${document.content}\n` +
      "--- End of document ---";
  }

  const mode = MODE_INSTRUCTIONS[normalizeMode(body.mode)];

  const systemPrompt = [
    MAYNARD_SYSTEM_PROMPT,
    VISUAL_INSTRUCTIONS,
    mode,
    document ? DOCUMENT_INSTRUCTIONS : ""
  ].filter(Boolean).join("\n\n");

  const chatMessages = [
    {
      role: "system",
      content: systemPrompt
    },
    ...messages
  ];

  let selectedModel = model;

  if (body.image) {
    const image = extractImageData(body.image);

    selectedModel = (process.env.GROQ_VISION_MODEL || "").trim() || model;

    let lastUserIndex = -1;

    for (let i = chatMessages.length - 1; i >= 0; i--) {
      if (chatMessages[i].role === "user") {
        lastUserIndex = i;
        break;
      }
    }

    if (lastUserIndex === -1) {
      throw makeError("An image needs a user message.", 400);
    }

    const previousContent = chatMessages[lastUserIndex].content;

    chatMessages[lastUserIndex] = {
      role: "user",
      content: [
        {
          type: "text",
          text: previousContent || "Please examine this image."
        },
        {
          type: "image_url",
          image_url: {
            url: `data:${image.mimeType};base64,${image.data}`
          }
        }
      ]
    };
  }

  return { apiKey, model: selectedModel, chatMessages };
}

function groqErrorFromResponse(response, data) {
  const providerMessage =
    data?.error?.message || `Groq request failed (${response.status}).`;

  if (response.status === 429) {
    const retryAfter = response.headers.get("retry-after");

    const waitText = retryAfter
      ? ` Please try again in about ${retryAfter} seconds.`
      : " Please wait for your Groq rate limit to reset.";

    return makeError(
      `MAYNARD AI has reached the Groq usage limit.${waitText} Details: ${providerMessage}`,
      429
    );
  }

  return makeError(providerMessage, response.status);
}

// GROQ CHAT (NON-STREAMING)

async function groqChat(body) {
  const { apiKey, model, chatMessages } = buildChatRequest(body);

  const response = await fetch(GROQ_API_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model,
      messages: chatMessages,
      temperature: 0.7,
      max_completion_tokens: MAX_OUTPUT_TOKENS
    })
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw groqErrorFromResponse(response, data);
  }

  const rawReply = data.choices?.[0]?.message?.content;

  if (!rawReply) {
    throw makeError("Groq returned an empty response.", 502);
  }

  return {
    reply: cleanAIResponse(rawReply),
    model: data.model || model,
    usage: data.usage || null
  };
}

// GROQ CHAT (STREAMING OVER SSE)

async function streamChat(req, res, body) {
  const { apiKey, model, chatMessages } = buildChatRequest(body);

  res.statusCode = 200;
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();

  let closed = false;
  req.on("close", () => {
    closed = true;
  });

  const write = payload => {
    if (!closed) res.write(`data: ${JSON.stringify(payload)}\n\n`);
  };

  try {
    const response = await fetch(GROQ_API_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model,
        messages: chatMessages,
        temperature: 0.7,
        max_completion_tokens: MAX_OUTPUT_TOKENS,
        stream: true
      })
    });

    if (!response.ok || !response.body) {
      const data = await response.json().catch(() => ({}));
      const error = groqErrorFromResponse(response, data);

      write({ error: error.message, status: error.status || 502 });
      res.end();
      return;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let full = "";

    while (!closed) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });

      let separator;

      while ((separator = buffer.indexOf("\n\n")) !== -1) {
        const chunk = buffer.slice(0, separator);
        buffer = buffer.slice(separator + 2);

        for (const line of chunk.split("\n")) {
          if (!line.startsWith("data:")) continue;

          const raw = line.slice(5).trim();

          if (!raw || raw === "[DONE]") continue;

          try {
            const parsed = JSON.parse(raw);
            const delta = parsed.choices?.[0]?.delta?.content;

            if (delta) {
              full += delta;
              write({ delta });
            }
          } catch {
            // Ignore malformed keep-alive fragments.
          }
        }
      }
    }

    if (closed) {
      reader.cancel().catch(() => {});
      return;
    }

    const reply = cleanAIResponse(full) || "I could not generate a response.";

    write({ done: true, reply, model });
    res.end();
  } catch (error) {
    console.error("MAYNARD AI streaming error:", error);
    write({ error: errorMessage(error) });
    res.end();
  }
}

// HISTORY

function historyKey(visitor, id) {
  return `maynard:history:${visitor}:${id}`;
}

function historyIndexKey(visitor) {
  return `maynard:history-index:${visitor}`;
}

async function saveHistory(visitor, body) {
  const messages = cleanMessages(body.messages);

  if (!messages.length) {
    throw makeError("There are no messages to save.", 400);
  }

  const id =
    typeof body.id === "string" && /^[a-f0-9-]{36}$/i.test(body.id)
      ? body.id
      : randomUUID();

  const key = historyKey(visitor, id);
  const existingRaw = await redis("GET", key);

  let existing = null;

  if (existingRaw) {
    try {
      existing = JSON.parse(existingRaw);
    } catch {
      existing = null;
    }
  }

  const now = new Date().toISOString();
  const firstUserMessage = messages.find(message => message.role === "user");

  const title =
    typeof body.title === "string" && body.title.trim()
      ? body.title.trim().slice(0, 100)
      : existing?.title ||
        firstUserMessage?.content.slice(0, 60) ||
        "New conversation";

  const record = {
    id,
    title,
    messages,
    createdAt: existing?.createdAt || now,
    updatedAt: now
  };

  await redis("SET", key, JSON.stringify(record), "EX", HISTORY_TTL);
  await redis("ZADD", historyIndexKey(visitor), Date.now(), id);
  await redis("EXPIRE", historyIndexKey(visitor), HISTORY_TTL);

  const count = Number(await redis("ZCARD", historyIndexKey(visitor)));

  if (count > HISTORY_LIMIT) {
    const oldIds = await redis(
      "ZRANGE",
      historyIndexKey(visitor),
      0,
      count - HISTORY_LIMIT - 1
    );

    if (Array.isArray(oldIds)) {
      for (const oldId of oldIds) {
        await redis("DEL", historyKey(visitor, oldId));
      }

      if (oldIds.length) {
        await redis(
          "ZREMRANGEBYRANK",
          historyIndexKey(visitor),
          0,
          oldIds.length - 1
        );
      }
    }
  }

  return record;
}

async function listHistory(visitor) {
  const ids = await redis(
    "ZREVRANGE",
    historyIndexKey(visitor),
    0,
    HISTORY_LIMIT - 1
  );

  if (!Array.isArray(ids)) return [];

  const histories = [];

  for (const id of ids) {
    const raw = await redis("GET", historyKey(visitor, id));
    if (!raw) continue;

    try {
      const record = JSON.parse(raw);

      histories.push({
        id: record.id,
        title: record.title,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        messageCount: record.messages?.length || 0
      });
    } catch {
      // Ignore invalid history records.
    }
  }

  return histories;
}

async function getHistory(visitor, id) {
  if (typeof id !== "string" || !/^[a-f0-9-]{36}$/i.test(id)) {
    throw makeError("Invalid conversation ID.", 400);
  }

  const raw = await redis("GET", historyKey(visitor, id));
  if (!raw) return null;

  try {
    return JSON.parse(raw);
  } catch {
    throw makeError("Saved conversation data is invalid.", 500);
  }
}

async function renameHistory(visitor, id, title) {
  const record = await getHistory(visitor, id);
  if (!record) return null;

  if (typeof title !== "string" || !title.trim()) {
    throw makeError("A conversation title is required.", 400);
  }

  record.title = title.trim().slice(0, 100);
  record.updatedAt = new Date().toISOString();

  await redis(
    "SET",
    historyKey(visitor, id),
    JSON.stringify(record),
    "EX",
    HISTORY_TTL
  );

  return record;
}

async function deleteHistory(visitor, id) {
  if (typeof id !== "string" || !/^[a-f0-9-]{36}$/i.test(id)) {
    throw makeError("Invalid conversation ID.", 400);
  }

  await redis("DEL", historyKey(visitor, id));
  await redis("ZREM", historyIndexKey(visitor), id);

  return true;
}

async function clearHistory(visitor) {
  const ids = await redis("ZRANGE", historyIndexKey(visitor), 0, -1);

  if (Array.isArray(ids)) {
    for (const id of ids) {
      await redis("DEL", historyKey(visitor, id));
    }
  }

  await redis("DEL", historyIndexKey(visitor));
  return true;
}

// LIVE FOOTBALL

async function liveFootball() {
  const apiKey = requireEnv("FOOTBALL_API_KEY");

  const response = await fetch(`${FOOTBALL_API_URL}?live=all`, {
    headers: {
      "x-apisports-key": apiKey
    }
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok || (data.errors && Object.keys(data.errors).length)) {
    throw makeError(
      JSON.stringify(data.errors || "Football API request failed."),
      response.status || 502
    );
  }

  return {
    fixtures: (data.response || []).map(item => ({
      league: item.league?.name || "Competition",
      home: item.teams?.home?.name || "Home",
      away: item.teams?.away?.name || "Away",
      homeGoals: item.goals?.home ?? null,
      awayGoals: item.goals?.away ?? null,
      status: item.fixture?.status?.long || "Unknown",
      elapsed: item.fixture?.status?.elapsed ?? null
    })),
    results: data.results || 0
  };
}

// MAIN VERCEL API HANDLER

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "POST") {
    return send(res, 405, {
      success: false,
      error: "Method not allowed. Use POST."
    });
  }

  try {
    const body = await readBody(req);
    const action = body.action;

    if (!ALLOWED_ACTIONS.has(action)) {
      return send(res, 400, {
        success: false,
        error: "Unknown or missing action."
      });
    }

    const visitor = getVisitor(req, res);

    switch (action) {
      case "chat": {
        if (body.stream === true) {
          return await streamChat(req, res, body);
        }

        const result = await groqChat(body);
        return send(res, 200, { success: true, ...result });
      }

      case "history_save": {
        const record = await saveHistory(visitor, body);

        return send(res, 200, {
          success: true,
          id: record.id,
          history: record
        });
      }

      case "history_list": {
        const histories = await listHistory(visitor);

        return send(res, 200, {
          success: true,
          items: histories,
          histories
        });
      }

      case "history_get": {
        const history = await getHistory(visitor, body.id);

        if (!history) {
          return send(res, 404, {
            success: false,
            error: "Conversation not found."
          });
        }

        return send(res, 200, {
          success: true,
          id: history.id,
          title: history.title,
          messages: history.messages,
          createdAt: history.createdAt,
          updatedAt: history.updatedAt,
          history
        });
      }

      case "history_rename": {
        const history = await renameHistory(
          visitor,
          body.id,
          body.title
        );

        if (!history) {
          return send(res, 404, {
            success: false,
            error: "Conversation not found."
          });
        }

        return send(res, 200, {
          success: true,
          history
        });
      }

      case "history_delete": {
        await deleteHistory(visitor, body.id);

        return send(res, 200, {
          success: true,
          message: "Conversation deleted."
        });
      }

      case "history_clear": {
        await clearHistory(visitor);

        return send(res, 200, {
          success: true,
          message: "Conversation history cleared."
        });
      }

      case "football_live": {
        const result = await liveFootball();

        return send(res, 200, {
          success: true,
          ...result
        });
      }

      default:
        return send(res, 400, {
          success: false,
          error: "Unsupported action."
        });
    }
  } catch (error) {
    console.error("MAYNARD AI API error:", error);

    const status = Number.isInteger(error.status)
      ? error.status
      : 500;

    return send(res, status, {
      success: false,
      error: errorMessage(error)
    });
  }
}
