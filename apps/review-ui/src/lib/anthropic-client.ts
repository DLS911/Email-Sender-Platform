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
  if (!("temperature" in parsed) && !("top_p" in parsed) && !("top_k" in parsed)) return init;
  delete parsed.temperature;
  delete parsed.top_p;
  delete parsed.top_k;
  return { ...init, body: JSON.stringify(parsed) };
}

export function createAnthropic(apiKey: string): Anthropic {
  return new Anthropic({
    apiKey,
    fetch: (input, init) => fetch(input, stripSamplingKnobs(init as RequestInit | undefined)),
  });
}
