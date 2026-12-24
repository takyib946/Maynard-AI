import {
  errorMessage,
  getVisitor,
  makeError,
  readBody,
  requireEnv,
  send
} from "../lib/store.mjs";
import { consumeFeature, releaseFeature } from "../lib/plans.mjs";

export const config = { maxDuration: 60 };

const STABILITY_BASE = "https://api.stability.ai/v2beta/stable-image";
const GROQ_TRANSCRIBE_URL = "https://api.groq.com/openai/v1/audio/transcriptions";

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_AUDIO_BYTES = 20 * 1024 * 1024;
const MAX_PROMPT_LENGTH = 2000;

const ALLOWED_ACTIONS = new Set([
  "image_generate",
  "image_edit",
  "voice_transcribe"
]);

const ASPECT_RATIOS = new Set(["1:1", "16:9", "9:16", "4:3", "3:4", "21:9", "9:21"]);

const IMAGE_STYLES = {
  none: "",
  photo: "photorealistic photograph, natural lighting, sharp focus, 50mm lens, high detail",
  cinematic: "cinematic film still, dramatic lighting, wide lens, color graded, atmospheric",
  anime: "anime illustration, clean line art, vibrant colors, detailed background",
  digital: "digital painting, concept art, richly detailed, dramatic composition",
  render: "3D render, soft studio lighting, octane render, polished materials",
  watercolor: "watercolor painting, soft washes, textured paper, loose brushwork"
};

const EDIT_OPERATIONS = {
  remove_background: "edit/remove-background",
  upscale: "upscale/fast"
};

const AUDIO_EXTENSIONS = {
  "audio/webm": "webm",
  "audio/mp4": "mp4",
  "audio/m4a": "m4a",
  "audio/x-m4a": "m4a",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/ogg": "ogg",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/flac": "flac"
};

// INPUT PARSING

function parseImageData(value, emptyMessage) {
  if (typeof value !== "string") {
    throw makeError(emptyMessage, 400);
  }

  const match = value.match(
    /^data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=\s]+)$/i
  );

  if (!match) {
    throw makeError("Use a PNG, JPEG, or WEBP image.", 400);
  }

  const mime = match[1].toLowerCase() === "image/jpg" ? "image/jpeg" : match[1].toLowerCase();
  const buffer = Buffer.from(match[2].replace(/\s+/g, ""), "base64");

  if (!buffer.length) {
    throw makeError("The image data is empty.", 400);
  }

  if (buffer.length > MAX_IMAGE_BYTES) {
    throw makeError("Image must be 10 MB or smaller.", 413);
  }

  const extension = mime === "image/jpeg" ? "jpg" : mime.split("/")[1];

  return { mime, buffer, extension };
}

function parseAudioData(value) {
  if (typeof value !== "string") {
    throw makeError("Record a voice note first.", 400);
  }

  const match = value.match(
    /^data:(audio\/[a-z0-9.+-]+)(?:;[a-z0-9=.+-]+)*;base64,([A-Za-z0-9+/=\s]+)$/i
  );

  if (!match) {
    throw makeError("The voice recording could not be read.", 400);
  }

  const mime = match[1].toLowerCase();
  const extension = AUDIO_EXTENSIONS[mime];

  if (!extension) {
    throw makeError(
      "This audio format is not supported. Try recording again in Chrome, Edge, Firefox or Safari.",
      400
    );
  }

  const buffer = Buffer.from(match[2].replace(/\s+/g, ""), "base64");

  if (!buffer.length) {
    throw makeError("The recording was empty.", 400);
  }

  if (buffer.length > MAX_AUDIO_BYTES) {
    throw makeError("Voice notes must be 20 MB or smaller.", 413);
  }

  return { mime, extension, buffer };
}

// STABILITY AI

