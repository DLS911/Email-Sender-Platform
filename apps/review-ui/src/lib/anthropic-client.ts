/**
 * Shared Anthropic client factory.
 *
 * 2026-12-05: claude-sonnet-4-5-20250929 was retired on 2026-11-30 and every
 * generation cron failed silently for a week. The replacement, claude-sonnet-5,
 * rejects the `temperature` request parameter ("`temperature` is deprecated
 * for this model"). The generators pass temperature at ~40 call sites, so
 * rather than touch each one this factory strips sampling knobs at the fetch
 * layer for Claude 5-family models. Haiku 4.5 still accepts them and is left
 * alone.
 */

import Anthropic from "@anthropic-ai/sdk";

const CLAUDE5_MODEL = /^claude-(sonnet|opus|haiku|fable)-5(\b|-)/;

function stripSamplingKnobs(init: RequestInit | undefined): RequestInit | undefined {
  if (!init || typeof init.body !== "string") return init;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(init.body) as Record<string, unknown>;
  } catch {
    return init;
  }
  const model = typeof parsed.model === "string" ? parsed.model : "";
  if (!CLAUDE5_MODEL.test(model)) return init;
  const hadKnobs = "temperature" in parsed || "top_p" in parsed || "top_k" in parsed;
  delete parsed.temperature;
  delete parsed.top_p;
  delete parsed.top_k;
  // Claude 5 thinks by default. Observed 2026-12-05: the Latte writer got a
  // single `thinking` block that consumed all 8,000 output tokens and no text
  // (stop_reason=max_tokens). Every caller here wants a JSON answer, not
  // reasoning, so turn thinking off unless the caller set it explicitly.
  const hadThinking = "thinking" in parsed;
  if (!hadThinking) parsed.thinking = { type: "disabled" };
  if (!hadKnobs && hadThinking) return init;
  return { ...init, body: JSON.stringify(parsed) };
}

/**
 * Claude 5 models can return non-text blocks (e.g. thinking) ahead of the
 * answer. ~30 call sites read `response.content[0]` and require type "text",
 * so for those models reorder the content array to put text blocks first.
 * Non-streaming only (nothing in this app streams).
 */
async function textBlocksFirst(res: Response, model: string): Promise<Response> {
  if (!CLAUDE5_MODEL.test(model) || !res.ok) return res;
  const ct = res.headers.get("content-type") ?? "";
  if (!ct.includes("application/json")) return res;
  let body: Record<string, unknown>;
  try {
    body = (await res.clone().json()) as Record<string, unknown>;
  } catch {
    return res;
  }
  const content = body.content;
  if (!Array.isArray(content) || content.length === 0) return res;
  const isText = (b: unknown): boolean =>
    typeof b === "object" && b !== null && (b as { type?: unknown }).type === "text";
  if (isText(content[0])) return res;
  const text = content.filter(isText);
  if (text.length === 0) return res;
  const others = content.filter((b) => !isText(b));
  console.warn("anthropic.claude5_nontext_block_first", {
    model,
    blockTypes: content.map((b) => (b as { type?: string }).type),
  });
  const reordered = { ...body, content: [...text, ...others] };
  return new Response(JSON.stringify(reordered), { status: res.status, statusText: res.statusText, headers: res.headers });
}

function modelFromInit(init: RequestInit | undefined): string {
  if (!init || typeof init.body !== "string") return "";
  try {
    const m = (JSON.parse(init.body) as { model?: unknown }).model;
    return typeof m === "string" ? m : "";
  } catch {
    return "";
  }
}

export function createAnthropic(apiKey: string): Anthropic {
  return new Anthropic({
    apiKey,
    fetch: async (input, init) => {
      const i = init as RequestInit | undefined;
      const res = await fetch(input, stripSamplingKnobs(i));
      return textBlocksFirst(res, modelFromInit(i));
    },
  });
}