async function callStability(endpoint, form) {
  const apiKey = requireEnv("STABILITY_API_KEY");

  const response = await fetch(`${STABILITY_BASE}/${endpoint}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: "image/*"
    },
    body: form
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => "");

    let providerMessage = errorText.slice(0, 300);

    try {
      const parsed = JSON.parse(errorText);
      providerMessage =
        parsed.errors?.join(", ") || parsed.message || providerMessage;
    } catch {
      // Provider returned plain text.
    }

    throw makeError(
      `Image service failed (${response.status}): ${providerMessage || "Please try again."}`,
      response.status === 429 ? 429 : 502
    );
  }

  const contentType = response.headers.get("content-type") || "";

  if (!contentType.includes("image")) {
    throw makeError("The image service did not return an image.", 502);
  }

  const buffer = Buffer.from(await response.arrayBuffer());

  return `data:${contentType.split(";")[0] || "image/png"};base64,${buffer.toString("base64")}`;
}

// IMAGE GENERATION

async function generateImage(visitor, body) {
  const prompt =
    typeof body.prompt === "string"
      ? body.prompt.trim().slice(0, MAX_PROMPT_LENGTH)
      : "";

  if (!prompt) {
    throw makeError("Describe the image you want to create.", 400);
  }

  const styleKey =
    typeof body.style === "string" && IMAGE_STYLES[body.style] !== undefined
      ? body.style
      : "none";

  const aspectRatio = ASPECT_RATIOS.has(body.aspectRatio)
    ? body.aspectRatio
    : "1:1";

  requireEnv("STABILITY_API_KEY");

  const usage = await consumeFeature(visitor, "images");

  const styleSuffix = IMAGE_STYLES[styleKey];
  const styledPrompt = styleSuffix ? `${prompt}. ${styleSuffix}` : prompt;

  try {
    const form = new FormData();
    form.append("prompt", styledPrompt);
    form.append("output_format", "png");
    form.append("aspect_ratio", aspectRatio);

    const image = await callStability("generate/core", form);

    return {
      image,
      format: "png",
      prompt,
      styledPrompt,
      style: styleKey,
      aspectRatio,
      usage
    };
  } catch (error) {
    await releaseFeature(visitor, "images");
    throw error;
  }
}

// IMAGE EDITING

async function editImage(visitor, body) {
  const operation =
    typeof body.operation === "string" ? body.operation : "";

  if (!EDIT_OPERATIONS[operation]) {
    throw makeError("Choose an image edit: remove background or upscale.", 400);
  }

  const image = parseImageData(
    body.image,
    "Upload the image you want to edit."
  );

  requireEnv("STABILITY_API_KEY");

  const usage = await consumeFeature(visitor, "edits");

  try {
    const form = new FormData();
    form.append(
      "image",
      new Blob([image.buffer], { type: image.mime }),
      `input.${image.extension}`
    );
    form.append("output_format", "png");

    const edited = await callStability(EDIT_OPERATIONS[operation], form);

    return {
      image: edited,
      format: "png",
      operation,
      usage
    };
  } catch (error) {
    await releaseFeature(visitor, "edits");
    throw error;
  }
}

// VOICE TRANSCRIPTION

async function requestTranscription(apiKey, model, audio) {
  const form = new FormData();
  form.append(
    "file",
    new Blob([audio.buffer], { type: audio.mime }),
    `voice-note.${audio.extension}`
  );
  form.append("model", model);
  form.append("response_format", "json");
  form.append("temperature", "0");

  return fetch(GROQ_TRANSCRIBE_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`
    },
    body: form
  });
}

async function transcribeVoice(visitor, body) {
  const audio = parseAudioData(body.audio);

  const apiKey = requireEnv("GROQ_API_KEY");
  const preferredModel =
    (process.env.GROQ_TRANSCRIBE_MODEL || "").trim() || "whisper-large-v3-turbo";
  const models = [...new Set([preferredModel, "whisper-large-v3"])];

  const usage = await consumeFeature(visitor, "voice");

  try {
    let lastError = null;

    for (const model of models) {
      const response = await requestTranscription(apiKey, model, audio);
      const data = await response.json().catch(() => ({}));

      if (response.ok) {
        const text = typeof data.text === "string" ? data.text.trim() : "";

        if (!text) {
          throw makeError(
            "I could not hear any speech in that recording. Try speaking a little closer to the microphone.",
            422
          );
        }

        return { text, model, usage };
      }

      const providerMessage =
        data.error?.message || `Transcription failed (${response.status}).`;

      lastError = makeError(providerMessage, response.status === 429 ? 429 : 502);

      const modelUnavailable =
        [400, 404, 422].includes(response.status) &&
        /model/i.test(providerMessage);

      if (!modelUnavailable) break;
    }

    throw lastError || makeError("Transcription failed.", 502);
  } catch (error) {
    await releaseFeature(visitor, "voice");
    throw error;
  }
}

// HANDLER

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "POST") {
    return send(res, 405, {
      success: false,
      error: "Method not allowed. Use POST."
    });
  }

  try {
    const body = await readBody(req, 26 * 1024 * 1024);
    const action = body.action;

    if (!ALLOWED_ACTIONS.has(action)) {
      return send(res, 400, {
        success: false,
        error: "Unknown or missing action."
      });
    }

    const visitor = getVisitor(req, res);

    if (action === "image_generate") {
      const result = await generateImage(visitor, body);
      return send(res, 200, { success: true, ...result });
    }

    if (action === "image_edit") {
      const result = await editImage(visitor, body);
      return send(res, 200, { success: true, ...result });
    }

    const result = await transcribeVoice(visitor, body);
    return send(res, 200, { success: true, ...result });
  } catch (error) {
    console.error("MAYNARD AI studio error:", error);

    const status = Number.isInteger(error.status) ? error.status : 500;

    return send(res, status, {
      success: false,
      error: errorMessage(error),
      code: error.code || null
    });
  }
}
