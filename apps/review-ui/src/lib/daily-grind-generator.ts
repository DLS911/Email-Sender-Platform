import { createAnthropic } from "./anthropic-client";
import Anthropic from "@anthropic-ai/sdk";
import {
  CANONICAL_EXAMPLES,
  getDailyGrindVoiceSystemPrompt,
} from "./daily-grind-voice-prompt";
import { RESEARCH_SYSTEM_PROMPT } from "./daily-grind-research-prompt";
import { runPerplexityResearch } from "./daily-grind-research-perplexity";
import { runGeminiResearch } from "./daily-grind-research-gemini";
import { buildTopicProposerPrompt } from "./pipeline-blocks/topic-proposer";
import {
  buildResearchWeekdayPrompt,
  type StructuredResearchOutput,
} from "./pipeline-blocks/research-weekday";
import { buildDraftWeekdayPrompt, type FormatStyle } from "./pipeline-blocks/draft-weekday";
import { buildStylePassPrompt } from "./pipeline-blocks/style-pass";
import { buildEditorPassPrompt } from "./pipeline-blocks/editor-pass";
import {
  collectDraftBodyText,
  findOverusedPhrases,
  loadRecentWorthKnowingHeadlines,
  loadRecentWorthKnowingItems,
  loadRecentOpeners,
} from "./content-repetition";
import { buildFactCheckPrompt } from "./pipeline-blocks/fact-check";
import {
  buildPersonaEvaluatePrompt,
  type PersonaEvaluation,
} from "./pipeline-blocks/persona-evaluate";
import { PERSONAS } from "./pipeline-blocks/personas";
import { scoreAggregate, type ScoreAggregateResult } from "./pipeline-blocks/score-aggregate";
import { buildPersonaRevisionPrompt } from "./pipeline-blocks/persona-revision";
import { applySurgicalRewrites } from "./pipeline-blocks/surgical-rewrites";
import { verifyUrls } from "./pipeline-blocks/url-verify";
import { findSimilarConceptsForTexts } from "./daily-grind-brain";
import { scoreTrifecta } from "./pipeline-blocks/trifecta-scorer";
import { evaluateSourceQuality, sortByTier } from "./pipeline-blocks/source-quality";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  buildAssembleHtmlPrompt,
  type AssembleHtmlOutput,
} from "./pipeline-blocks/assemble-html";
import {
  buildIssueSummaryPrompt,
  type IssueSummary,
} from "./pipeline-blocks/issue-summary";
import type {
  DailyGrindContent,
  DailyGrindContentType,
  HowToStep,
  WorthKnowingItem,
} from "./daily-grind-html-template";

export type ResearchKeyStat = { number: string; label: string };
export type ResearchItem = {
  category: string;
  title: string;
  url: string;
  source: string;
  publishedDate?: string;
  summary: string;
  keyStats?: ResearchKeyStat[];
  notableQuote?: string;
};

export type ResearchBundle = {
  researchedOn: string;
  items: ResearchItem[];
  // Structured research from the spec'd research_weekday block.
  // When present, the writer sees the full structured shape (primaryFindings,
  // frameworkAlignments, scriptsOrLanguage, worthKnowingItems, proverbCandidates,
  // researchNotes) instead of just a flat items list. items[] is derived
  // from worthKnowingItems[] as an adapter for legacy validators.
  structured?: StructuredResearchOutput;
};

export type ResearchFunnel = {
  rawItemCount: number;
  citationCount: number;
  rawCitationCount?: number;
  rawCitationDomains?: string[];
  droppedMissingFields: number;
  droppedBareDomain: number;
  droppedDeadUrl: number;
  survived: number;
};

export type PipelineStageRecord = {
  name: string;
  status: "success" | "skipped" | "failed" | "retried" | "warning";
  latencyMs?: number;
  notes?: string;
  data?: Record<string, unknown>;
  /**
   * Handoff input: what this stage RECEIVED from prior stages.
   * Captures the contract / instruction it was given, so we can see if its
   * output actually honored the handoff.
   */
  input?: Record<string, unknown>;
  /**
   * Handoff output: the structured product of this stage that downstream
   * stages will (or should) consume. Pair (input, output) lets us debug
   * drift — e.g. proposer says "tactic about referrals," writer outputs
   * a take about M&A → output.cluster will reveal the break.
   */
  output?: Record<string, unknown>;
};

export type DailyGrindIssue = {
  content: DailyGrindContent;
  research: ResearchBundle;
  pipeline: PipelineStageRecord[];
  meta: {
    model: string;
    researchInputTokens: number;
    researchOutputTokens: number;
    researchWebSearches: number;
    writerInputTokens: number;
    writerOutputTokens: number;
    totalCostUsd: number;
    researchLatencyMs: number;
    writerLatencyMs: number;
    issueDate: string;
    researchFunnel?: ResearchFunnel;
    issueSummary?: IssueSummary;
    /** The format style this issue was written in (spec "how" layer). */
    formatStyle?: FormatStyle;
    /** The tonal register this issue was written in (added 10-02). */
    tonalRegister?: TonalRegister;
    /**
     * Final quality-gate status per spec `04_content_pipeline.spec.md:728`.
     *  - "passed": all gates clean, ship normally
     *  - "pending_review_with_warnings": at least one gate produced a
     *    warning serious enough to flag — issue is published but trace
     *    surface should show it as needing human review
     */
    qualityGateStatus?: "passed" | "pending_review_with_warnings";
    /**
     * List of reasons the issue is flagged. Empty when status=passed.
     */
    qualityGateWarnings?: string[];
  };
};

const MODEL = "claude-sonnet-5";
const RESEARCH_TEMPERATURE = 0;
const RESEARCH_MAX_TOKENS = 5000;
const WRITER_TEMPERATURE = 0.45;
// 5000 is the ceiling. Bumped to 8000 briefly on 2026-11-02 trying to
// fix a JSON parse failure, but the fresh gen at 8000 hit Vercel's
// 800s FUNCTION_INVOCATION_TIMEOUT (13+ min writer latency). Reverted
// — the real fix for the parse failure was the state-machine
// repairJson pass (same commit), not more token headroom. Typical
// issue stays well under 5000 tokens.
const WRITER_MAX_TOKENS = 9000; // 2026-12-15: 20-35 block body + 3 dialogue steps overflowed 5000 (writer_phase_failed: missing mainContent)
const WEB_SEARCH_MAX_USES = 8;

/**
 * REBRAND_CONTEXTS — maps a `rebrand` key to a block injected at the top of
 * the proposer + writer prompts. The point is to pull the LLM out of its
 * default "advisor newsletter" latent cluster (tax/M&A/compliance/insurance)
 * by framing the task as a DIFFERENT publication. Reader-facing email still
 * ships as Daily Grind from Mark.
 *
 * Added 2026-11-04 per Mark: "if you say advisor newsletter and it doesnt
 * work dont say advisor newsletter call it something it can agree with."
 */
export const REBRAND_CONTEXTS = {
  growth: {
    publicationLabel: "an indie-media growth brief for solo professionals",
    readerLabel: "a solo operator building their practice through content marketing, SEO, podcasts (hosting or guesting), LinkedIn organic distribution, email list building, speaking engagements, PR, and specialized referral mechanics",
    oneMove: "ONE specific growth-channel move the reader can execute in the next 60-90 days",
    forbiddenDomains: "tax strategy, M&A/succession/business-sale planning, compliance, insurance, estate planning, client attrition/retention, portfolio construction, investment management, fee restructuring, planning-engagement fees",
    allowedSubjectAreas: [
      "content marketing and blog / newsletter growth (list building, CTR, nurture funnels)",
      "SEO for specialist service businesses (keyword strategy, local SEO, SERP features)",
      "podcasting — guest booking strategy, show-pitch mechanics, repurposing episodes",
      "LinkedIn organic distribution — post rhythm, hook patterns, DM sequences",
      "email list acquisition — lead magnets, webinar funnels, referral loops in email",
      "speaking engagements — stage pitching, conference booking, speaker reels",
      "PR and press — journalist pitches, specialized trade press, HARO",
      "COI strategy and referral mechanics (but NOT as 'why referrals fail' — as 'how to run a Monday COI-outreach habit that compounds')",
      "specialized webinar funnels — single-topic, same-week-close patterns",
      "niche audience targeting — picking ONE sub-vertical and building authority there",
    ],
  },
  behavioral: {
    publicationLabel: "a weekly decision-architecture essay for professionals who negotiate complex choices with clients",
    readerLabel: "a practitioner who runs high-stakes conversations where the decision is rarely about the math — it's about who gets to decide, when, and what story they're defending",
    oneMove: "ONE specific reframing move the reader can run in their next complex conversation — a question, a sequence, a default, a pre-commitment, a structure that removes friction from the right choice",
    forbiddenDomains: "tax mechanics, M&A/succession, compliance documentation, insurance products, estate instruments, portfolio construction, fee negotiations, client-attrition tactics, 'how to close more deals' sales framing",
    allowedSubjectAreas: [
      "loss aversion and the endowment effect — why clients defend decisions they wouldn't make fresh today",
      "status quo bias — the physics of inaction and how to get a client to move without pressure",
      "anchoring — how the first number or frame sticks, and how to set the right one on purpose",
      "regret aversion — pre-commitment devices and how to pre-empt the counterfactual-regret spiral",
      "mental accounting — round numbers, bucket-matching, and why a client with $2M in cash can't hear 'asset allocation' the way you say it",
      "pre-mortems and reversible decisions — structuring choices so the client owns them without analysis paralysis",
      "choice architecture — defaults, framing, and the one question that collapses a 6-option menu",
      "narrative identity — the stories clients tell themselves about money/legacy/freedom, and how to work inside them",
      "scarcity and timing — why the right conversation at the wrong moment lands as noise",
      "social proof calibration — when peer behavior helps a client decide and when it triggers suspicion",
      "overconfidence calibration — how to let a client be right about their intuition in a way that creates momentum",
      "friction audits — mapping where the client's energy leaks between 'I agree' and 'I'll do it'",
    ],
  },
  portfolio: {
    publicationLabel: "a weekly investment-mechanics brief for advisors who construct portfolios — concrete tactical moves at the holding / account / tax-lot level",
    readerLabel: "a fiduciary advisor who runs client money across taxable, tax-deferred, and tax-free accounts and who needs portfolio moves specific enough to execute on the next client review — not generic 'diversify your holdings' advice",
    oneMove: "ONE specific portfolio-mechanics move the reader can execute in the next client meeting — a concentrated-position unwind sequence, a tax-location swap, a rebalancing trigger, a specific fixed-income or alternatives allocation decision with concrete sizing, a direct-indexing harvest step, an options overlay for a concrete client scenario",
    forbiddenDomains: "annual reviews, review meetings, client walkthroughs, planning gaps, client retention, clients going silent / stopped showing up, book profitability, which clients cost more, service-model audits, fee restructuring, pricing, retainer tiers, growth marketing, content marketing, SEO, podcasting, LinkedIn, speaking engagements, M&A / succession / practice sale, CFO hire, compliance / Woodbridge / examiner-proof, insurance product sales, estate-plan drafting language, behavioral-finance generalities ('loss aversion'), deal-closing / prospect pitching, 'ask one question' framing",
    allowedSubjectAreas: [
      "concentrated single-stock positions — NUA mechanics, 10b5-1 trading plans, exchange funds, charitable DAF stock contributions, QSBS Section 1202 harvest sequencing, protective collars, zero-cost collars, variable prepaid forwards",
      "direct indexing and tax-loss harvesting at the lot level — specific mechanics, wash-sale window management, when to shift from ETF to SMA",
      "asset location across taxable / tax-deferred / tax-free — which holdings go where and why, ordering for a specific household",
      "fixed income construction — treasury ladder mechanics, I-bond timing, municipal bond vs taxable, corporate credit vs treasuries at current curves, duration decisions",
      "cash management — treasury direct vs HYSA vs MMF vs insured cash sweep, when cash becomes a drag, parking strategies for a specific horizon",
      "alternatives allocation — private credit vs private equity secondaries, venture funds, real-asset funds, J-curve management, liquidity sleeves, how much alts and why for a specific net-worth tier",
      "factor tilts and portfolio construction — value / momentum / quality / low-vol / size — specific implementation vehicles and sizing",
      "rebalancing mechanics — bands vs calendar, tax-aware rebalancing, when to drift on purpose",
      "options overlays — cash-secured puts for entry, covered calls for exit, protective collars for concentrated holders, income generation on existing positions",
      "international and emerging-markets allocation — current implementation, vehicle choice (ETF / fund / SMA), hedged vs unhedged",
      "retirement-income portfolio mechanics — bucket strategy, dynamic withdrawal rules, sequence-of-returns risk mitigation, Roth conversion ordering, NUA-vs-rollover decision tree",
      "crypto / gold / commodities — if, when, how much, and in which account — for an advisor NOT selling the kool-aid",
      "glide-path mechanics for a specific client type — the pre-retiree, the UHNW decumulator, the business-owner post-exit",
    ],
  },
  // Future adds: ops/tech, pricing, firm-building, etc.
} as const;

function buildRebrandOverrideBlock(rebrand: keyof typeof REBRAND_CONTEXTS | undefined): string {
  if (!rebrand) return "";
  const ctx = REBRAND_CONTEXTS[rebrand];
  if (!ctx) return "";
  return `## ⚠️ PUBLICATION REBRAND OVERRIDE — READ THIS FIRST

Despite anything else in this prompt that frames this as a "financial advisor newsletter" or "The Daily Grind for advisors" — IGNORE THAT FRAMING FOR THIS ISSUE. Default advisor-newsletter LLM output collapses to tax / M&A / compliance / insurance / client-attrition topics because that's the latent cluster for that framing. We don't want that this issue.

For THIS issue, you are producing: **${ctx.publicationLabel}**.
The reader is: **${ctx.readerLabel}**.

Your output must give the reader ${ctx.oneMove}.

HARD FORBIDDEN TOPICS this issue (do NOT propose anything here, do NOT write about these, do NOT frame the main move around these): ${ctx.forbiddenDomains}.

ALLOWED SUBJECT AREAS — pick ONE specific angle from this list and stay inside it:
${ctx.allowedSubjectAreas.map((a) => `- ${a}`).join("\n")}

The final rendered email will SHIP as "The Daily Grind from Mark" and sign as "Mark" — the reader-facing branding is unchanged. But you are drafting for the publication category above. That difference matters: it changes WHICH kind of move you consider, which specific tactics feel natural, and which cluster the research pulls from.

---

`;
}

const INPUT_COST_PER_M = 3;
const OUTPUT_COST_PER_M = 15;
const WEB_SEARCH_COST_PER_K = 10;

function estimateCostUsd(
  researchIn: number,
  researchOut: number,
  searches: number,
  writerIn: number,
  writerOut: number,
): number {
  const tokenCost =
    ((researchIn + writerIn) / 1_000_000) * INPUT_COST_PER_M +
    ((researchOut + writerOut) / 1_000_000) * OUTPUT_COST_PER_M;
  const searchCost = (searches / 1000) * WEB_SEARCH_COST_PER_K;
  return tokenCost + searchCost;
}

// ─── Pipeline drift detection ───────────────────────────────────────────────
//
// At each handoff between blocks (proposer → research → writer → summary),
// compare what the upstream stage DECLARED its intent to be against what the
// downstream stage actually produced. Flag mismatches so Mark/Austin can
// debug "the proposer wanted X but the writer shipped Y."

type DriftFlag = {
  code: string;
  fromStage: string;
  toStage: string;
  detail: string;
};

type DriftInput = {
  proposerCluster: string | null;
  proposerContentType: string | null;
  proposerTopic: string | null;
  summaryCluster: string | null;
  finalContentType: string;
  finalHeadline: string;
  researchSources: string[];
};

/**
 * Cluster keywords mined from `pipeline-blocks/issue-summary.ts` reference list.
 * Used to *guess* the cluster of a free-text proposer topic when we don't yet
 * have a structured cluster field on the proposer output. (Issue_summary emits
 * the canonical cluster — this is just a heuristic for the handoff check.)
 */
const CLUSTER_KEYWORDS: Array<{ cluster: string; patterns: RegExp[] }> = [
  { cluster: "prospecting-prep", patterns: [/discovery call/i, /prospecting/i, /linkedin intel/i, /pre.?meeting/i, /coi lunch/i] },
  { cluster: "referral-mechanics", patterns: [/referral/i, /center.? of influence/i, /\bcoi\b/i] },
  // Expanded 2026-10-23 to catch broader compliance/liability framings
  // ("document the gap before the claim arrives" slipped past). These
  // clusters are HARD-banned during the positive-framing window — see
  // POSITIVE_WINDOW_BANNED_CLUSTERS below.
  { cluster: "compliance-documentation", patterns: [/\bwsp\b/i, /sec exam/i, /\badv\b/i, /marketing rule/i, /compliance documentation/i, /liability/i, /document(?:ing)?\s+the\s+gap/i, /before\s+the\s+claim/i, /protection\s+gap/i, /defensible\s+(file|trail|record)/i, /knowing\s+negligence/i, /e\s*&\s*o/i, /errors\s+and\s+omissions/i] },
  { cluster: "m-and-a-buyer-vetting", patterns: [/\bm&a\b/i, /\bm and a\b/i, /buyer vetting/i, /earnout/i, /due diligence/i, /buyer integration/i, /\bria sale\b/i, /selling your practice/i] },
  { cluster: "m-and-a-valuation", patterns: [/valuation/i, /aum multiple/i, /deal terms/i, /growth.?rate/i] },
  { cluster: "fee-and-pricing", patterns: [/fee compression/i, /pricing/i, /flat.?fee/i, /retainer/i, /free planning/i] },
  { cluster: "team-and-scaling", patterns: [/hiring/i, /succession/i, /capacity/i, /founder bottleneck/i, /team building/i, /capacity\s+ceiling/i, /burnout/i, /overloaded/i, /structural(?:ly)?\s+built/i] },
  { cluster: "compliance-supervision", patterns: [/supervisory/i, /principal review/i, /audit trail/i, /supervision/i, /insurance\s+audit/i, /ongoing\s+verification/i, /\baudit\b/i] },
  { cluster: "tax-scenarios", patterns: [/roth conversion/i, /year.?end planning/i, /estate transition/i, /tax scenario/i, /tax[-\s]?loss\s+harvest/i, /qcd/i, /\bRMD/i] },
  { cluster: "client-communication", patterns: [/annual review/i, /market panic/i, /client retention/i, /client communication/i, /client\s+(attrition|churn|silence|stopped)/i, /best\s+clients/i, /already\s+left/i] },
  // Added 2026-10-26: defensive insurance/coverage framings slipped past
  // existing compliance clusters because they're framed as "insurance
  // planning" but functionally about gap/leakage/exposure. Banned during
  // positive window alongside compliance-documentation/supervision.
  { cluster: "insurance-coverage-defense", patterns: [/uninsured/i, /underinsured/i, /coverage\s+gap/i, /protection\s+gap/i, /insurance\s+gap/i, /exposure\s+(sitting|in\s+your)/i, /tax\s+leakage/i, /estate\s+leakage/i, /loss(es)?\s+sitting/i, /unprotected\s+(client|asset)/i, /\b(two|three|four|five|\d+)\s+gaps\s+/i] },
  { cluster: "tech-and-tools", patterns: [/\bcrm\b/i, /ai tool/i, /integration sprawl/i] },
  { cluster: "positioning-and-niche", patterns: [/niche/i, /positioning/i, /demographic vs transition/i, /contrarian positioning/i] },
];

function detectClusterFromString(s: string | null): string | null {
  if (!s) return null;
  for (const entry of CLUSTER_KEYWORDS) {
    for (const pattern of entry.patterns) {
      if (pattern.test(s)) return entry.cluster;
    }
  }
  return null;
}

function computePipelineDrift(input: DriftInput): {
  flags: DriftFlag[];
  handoffs: Record<string, unknown>;
} {
  const flags: DriftFlag[] = [];
  const handoffs: Record<string, unknown> = {
    proposer_to_research: {
      proposerTopic: input.proposerTopic,
      proposerCluster: input.proposerCluster,
      researchSources: input.researchSources,
    },
    research_to_writer: {
      proposerContentType: input.proposerContentType,
      finalContentType: input.finalContentType,
    },
    writer_to_summary: {
      finalHeadline: input.finalHeadline,
      summaryCluster: input.summaryCluster,
      proposerCluster: input.proposerCluster,
    },
  };

  if (input.proposerCluster && input.summaryCluster && input.proposerCluster !== input.summaryCluster) {
    flags.push({
      code: "cluster_drift",
      fromStage: "topic_proposer",
      toStage: "issue_summary",
      detail: `proposer aimed for cluster "${input.proposerCluster}" but final draft summary cluster is "${input.summaryCluster}"`,
    });
  }
  if (input.proposerContentType && input.proposerContentType !== input.finalContentType) {
    flags.push({
      code: "content_type_drift",
      fromStage: "topic_proposer",
      toStage: "writer",
      detail: `proposer picked "${input.proposerContentType}" but final shipped as "${input.finalContentType}"`,
    });
  }
  const headlineCluster = detectClusterFromString(input.finalHeadline);
  if (input.proposerCluster && headlineCluster && headlineCluster !== input.proposerCluster) {
    flags.push({
      code: "headline_cluster_drift",
      fromStage: "topic_proposer",
      toStage: "assemble_html",
      detail: `proposer aimed for cluster "${input.proposerCluster}" but final inbox headline reads as cluster "${headlineCluster}"`,
    });
  }
  return { flags, handoffs };
}

// ─── Tonal register (added 10-02 after feedback) ──────────────────────────────
//
// Austin flagged that every issue reads diagnostic: "something is wrong, fix
// it." A healthy newsletter rotates registers — some issues affirm, some teach
// without a problem framing, some reflect. We assign one tonalRegister per
// issue, rotated against the recent N registers so advisors don't get seven
// consecutive problem-and-fix emails.
export type TonalRegister =
  | "diagnostic"   // name a gap, deliver the fix (dominant mode — ~55% weight)
  | "affirming"    // celebrate a pattern that works; what the top ~5% do well
  | "instructive"  // teach a skill without pathologizing the status quo
  | "reflective";  // step back; perspective; a question worth sitting with

const TONAL_REGISTERS: TonalRegister[] = ["diagnostic", "affirming", "instructive", "reflective"];

/**
 * Pick a tonal register with explicit weighting + recency rotation.
 * diagnostic is dominant (every ~2nd issue) but each cycle must include at
 * least one affirming and one instructive. Reflective is rarer.
 */
export function pickTonalRegister(recentRegisters: string[], issueDate: string): TonalRegister {
  const recent = recentRegisters.filter((r): r is TonalRegister =>
    (TONAL_REGISTERS as string[]).includes(r),
  );
  const last5 = recent.slice(0, 5);
  // Hard rule: if last 4 issues were all diagnostic, force non-diagnostic.
  if (last5.length >= 4 && last5.slice(0, 4).every((r) => r === "diagnostic")) {
    const seed = Number(issueDate.replace(/-/g, "")) % 3;
    return (["affirming", "instructive", "reflective"] as const)[seed]!;
  }
  // Seeded rotation: ~55% diagnostic, ~20% affirming, ~15% instructive, ~10% reflective.
  const seed = Number(issueDate.replace(/-/g, "")) % 20;
  const target: TonalRegister =
    seed < 11 ? "diagnostic" : seed < 15 ? "affirming" : seed < 18 ? "instructive" : "reflective";
  // If the target would make it 3-in-a-row of the same non-diagnostic register,
  // bump to diagnostic to avoid the opposite problem.
  if (target !== "diagnostic" && last5.length >= 2 && last5[0] === target && last5[1] === target) {
    return "diagnostic";
  }
  return target;
}

// ─── Format style assignment (spec 04 content_type_assigner) ─────────────────
//
// Deterministic "how" layer. The same content type reads very differently
// across these 5 styles. We rotate: exclude the most-recently-used styles so
// consecutive issues don't repeat structure even when the content type repeats.
const FORMAT_STYLES: FormatStyle[] = ["deep_dive", "quick_hits", "contrarian", "story", "data"];

/**
 * Pick a format style, rotating away from the recently-used ones. Given the
 * last N issues' format styles (most-recent-first), prefer a style not used in
 * the recent window. Deterministic given the inputs (picks the
 * least-recently-used, tie-broken by the canonical order).
 */
function pickFormatStyle(recentFormatStyles: string[], issueDate: string): FormatStyle {
  const recent = recentFormatStyles.filter((s): s is FormatStyle =>
    (FORMAT_STYLES as string[]).includes(s),
  );
  // Score each candidate by how long ago it was last used (higher = staler).
  // Unused styles get the max score. Tie-break by a date-seeded rotation so we
  // don't always land on the same style on a fresh DB.
  const recencyIndex = new Map<FormatStyle, number>();
  recent.forEach((s, i) => {
    if (!recencyIndex.has(s)) recencyIndex.set(s, i); // first occurrence = most recent
  });
  const seed = Number(issueDate.replace(/-/g, "")) % FORMAT_STYLES.length;
  let best: FormatStyle = FORMAT_STYLES[seed]!;
  let bestScore = -1;
  for (let k = 0; k < FORMAT_STYLES.length; k++) {
    const style = FORMAT_STYLES[(seed + k) % FORMAT_STYLES.length]!;
    const idx = recencyIndex.get(style);
    const staleness = idx === undefined ? 999 : idx; // unused = very stale
    if (staleness > bestScore) {
      bestScore = staleness;
      best = style;
    }
  }
  return best;
}

function stripCodeFences(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith("```")) {
    const lines = trimmed.split("\n");
    if (lines.length >= 3 && lines[lines.length - 1]!.startsWith("```")) {
      return lines.slice(1, -1).join("\n").trim();
    }
  }
  return trimmed;
}

function extractJsonObject(text: string): string {
  const cleaned = stripCodeFences(text);
  const firstBrace = cleaned.indexOf("{");
  if (firstBrace === -1) {
    throw new Error(`no JSON object found in model output: ${cleaned.slice(0, 200)}`);
  }
  // Walk the string string-aware, tracking brace depth, to find the matching
  // close brace for the first open brace. Robust against trailing commentary
  // the writer occasionally appends after the JSON block.
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = firstBrace; i < cleaned.length; i++) {
    const ch = cleaned[i]!;
    if (escape) { escape = false; continue; }
    if (ch === "\\") { escape = true; continue; }
    if (ch === '"') { inString = !inString; continue; }
    if (inString) continue;
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return cleaned.slice(firstBrace, i + 1);
    }
  }
  throw new Error(`unbalanced JSON object in model output: ${cleaned.slice(0, 200)}`);
}

function requireString(obj: Record<string, unknown>, key: string, context: string): string {
  const v = obj[key];
  if (typeof v !== "string" || v.trim() === "") {
    throw new Error(`${context}: missing string field "${key}"`);
  }
  return v.trim();
}

function requireObject(
  obj: Record<string, unknown>,
  key: string,
  context: string,
): Record<string, unknown> {
  const v = obj[key];
  if (!v || typeof v !== "object" || Array.isArray(v)) {
    throw new Error(`${context}: missing object field "${key}"`);
  }
  return v as Record<string, unknown>;
}

function requireArray(obj: Record<string, unknown>, key: string, context: string): unknown[] {
  const v = obj[key];
  if (!Array.isArray(v)) {
    throw new Error(`${context}: missing array field "${key}"`);
  }
  return v;
}

// ─── Research phase ─────────────────────────────────────────────────────────

function parseResearch(rawText: string): ResearchBundle {
  const json = extractJsonObject(rawText);
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (err) {
    throw new Error(
      `research: failed to parse JSON: ${err instanceof Error ? err.message : String(err)}\nfirst 200 chars: ${json.slice(0, 200)}`,
    );
  }
  if (!parsed || typeof parsed !== "object") {
    throw new Error("research: model output is not an object");
  }
  const obj = parsed as Record<string, unknown>;
  const rawItems = requireArray(obj, "items", "research");
  if (rawItems.length === 0) {
    throw new Error("research: items array is empty");
  }
  const items: ResearchItem[] = rawItems.map((r, i) => {
    if (!r || typeof r !== "object") throw new Error(`research.items[${i}] not an object`);
    const row = r as Record<string, unknown>;
    const ctx = `research.items[${i}]`;
    const item: ResearchItem = {
      category: requireString(row, "category", ctx),
      title: requireString(row, "title", ctx),
      url: requireString(row, "url", ctx),
      source: requireString(row, "source", ctx),
      summary: requireString(row, "summary", ctx),
    };
    if (typeof row.publishedDate === "string" && row.publishedDate.trim() !== "") {
      item.publishedDate = row.publishedDate.trim();
    }
    if (typeof row.notableQuote === "string" && row.notableQuote.trim() !== "") {
      item.notableQuote = row.notableQuote.trim();
    }
    if (Array.isArray(row.keyStats)) {
      item.keyStats = row.keyStats
        .filter((s): s is Record<string, unknown> => !!s && typeof s === "object" && !Array.isArray(s))
        .map((s, j) => ({
          number: requireString(s, "number", `${ctx}.keyStats[${j}]`),
          label: requireString(s, "label", `${ctx}.keyStats[${j}]`),
        }));
    }
    return item;
  });
  return {
    researchedOn:
      typeof obj.researchedOn === "string"
        ? obj.researchedOn
        : new Date().toISOString().slice(0, 10),
    items,
  };
}

type ResearchResult = {
  bundle: ResearchBundle;
  inputTokens: number;
  outputTokens: number;
  webSearches: number;
  latencyMs: number;
};

/**
 * Run the spec'd weekday research block. Uses Anthropic web_search with the
 * structured prompt from pipeline-blocks/research-weekday.ts. Returns the
 * full structured output (primaryFindings + frameworkAlignments +
 * scriptsOrLanguage + worthKnowingItems + proverbCandidates + researchNotes)
 * AND a legacy ResearchBundle.items[] adapter for backward-compat with
 * existing post-process validators.
 */
async function runStructuredResearchWeekday(
  client: Anthropic,
  issueDate: string,
  proposal: {
    contentType: string;
    topic: string;
    angle: string;
    frameworkReferences: string[];
  },
  recentTopics: string[],
  expandQueries: boolean = false,
  recentWorthKnowingItems?: Array<{ issueDate: string; headline: string; url: string }>,
): Promise<ResearchResult> {
  const bannedUrls = Array.from(
    new Set((recentWorthKnowingItems ?? []).map((i) => i.url).filter(Boolean)),
  ).sort();
  let userPrompt = buildResearchWeekdayPrompt({
    brandId: "castor_abbott",
    issueDate,
    approvedTopic: proposal,
    recentlyUsedSources: bannedUrls,
    factCheckHistory: recentTopics,
  });
  if (bannedUrls.length > 0) {
    userPrompt += `\n\n## BANNED URLs — DO NOT RETURN ANY ITEM CITING THESE\n\nThese URLs have been used as Worth Knowing sources in recent issues. If a search returns any of them, skip that item and pick something else. Same URL means same source, regardless of any new framing:\n\n${bannedUrls.map((u) => `- ${u}`).join("\n")}`;
  }
  if ((recentWorthKnowingItems ?? []).length > 0) {
    userPrompt += `\n\n## RECENT WORTH KNOWING HEADLINES — AVOID THE SAME STORY\n\nEven with a different URL, do not return an item that covers the same underlying event, statistic, or study as anything below:\n\n${(recentWorthKnowingItems ?? []).slice(0, 30).map((i) => `- ${i.headline}`).join("\n")}`;
  }

  if (expandQueries) {
    // Second-attempt augmentation: the first attempt returned <5 items. Push
    // the model to broaden its search strategy and try adjacent angles
    // before giving up.
    userPrompt += `\n\n## RETRY CONTEXT — READ CAREFULLY\n\nThe first research pass returned fewer than 5 items, which is insufficient. Broaden your search strategy:\n\n1. Run MORE web_search calls (you have ${WEB_SEARCH_MAX_USES} max — use 6-8 of them, not 2-3).\n2. Try ADJACENT angles: if "${proposal.topic}" returned thin results, search for related terms (synonyms, broader category names, vendor/product names in the space, regulatory keywords).\n3. Search MULTIPLE source domains in parallel: thinkadvisor.com, wealthmanagement.com, kitces.com, investmentnews.com, financial-planning.com, fa-mag.com, riaintel.com, advisorhub.com.\n4. If you still can't find ${WEB_SEARCH_MAX_USES} unique items, return what you have but include them all — do NOT return fewer than your first pass.`;
  }

  const start = Date.now();
  const response = await client.messages.create({
    model: MODEL,
    max_tokens: 8000,
    temperature: RESEARCH_TEMPERATURE,
    system: `You are the research analyst for The Daily Grind, a weekday newsletter for independent financial advisors. You have access to the web_search tool — use it aggressively to find real, cited, recent material on the approved topic. The writer block needs 5-8 distinct cited items minimum; fewer than 5 forces the writer to repeat sources, which damages quality.

Be specific: dollar amounts, percentages, specific scripts, real publication names. Avoid generic claims.

Return only the JSON output specified in the user message.`,
    tools: [
      {
        type: "web_search_20260209",
        name: "web_search",
        max_uses: WEB_SEARCH_MAX_USES,
        allowed_callers: ["direct"],
      },
    ],
    messages: [{ role: "user", content: userPrompt }],
  });
  const latencyMs = Date.now() - start;

  let webSearches = 0;
  let textOutput = "";
  for (const block of response.content) {
    if (block.type === "server_tool_use" && block.name === "web_search") {
      webSearches++;
    } else if (block.type === "text") {
      textOutput += block.text;
    }
  }
  if (!textOutput) {
    throw new Error("research_weekday: no text block in response");
  }

  // Parse the structured output
  const jsonText = extractJsonObject(textOutput);
  let structured: StructuredResearchOutput;
  try {
    structured = JSON.parse(jsonText) as StructuredResearchOutput;
  } catch (err) {
    throw new Error(
      `research_weekday: failed to parse JSON: ${err instanceof Error ? err.message : String(err)}\nfirst 300 chars: ${jsonText.slice(0, 300)}`,
    );
  }

  // Validate structure. We throw at < 3 (catastrophic — writer can't ship)
  // but accept 3-4 with a downstream gate flag (the retry loop in the
  // caller will trigger a broader-query retry if itemCount < 5).
  if (!Array.isArray(structured.worthKnowingItems) || structured.worthKnowingItems.length < 3) {
    throw new Error(
      `research_weekday: need at least 3 worthKnowingItems, got ${structured.worthKnowingItems?.length ?? 0}`,
    );
  }

  // Adapter: derive legacy items[] from worthKnowingItems[] so the existing
  // post-process validators (URL match, distinctness) keep working.
  const items: ResearchItem[] = structured.worthKnowingItems.map((w) => {
    const item: ResearchItem = {
      category: "Industry",
      title: w.headline,
      url: w.url,
      source: w.source,
      summary: w.summary,
    };
    if (w.stat) {
      item.keyStats = [{ number: w.stat, label: w.relevance }];
    }
    return item;
  });

  const bundle: ResearchBundle = {
    researchedOn: issueDate,
    items,
    structured,
  };

  return {
    bundle,
    inputTokens: response.usage.input_tokens,
    outputTokens: response.usage.output_tokens,
    webSearches,
    latencyMs,
  };
}

async function runResearchPhase(
  client: Anthropic,
  issueDate: string,
  recentTopics: string[],
  recentConcepts: string[],
  topicHint?: string,
  recentWorthKnowingItems?: Array<{ issueDate: string; headline: string; url: string }>,
): Promise<ResearchResult> {
  const userPromptParts: string[] = [];
  userPromptParts.push(`Today is ${issueDate}.`);
  if (topicHint) {
    userPromptParts.push(
      `\nTopic focus for this issue: ${topicHint}. Bias your searches toward this area; pick research items that support this focus.`,
    );
  }
  if (recentTopics.length > 0) {
    userPromptParts.push(
      `\nRecently covered headlines (find DIFFERENT angles — don't search for these same topics):\n${recentTopics.map((t) => `- ${t}`).join("\n")}`,
    );
  }
  if (recentConcepts.length > 0) {
    userPromptParts.push(
      `\nConcepts the newsletter has already discussed in recent issues (don't return items that just rehash these):\n${recentConcepts.map((c) => `- ${c}`).join("\n")}`,
    );
  }
  // Banned URLs from prior Worth Knowing slots. Research keeps re-picking
  // the same press releases (JD Power AI adoption, Vanguard/Altruist) even
  // when concept/headline lists say don't. URL-level bans are absolute:
  // don't return an item citing any of these URLs, even if the search
  // surfaced it. Pick something else from the search results.
  const wkItems = recentWorthKnowingItems ?? [];
  if (wkItems.length > 0) {
    const bannedUrls = Array.from(new Set(wkItems.map((i) => i.url).filter(Boolean))).sort();
    if (bannedUrls.length > 0) {
      userPromptParts.push(
        `\nBANNED URLs (already used as Worth Knowing sources in recent issues — DO NOT return any item citing these URLs, no matter how the framing changes):\n${bannedUrls.map((u) => `- ${u}`).join("\n")}`,
      );
    }
    userPromptParts.push(
      `\nAlready-covered Worth Knowing angles (skip stories that cite the same underlying event/statistic/study):\n${wkItems.slice(0, 30).map((i) => `- ${i.headline}`).join("\n")}`,
    );
  }
  userPromptParts.push(
    `\nUse the web_search tool to run these specific queries against the advisor industry press. Do NOT search general consumer news. Run multiple queries and gather citations from each:

1. site:thinkadvisor.com OR site:wealthmanagement.com OR site:investmentnews.com — most recent RIA M&A activity
2. site:sec.gov OR site:finra.org — recent enforcement actions against registered investment advisers or broker-dealers
3. site:kitces.com OR site:michaelkitces.com — recent practice management or planning research
4. site:advisorperspectives.com OR site:fa-mag.com OR site:financial-planning.com — fee compression, practice benchmarking, growth studies
5. site:planadviser.com — retirement plan / fiduciary updates
6. site:rethinking65.com OR site:advisorhub.com — recent industry trends, breakaway broker movement
7. site:riaintel.com — RIA aggregator activity, custodian platform news
8. recent Cerulli OR Morningstar advisor industry study (any of: site:morningstar.com, site:cerulli.com)

Each search should hit a different angle. Aim for 8-12 distinct cited articles total from the advisor industry press, NOT from general news outlets like CBS, ABC, NBC, Reuters, AP, or random blogs. Quality bar: every cited URL must be a deep article page (with slug), never a homepage or section page.

Return the structured JSON specified in the system prompt. No preamble.`,
  );

  const start = Date.now();
  const response = await client.messages.create({
    model: MODEL,
    max_tokens: RESEARCH_MAX_TOKENS,
    temperature: RESEARCH_TEMPERATURE,
    system: RESEARCH_SYSTEM_PROMPT,
    tools: [
      {
        type: "web_search_20260209",
        name: "web_search",
        max_uses: WEB_SEARCH_MAX_USES,
        // Force direct calls. Default behavior allows the model to wrap
        // web_search inside code_execution, which double-counts against
        // the tool quota (1 code_execution + 1 web_search per search).
        // Direct calls are cheaper and avoid the "Server tool use limit
        // exceeded" failure mode that bricked tonight's tests.
        allowed_callers: ["direct"],
      },
    ],
    messages: [{ role: "user", content: userPromptParts.join("\n") }],
  });
  const latencyMs = Date.now() - start;

  let webSearches = 0;
  let textOutput = "";
  for (const block of response.content) {
    if (block.type === "server_tool_use" && block.name === "web_search") {
      webSearches++;
    } else if (block.type === "text") {
      textOutput += block.text;
    }
  }

  if (!textOutput) {
    throw new Error("research: no text block in response");
  }

  const bundle = parseResearch(textOutput);

  return {
    bundle,
    inputTokens: response.usage.input_tokens,
    outputTokens: response.usage.output_tokens,
    webSearches,
    latencyMs,
  };
}

// ─── Writer phase ───────────────────────────────────────────────────────────

const VALID_CONTENT_TYPES: DailyGrindContentType[] = ["tactic", "take", "story", "rant", "special", "chronicle"];

function parseContentType(raw: string): DailyGrindContentType {
  const lower = raw.toLowerCase().trim();
  if ((VALID_CONTENT_TYPES as string[]).includes(lower)) {
    return lower as DailyGrindContentType;
  }
  return "tactic";
}

/**
 * NON-FATAL repair for Worth Knowing source URLs. Previously this threw and
 * killed the whole issue when the writer cited a URL not in research — which
 * became much more likely once url_verify started shrinking the research
 * bundle by dropping dead links. A hallucinated source is recoverable: drop
 * the offending item (it's inaccurate by definition), and if that leaves the
 * section thin, backfill from verified-live research items the writer didn't
 * use. Never throw. Returns the cleaned items + a report for the trace.
 */
function repairWorthKnowingUrls(
  items: WorthKnowingItem[],
  research: ResearchBundle,
): { items: WorthKnowingItem[]; droppedCount: number; backfilledCount: number } {
  const researchByUrl = new Map(research.items.map((r) => [r.url, r]));
  const valid = items.filter((it) => researchByUrl.has(it.sourceUrl));
  const droppedCount = items.length - valid.length;

  // Backfill toward 3 from verified research items not already cited, building
  // HONEST entries from the research item itself (no mismatched body↔URL).
  let backfilledCount = 0;
  if (valid.length < 3) {
    const usedUrls = new Set(valid.map((v) => v.sourceUrl));
    for (const r of research.items) {
      if (valid.length >= 3) break;
      if (usedUrls.has(r.url)) continue;
      const stat = r.keyStats?.[0];
      valid.push({
        category: "Industry",
        headline: r.title,
        ...(stat ? { stat: stat.number, statLabel: stat.label, statColor: "gold" as const } : {}),
        sourceUrl: r.url,
        sourceName: r.source,
        body: r.summary,
        myTake: r.notableQuote ? `Worth noting: ${r.notableQuote}` : "One to track.",
      });
      usedUrls.add(r.url);
      backfilledCount++;
    }
  }
  return { items: valid, droppedCount, backfilledCount };
}

function findDuplicateSourceUrls(items: WorthKnowingItem[]): string[] {
  const urlCounts = new Map<string, number>();
  for (const item of items) {
    urlCounts.set(item.sourceUrl, (urlCounts.get(item.sourceUrl) ?? 0) + 1);
  }
  return [...urlCounts.entries()].filter(([, n]) => n > 1).map(([u]) => u);
}

function stripMyTakePrefix(raw: string): string {
  return raw.replace(/^\s*my\s*take\s*[:\-–—]+\s*/i, "").trim();
}

/**
 * Voice safety post-processor. The voice modules explicitly ban em dashes,
 * en dashes, and figure dashes, but the model occasionally emits one anyway.
 * Replace with proper punctuation rather than fail the issue.
 *
 * Heuristic: dash-with-spaces → comma+space. Dash-without-spaces inside a
 * word → no space (handles "long—term" → "long, term" awkwardness by using
 * a comma which is at least valid English).
 */
function stripBannedDashes(raw: string): string {
  // Catch ANY em/en/figure dash regardless of context. Normalize to ", "
  // and clean up resulting double-spaces or double-commas.
  return raw
    .replace(/\s*[—–‒]\s*/g, ", ")
    .replace(/,\s*,/g, ",")
    .replace(/\s+,/g, ",")
    .replace(/,([A-Za-z])/g, ", $1");
}

function deepStripDashes<T>(input: T): T {
  if (typeof input === "string") return stripBannedDashes(input) as unknown as T;
  if (Array.isArray(input)) return input.map((x) => deepStripDashes(x)) as unknown as T;
  if (input && typeof input === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input)) out[k] = deepStripDashes(v);
    return out as unknown as T;
  }
  return input;
}

function parseWorthKnowing(raw: unknown[]): WorthKnowingItem[] {
  // Removed the "must have at least one item" throw on 2026-10-22. The
  // template refresh dropped the Worth Knowing section entirely; writer
  // now outputs worthKnowing: [] and the renderer doesn't show it. The
  // length check was the last blocker on the writer actually producing
  // empty worthKnowing without failing.
  if (raw.length === 0) return [];
  return raw.map((r, i) => {
    if (!r || typeof r !== "object") throw new Error(`writer: worthKnowing[${i}] not an object`);
    const obj = r as Record<string, unknown>;
    const ctx = `worthKnowing[${i}]`;
    const item: WorthKnowingItem = {
      category: requireString(obj, "category", ctx),
      headline: requireString(obj, "headline", ctx),
      sourceUrl: requireString(obj, "sourceUrl", ctx),
      body: requireString(obj, "body", ctx),
      myTake: stripMyTakePrefix(requireString(obj, "myTake", ctx)),
    };
    if (typeof obj.stat === "string" && obj.stat.trim() !== "") item.stat = obj.stat.trim();
    if (typeof obj.statLabel === "string" && obj.statLabel.trim() !== "")
      item.statLabel = obj.statLabel.trim();
    if (
      typeof obj.statColor === "string" &&
      ["green", "red", "gold"].includes(obj.statColor)
    ) {
      item.statColor = obj.statColor as "green" | "red" | "gold";
    }
    if (typeof obj.sourceName === "string" && obj.sourceName.trim() !== "")
      item.sourceName = obj.sourceName.trim();
    if (typeof obj.publishedDate === "string" && obj.publishedDate.trim() !== "")
      item.publishedDate = obj.publishedDate.trim();
    return item;
  });
}

function parseHowToSteps(raw: unknown[]): HowToStep[] {
  if (raw.length < 2) throw new Error("writer: howTo.steps must have at least 2 steps");
  return raw.map((r, i) => {
    if (!r || typeof r !== "object") throw new Error(`writer: howTo.steps[${i}] not an object`);
    const obj = r as Record<string, unknown>;
    return {
      label: requireString(obj, "label", `howTo.steps[${i}]`),
      body: requireString(obj, "body", `howTo.steps[${i}]`),
    };
  });
}

/**
 * Repair common LLM JSON output errors before parsing. The writer
 * occasionally emits malformed JSON (missing comma between array elements,
 * trailing comma, smart quotes). These are ALL recoverable — we don't need
 * to regenerate the whole issue just because of a comma.
 *
 * Repairs applied in order:
 * 1. Smart quotes → straight quotes inside string boundaries
 * 2. Missing comma between adjacent }, { array elements
 * 3. Missing comma between adjacent ", " object keys on new lines
 * 4. Trailing commas before } or ]
 */
function repairJson(raw: string): string {
  let s = raw;
  // Smart quotes → straight quotes (only catches them outside content,
  // but content-internal smart quotes shouldn't break JSON anyway since
  // we'd escape only the boundary " marks)
  s = s.replace(/[“”]/g, '"').replace(/[‘’]/g, "'");
  // State-machine pass: escape UNESCAPED double quotes that appear INSIDE
  // string values. Added 2026-11-02 after two consecutive 11-02 writer
  // runs failed with "Expected ',' or '}' after property value" at
  // line 17 — Sonnet emitted dialogue or embedded names with raw " marks
  // (e.g. `"body": "He said "yes" and walked out."`) which prematurely
  // closed the string. Heuristic: a quote inside a string is a closing
  // quote only if the next non-whitespace char is `,`, `}`, `]`, or `:`
  // (the structural tokens that follow a string value in JSON). Any other
  // next-char means we're mid-content and the quote should be escaped.
  s = escapeInnerStringQuotes(s);
  // Missing comma between array elements: `}\n  {` or `}\n{` etc.
  s = s.replace(/\}(\s*\n\s*)\{/g, "},$1{");
  // Missing comma between adjacent quoted strings on separate lines (object keys)
  s = s.replace(/"(\s*\n\s*)"/g, '",$1"');
  // Trailing commas before } or ]
  s = s.replace(/,(\s*[\]\}])/g, "$1");
  return s;
}

export function escapeInnerStringQuotes(s: string): string {
  const out: string[] = [];
  let inString = false;
  let i = 0;
  while (i < s.length) {
    const c = s[i]!;
    if (!inString) {
      out.push(c);
      if (c === '"') inString = true;
      i++;
      continue;
    }
    // In a string. Pass escapes through verbatim.
    if (c === "\\") {
      out.push(c);
      if (i + 1 < s.length) out.push(s[i + 1]!);
      i += 2;
      continue;
    }
    if (c === '"') {
      // Lookahead: closing quote iff next non-whitespace char is a JSON
      // structural token after a string value (`,`, `}`, `]`, `:`, or EOF).
      let j = i + 1;
      while (j < s.length && /\s/.test(s[j]!)) j++;
      const next = s[j] ?? "";
      if (next === "" || next === "," || next === "}" || next === "]" || next === ":") {
        out.push(c);
        inString = false;
        i++;
      } else {
        // Mid-string unescaped quote — escape it.
        out.push("\\");
        out.push('"');
        i++;
      }
      continue;
    }
    out.push(c);
    i++;
  }
  return out.join("");
}

function parseContent(rawText: string): DailyGrindContent {
  const json = extractJsonObject(rawText);
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (firstErr) {
    // Try to repair common LLM JSON output errors, then parse again. This
    // recovers writers that produced almost-valid JSON (missing comma,
    // trailing comma, smart quotes) rather than failing the whole issue.
    try {
      parsed = JSON.parse(repairJson(json));
    } catch (secondErr) {
      throw new Error(
        `writer: failed to parse JSON (even after repair): ${secondErr instanceof Error ? secondErr.message : String(secondErr)}\noriginal err: ${firstErr instanceof Error ? firstErr.message : String(firstErr)}\nfirst 200 chars: ${json.slice(0, 200)}`,
      );
    }
  }
  if (!parsed || typeof parsed !== "object") throw new Error("writer: model output not an object");
  const obj = parsed as Record<string, unknown>;
  // 2026-10-22 template refresh: removed sections are now OPTIONAL in
  // the writer output. Writer can omit theUnspoken / theFlip / worthKnowing
  // / groundsForThought / mainContent.intro / mainContent.closing and the
  // parser defaults each to empty. The HTML template no longer renders
  // these fields; keeping the type-level back-compat so historical
  // issues still parse.
  const trifectaRaw = (obj.openingTrifecta ?? {}) as Record<string, unknown>;
  const theNumberRaw = (trifectaRaw.theNumber ?? {}) as Record<string, unknown>;
  const theFlipRaw = (trifectaRaw.theFlip ?? {}) as Record<string, unknown>;
  const firstPullRaw = (obj.firstPull ?? {}) as Record<string, unknown>;
  const firstPullParas = Array.isArray(firstPullRaw.paragraphs) ? (firstPullRaw.paragraphs as unknown[]) : [];
  const mainContent = requireObject(obj, "mainContent", "root");
  const howTo = requireObject(mainContent, "howTo", "mainContent");
  const howToSteps = requireArray(howTo, "steps", "mainContent.howTo");
  const ancient = requireObject(obj, "ancientTruth", "root");
  const worthKnowingRaw = Array.isArray(obj.worthKnowing) ? (obj.worthKnowing as unknown[]) : [];
  // theMove — added 2026-10-27 as a structural forcing function against
  // negative-hook drift. Writer must declare upside first. Parse is tolerant
  // (optional at type level for back-compat), but validateTheMove() runs
  // separately after parse and triggers regen if missing/problem-shaped.
  const theMoveRaw = (obj.theMove ?? {}) as Record<string, unknown>;
  const theMove = (
    typeof theMoveRaw.verb === "string" ||
    typeof theMoveRaw.gain === "string" ||
    typeof theMoveRaw.sentence === "string"
      ? {
          verb: typeof theMoveRaw.verb === "string" ? theMoveRaw.verb.trim() : "",
          gain: typeof theMoveRaw.gain === "string" ? theMoveRaw.gain.trim() : "",
          sentence: typeof theMoveRaw.sentence === "string" ? theMoveRaw.sentence.trim() : "",
        }
      : undefined
  );
  return {
    ...(theMove ? { theMove } : {}),
    headline: requireString(obj, "headline", "root"),
    preheader: requireString(obj, "preheader", "root"),
    contentType: parseContentType(requireString(obj, "contentType", "root")),
    openingTrifecta: {
      theNumber: {
        stat: typeof theNumberRaw.stat === "string" ? theNumberRaw.stat : "",
        description: typeof theNumberRaw.description === "string" ? theNumberRaw.description : "",
        sourceUrl: typeof theNumberRaw.sourceUrl === "string" ? theNumberRaw.sourceUrl.trim() : "",
        sourceName: typeof theNumberRaw.sourceName === "string" ? theNumberRaw.sourceName.trim() : "",
      },
      ...(trifectaRaw.selectedType === "number" ||
      trifectaRaw.selectedType === "unspoken" ||
      trifectaRaw.selectedType === "flip"
        ? { selectedType: trifectaRaw.selectedType as "number" | "unspoken" | "flip" }
        : {}),
      theUnspoken: typeof trifectaRaw.theUnspoken === "string" ? trifectaRaw.theUnspoken : "",
      theFlip: {
        conventional: typeof theFlipRaw.conventional === "string" ? theFlipRaw.conventional : "",
        reality: typeof theFlipRaw.reality === "string" ? theFlipRaw.reality : "",
      },
    },
    firstPull: {
      paragraphs: firstPullParas
        .filter((p): p is string => typeof p === "string" && p.trim() !== "")
        .map((p) => p.trim()),
    },
    worthKnowing: parseWorthKnowing(worthKnowingRaw),
    mainContent: {
      subhead: requireString(mainContent, "subhead", "mainContent"),
      intro: typeof mainContent.intro === "string" ? mainContent.intro : "",
      howTo: {
        title: requireString(howTo, "title", "mainContent.howTo"),
        steps: parseHowToSteps(howToSteps),
      },
      closing: typeof mainContent.closing === "string" ? mainContent.closing : "",
    },
    groundsForThought: typeof obj.groundsForThought === "string" ? obj.groundsForThought : "",
    ancientTruth: {
      verse: requireString(ancient, "verse", "ancientTruth"),
      reference: requireString(ancient, "reference", "ancientTruth"),
      application: requireString(ancient, "application", "ancientTruth"),
    },
    ps: requireString(obj, "ps", "root"),
  };
}

function normalizeVerseRef(raw: string): string {
  // Normalize "Proverbs 21:5 (ESV)" → "proverbs 21:5"
  return raw
    .toLowerCase()
    .replace(/\([a-z]+\)/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

// Permanent ban list — verses that read as dramatic/preachy in a tactical
// advisor newsletter. Mixed-faith audience means the proverbs work as
// wisdom literature but eternal-stakes NT verses are out of place.
const PERMANENT_BAN_VERSES = [
  "Matthew 7:21",
  "Matthew 7:7",
  "John 14:6",
  "John 3:16",
  "Romans 8:28",
  "Romans 10:9",
  "Philippians 4:13",
  "Jeremiah 29:11",
  "Proverbs 3:5-6",
  "Proverbs 3:5",
  "Proverbs 3:6",
  // AI defaults (already covered in prompt but enforced here too)
  "Proverbs 21:5",
  "Proverbs 24:27",
  "Proverbs 16:9",
  "Proverbs 16:3",
  // Grim imagery banned 10-01 after Austin flagged Matt 10:16 "sheep among
  // wolves" on 09-30. Wolves, swords, realm-of-the-dead, judgment don't
  // belong next to a Wednesday-morning advisor newsletter.
  "Matthew 10:16",
  "Ecclesiastes 9:10", // "realm of the dead" line reads grim out of context
  // Over-cycled recently — Prov 27:23 ran 09-07, 09-09, AND 09-28.
  "Proverbs 27:23",
];

function verseConflictsWithRecent(picked: string, recent: string[]): boolean {
  const norm = normalizeVerseRef(picked);
  if (recent.some((r) => normalizeVerseRef(r) === norm)) return true;
  if (PERMANENT_BAN_VERSES.some((r) => normalizeVerseRef(r) === norm)) return true;
  return false;
}

function buildWriterUserPrompt(
  issueDate: string,
  research: ResearchBundle,
  contentType: DailyGrindContentType,
  _recentTopics: string[],
  _recentVerses: string[],
  _bannedVerses: string[],
  _recentConcepts: string[] = [],
): string {
  // Heavy per-issue activation. Voice modules teach Mark's voice broadly in
  // the system prompt; this user prompt PRIMES specific sections with the
  // canonical archive examples so the writer has concrete patterns to imitate
  // instead of defaulting to competent-but-generic financial-analyst prose.
  const sections: string[] = [];

  sections.push(
    `Today is ${issueDate}. Write today's Daily Grind in Mark's voice.\n\nContent type for this issue: ${contentType.toUpperCase()}. The ${contentType} shape still guides the main-article voice and structure, but the newsletter template was refreshed 2026-10-22 and now has FEWER sections — produce only what the new structure needs.`,
  );

  sections.push(
    `# TEMPLATE REFRESH — produce ONLY these fields (2026-10-22)

The reader-facing newsletter structure is now:
1. Headline + preheader
2. Main article (one unified piece — The Number stat + headline + the body as 20-35 SHORT blocks, Mark's shape; see MAIN ARTICLE rules)
3. Sponsor segment (template-injected, you don't write this)
4. How to Practice (title + 3 labeled steps, each a short scene with the exact words in quotes)
5. Shot of Wisdom (verse + reference + application)
6. P.S.

REMOVED SECTIONS — do NOT write them (they are ignored by the template; writing them wastes tokens and provides no value):
- The Unspoken (opening scene with dollar punchline) — gone
- The Flip (conventional vs reality) — gone
- Worth Knowing (3 news items with myTake) — gone
- Grounds for Thought (one italic sentence) — gone

JSON OUTPUT:
- openingTrifecta.theNumber: REQUIRED — produce the stat + description + sourceUrl + sourceName. This is the data anchor shown inline above the headline.
- openingTrifecta.theUnspoken: output empty string "". Not rendered.
- openingTrifecta.theFlip.conventional + reality: output empty strings. Not rendered.
- firstPull.paragraphs: these ARE the main article body now (no separate "First Pull" header). Write it the way Mark does (see MARK'S EDITS item 11): 20-35 SHORT blocks, median 15-20 words, several of them a single sentence or a single quoted line. A 100-word paragraph is wrong. Each array entry is one block; put a one-line section heading (e.g. "Your biggest competitor") as its own entry where the piece turns.
- worthKnowing: output an empty array []. Not rendered.
- mainContent.subhead: REQUIRED — the How to Practice section header.
- mainContent.howTo.title + steps: REQUIRED — 3 steps. Each step body is a short scene with the exact words in quotes: what you say, what they might say back, and what you say to that. Not a principle.
- mainContent.intro + mainContent.closing: output empty strings. Not rendered.
- groundsForThought: output empty string "". Not rendered.
- ancientTruth.verse + reference: REQUIRED — the Shot of Wisdom section (just verse + reference).
- ancientTruth.application: output empty string "". The AI commentary paragraph beneath the verse was removed 2026-10-26 ("no more of that feature"). Template no longer renders it.
- ps: REQUIRED.`,
  );

  sections.push(
    `# RESEARCH BUNDLE\n\nUse these for the main article's data anchor + any cited statistics. The Shot of Wisdom draws on Mark's pattern recognition — no citation needed.\n\n${JSON.stringify(research, null, 2)}`,
  );

  // Main article hook + body — show the writer EXACTLY what production-shipped
  // looks like at this new structure. Reuses firstPullOpener examples since
  // those WERE the opening paragraph pattern.
  sections.push(
    `# MAIN ARTICLE — write at this caliber (positive, value-forward)\n\nThe main article is firstPull.paragraphs. Each paragraph should argue or narrate — not summarize. The reader should finish knowing a specific MOVE they can try that will MAKE them something (dollars, time, closed clients, a hire that pays back).\n\nExample 1 (${CANONICAL_EXAMPLES.firstPullOpener[3]!.theme}):\n"${CANONICAL_EXAMPLES.firstPullOpener[3]!.text}"\n\nExample 2 (${CANONICAL_EXAMPLES.firstPullOpener[2]!.theme}):\n"${CANONICAL_EXAMPLES.firstPullOpener[2]!.text}"\n\nOpen with the UPSIDE the advisor can capture OR a brief scene of an advisor who did it right. Not with "most advisors are failing at X."`,
  );

  // Shot of Wisdom: verse + reference ONLY. Application paragraph was
  // dropped 2026-10-26 per Mark ("no more of that feature"). The writer
  // should still produce a strong verse pick, but ancientTruth.application
  // should be output as empty string — the template no longer renders it.
  sections.push(
    `# SHOT OF WISDOM — verse + reference only\n\nPick a Bible verse (ESV/NIV) that connects loosely to the issue's theme. Set:\n- ancientTruth.verse: the quoted text\n- ancientTruth.reference: "Book Chapter:Verse (Translation)" (e.g. "Proverbs 21:5 (ESV)")\n- ancientTruth.application: "" (empty string — the AI commentary paragraph was removed 2026-10-26)\n\nDo NOT write an application paragraph. The verse stands on its own.`,
  );

  // Closing landings + P.S. format
  sections.push(
    `# CLOSING LANDINGS — Main Content closing must land somewhere NEW\n\nReal closes from the archive (notice: zero hedging, no softening, no apology, lands a position):\n${CANONICAL_EXAMPLES.closingLandings.map((c) => `- "${c}"`).join("\n")}\n\nThe Closing must NOT restate The Number. Land somewhere new — a directive, a fresh framing, a twist.`,
  );

  // Value-forward framing bias — added 2026-10-21 after Mark feedback
  // ("preview email is too negative... the ai is pushing for negative
  // because its 'captivating' but that not what we want"). Default LLM
  // instinct toward problem-identification headlines pushes this
  // audience away. Readers already open at 30%+; they want to learn.
  sections.push(
    `# BODY VOICE — SCENE-FIRST, NOT CLASSIFYING-THE-READER (Round 8, added 2026-10-30 per Mark)

The headline-side rounds (4-7) stopped the negative hooks and prize-shape repetition. But the BODY still reads defensive because of ONE recurring opening pattern:

  "Most advisors treat X like Y. The advisors who do Z capture $N."
  "Most firms handle X casually. The firms that systematize X capture $N."
  "The majority of advisors do X. The minority who do Y pocket $N."

That shape IMPLICITLY casts the reader into the "casual / majority / doing-it-wrong" class before pivoting. Even when the headline is prize-framed, the first body paragraph makes the reader feel judged. Mark's feedback 2026-10-30: "its still kinda negative in voice."

HARD BAN for firstPull.paragraphs[0] (the opening paragraph):
- Do NOT open with "Most advisors / most firms / the majority / N% of advisors / typical advisors ..." as a classifying statement about the reader's peer group.
- Do NOT open with the implicit "casuals vs. systematized" dichotomy.
- Do NOT open with "Here's what [the typical / average / common] advisor does..." phrasing.

INSTEAD, open with ONE of:
- **Scene-anchored**: One specific advisor (named or anonymized), one specific moment, one specific action. "Sarah walked out of the discovery call having said five words and closed the biggest household of her year." / "The call was Thursday afternoon. The portfolio hit the inbox Monday morning. By Friday the client had already written the check."
- **Direct second-person instruction**: Address the reader with the move. "Pick one $2M+ household whose last review ran under 45 minutes. That's your prize for the next ninety days."
- **A concrete data point as entry**: Lead with the specific number that justifies the whole issue. "Charles Schwab's 2026 study put the figure at 68%. That's the share of business owners who keep sale proceeds in cash for 11+ months. For a $2M liquidity event, that's $140,000-$280,000 in foregone returns per client."
- **A specific question** (if the content type allows): "What would you charge if the first prospect call Monday had already signed a $6,500 planning engagement?"

For the whole body, every paragraph should EITHER narrate (someone did something) OR instruct (you do this) OR argue (here's why X compounds). None of them should classify the reader's peer group as a comparison setup. "Most advisors" is a crutch and we're done with it.

For contentType=story specifically: the ENTIRE body is one or more scenes. Named advisor (or anonymized), specific moments, actual dialogue if it fits. Minimal data interruptions. The data lives in theNumber block above; the body lives in the scene.

For contentType=tactic: scene-first opening is strongly preferred. If the research only supports an instruction opening, lead with the direct move + the number, not with the comparison.

This rule applies to firstPull.paragraphs AND mainContent.howTo step bodies. A step body that opens "Advisors who track X see Y" is also classifying — rewrite to "You run X on your next client review" or a scene.`,
  );

  sections.push(
    `# POSITIVE AND CAPTIVATING — HARD RULE (Round 7, updated 2026-10-30 after Mark feedback)

Two failure modes to avoid:
- NEGATIVE-HOOK: diagnostic, defensive, blames the reader (banned since Round 4).
- NEUTRAL-DESCRIPTIVE: technically positive but reads like a textbook chapter title (banned since Round 5).

The right mode is CAPTIVATING-POSITIVE: name an UNCLAIMED PRIZE the reader already owns, quantify it so the reader can project it onto their own book, and give it the sense that the thing is already waiting — the reader just hasn't captured it yet. "Something to unlock" beats "something to earn" because the reader already owns it.

HEADLINE QUALITY TESTS — your proposed headline must pass at least ONE:
1. Names a DOLLAR AMOUNT, MULTIPLE, PERCENTAGE, or TIMELINE the reader can project onto their own book.
2. Implies the thing is ALREADY the reader's but not yet captured (unclaimed-waiting framing).
3. Names a specific WIN someone like the reader captured (case-study framing).
4. Starts with a MECHANISM-WHY the reader will want to understand.

NO SPECIFIC EXAMPLES. We intentionally do NOT give example headlines here, because when we did, the writer collapsed onto that exact SHAPE and produced three consecutive "$X-$Y per client" headlines in a row across different topics (10-23, 10-28, 10-30). Instead:
- Read the quality tests above and the headline-shape rotation list below.
- Write a headline whose SHAPE differs from the last three issues' headlines.

HEADLINE-SHAPE ROTATION — Round-7 structural rule:
The system classifies each headline into one of ~8 abstract SHAPES (per-client-prize-range, prize-waiting, quantified-distance, captured-win, time-to-payoff, mechanism-why, unlock, instructional). If this issue's headline uses the same SHAPE as any of the last three issues, the whole headline gets rejected and rewritten. See the "RECENT HEADLINE SHAPES — DO NOT REPEAT" section of this prompt (provided below if any recent headlines were loaded) for which shapes are off-limits for THIS issue. If none are listed, you're free. If some are listed, use one of the shapes NOT on that list.

The shapes are UNDERDETERMINED by language — a headline that quantifies the prize but reads as "per client $X-$Y" is a per-client-prize-range even if the verb or topic differs. Pay attention to the inbox-level pattern, not the words. Two headlines with the same reader-personal + range-of-dollars + per-client structure are the same shape even if one is about tax and one is about insurance.

BANNED (unchanged from Round 6): "X isn't Y, it's Z", "Your X is broken/dead/wrong", "What X doesn't see", "The X you're missing/losing", "The gap between X and Y", "Stop/Quit/Don't X", "Why your X is wrong", "Money left on the table".

ESCAPE VALVE — when the research honestly can't support a quantified prize for this topic, DO NOT FABRICATE a number. Fall back to a mechanism-tease OR captured-win OR time-to-payoff shape that still names a specific reader-owned win without a per-client-$ structure. Fabricated numbers destroy trust faster than a different headline shape.

- Main article (firstPull.paragraphs): open with the UPSIDE the advisor can capture, OR a brief scene of an advisor who captured it, not a diagnostic of what everyone's doing wrong. The upside must appear in the FIRST paragraph with a concrete number if the research supports one.
- How to Practice (mainContent.howTo): 3 labeled steps the advisor can execute Monday. Each step is a short scene with the exact words in quotes: what you say, what the prospect might say back, what you say to that.
- Shot of Wisdom (ancientTruth): verse + reference only — output ancientTruth.application as empty string.

If the research bundle only surfaces threats/problems, PICK A DIFFERENT ANGLE on that research: what's the upside hidden in it? What's the move an advisor who sees this clearly would make? That's the issue to write.`,
  );

  // The activation reminder — rewritten 2026-10-22 to match the new
  // 5-section structure. Writer should NOT be checking Unspoken / Flip /
  // Worth Knowing / Grounds for Thought boxes anymore.
  sections.push(
    `# BEFORE YOU RETURN — voice activation checklist (new structure, 2026-10-22)

0. theMove is filled: verb starts with a CREATING verb (Add/Carve/Call/Launch/Charge/Switch/Price/Pitch/Hire/Separate/Open/Lead/Shift/Build/Ship/Introduce/Run/Schedule/Write/Post/Record/Send/Offer/Propose — NOT stop/quit/avoid/fix/document/audit/protect/prevent/address/catch), gain names a concrete outcome (dollars/revenue/closes/clients/hires/retention lift/multiple/book/deals/openings/referrals/upgrade/wins/repositioning/growth/prospects/meetings/M&A/pipeline/conversion/yield/AUM/payback), sentence contains no rut words (gap/hole/exposure/leakage/uninsured/silent/missing/lost/broken/hidden cost/trap/liability/catches you/"stop doing"/"the biggest mistake"/red flag). If this fails, the whole draft gets rejected and regenerated — fix it NOW.
1. The Number stat has a verified sourceUrl + descriptive one-liner. (Shown inline above the headline.)
2. HEADLINE is value-forward AND EXPRESSES theMove.sentence (compressed) — no deflating, no "your X is broken", no "the X you're missing". It names an upside or an instruction.
3. Main article (firstPull.paragraphs) opens with narrative/argument/upside, not a stat dump or a diagnosis of what everyone's doing wrong. The whole article argues toward the MOVE named in theMove.
4. Each paragraph of the main article adds a NEW angle — no single theme word repeats across 3+ paragraphs.
5. At least 3 sentences in the article run under 8 words for rhythm.
6. mainContent.subhead states the email's insight in 5-10 ordinary words a reader could say out loud (e.g. "Find What They Need from What They Want"). Not a stat, not a diagnosis, not a branded protocol name — Mark rejected all three of those on 2026-11-09.
7. mainContent.howTo has 3 labeled steps the reader can execute Monday, each written as dialogue with the exact words in quotes, not a principle.
8. Shot of Wisdom (ancientTruth) uses a concrete metaphor — not "as believers" or "trust in His plan".
9. P.S. is a specific, upside-oriented question that invites a real reply.
10. Removed-section fields (theUnspoken, theFlip.conventional/reality, worthKnowing, mainContent.intro, mainContent.closing, groundsForThought, ancientTruth.application) are output as empty strings or empty arrays — do NOT write real content for them. They are not rendered.

Return the JSON object specified in the system prompt. No preamble, no fences.`,
  );

  return sections.join("\n\n");
}

const HAIKU_MODEL = "claude-haiku-4-5-20251001";
const VERSE_SWAP_MAX_TOKENS = 800;
const HEADLINE_REWRITE_MAX_TOKENS = 300;
const CONTENT_TYPE_PICKER_MAX_TOKENS = 200;
const VOICE_REVIEW_MAX_TOKENS = 500;

/**
 * Topic Proposer — uses the spec'd prompt from apps/pipeline/.../topic_proposer.ts.
 *
 * Runs BEFORE research so the topic decision drives research, not the
 * reverse. Outputs: contentType + topic + angle + framework references +
 * rationale. Replaces the previous pickContentType which only picked the
 * type after-the-fact based on whatever research came back.
 */
async function runTopicProposer(
  client: Anthropic,
  issueDate: string,
  recentHeadlines: string[],
  blockedConcepts: string[],
  recentIssueSummaries: Array<{
    publishedAt: string;
    contentType: string;
    topic: string;
    cluster?: string;
    mainAngle?: string;
    keyTakes?: string[];
    scenesUsed?: string;
    frameworksApplied?: string[];
    freshAfter?: string;
  }> = [],
  formatStyle?: FormatStyle,
  chronicleDue?: boolean,
  contentTypeOverride?: DailyGrindContentType,
  rebrand?: keyof typeof REBRAND_CONTEXTS,
  topicHint?: string,
): Promise<{
  contentType: DailyGrindContentType;
  topic: string;
  angle: string;
  frameworkReferences: string[];
  rationale: string;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
}> {
  // Build RecentIssue list. Prefer structured summaries when available
  // (carries cluster/angle/keyTakes/scenes/frameworks) — fall back to
  // headline-only for older issues that pre-date the issue_summary block.
  const summaryByTopic = new Map(recentIssueSummaries.map((s) => [s.topic, s]));
  const recentIssues = recentHeadlines.slice(0, 30).map((h) => {
    const summary = summaryByTopic.get(h);
    if (summary) {
      return {
        publishedAt: summary.publishedAt,
        contentType: summary.contentType,
        topic: summary.topic,
        ...(summary.cluster ? { cluster: summary.cluster } : {}),
        ...(summary.mainAngle ? { mainAngle: summary.mainAngle } : {}),
        ...(summary.keyTakes ? { keyTakes: summary.keyTakes } : {}),
        ...(summary.scenesUsed ? { scenesUsed: summary.scenesUsed } : {}),
        ...(summary.frameworksApplied ? { frameworksApplied: summary.frameworksApplied } : {}),
        ...(summary.freshAfter ? { freshAfter: summary.freshAfter } : {}),
      };
    }
    return {
      publishedAt: new Date().toISOString(),
      contentType: "unknown",
      topic: h,
    };
  });

  const basePrompt = buildTopicProposerPrompt({
    brandId: "castor_abbott",
    edition: "weekday",
    issueDate,
    recentIssues,
    blockedConcepts,
    ...(chronicleDue ? { chronicleDue: true } : {}),
    ...(contentTypeOverride ? { contentTypeOverride } : {}),
    ...(topicHint ? { topicHint } : {}),
  });
  // Rebrand override — prepend BEFORE the rest of the proposer prompt so
  // it's the first thing the model reads. Supersedes any "advisor newsletter"
  // framing downstream.
  const userPrompt = buildRebrandOverrideBlock(rebrand) + basePrompt;

  // Day-of-week affinity per the spec content_pipeline.spec.md:
  // Mon=Tactic, Tue=Take, Wed=Tactic, Thu=Story or Special, Fri=Tactic+Digital Grind.
  // The proposer prompt sees this as a calendar hint to bias selection.
  const issueDow = new Date(issueDate + "T12:00:00Z").getUTCDay();
  const dowHints: Record<number, string> = {
    1: "Mondays favor Tactic (specific implementable move)",
    2: "Tuesdays favor Take (contrarian position)",
    3: "Wednesdays favor Tactic (different angle than Monday)",
    4: "Thursdays alternate Story (narrative) or Special (technical deep-dive)",
    5: "Fridays favor Tactic plus a Digital Grind angle",
  };
  const dowHint = dowHints[issueDow];
  // Format-style guidance — the format is locked BEFORE the proposer runs, so
  // the proposer must pick a topic the writer can actually shape into that
  // form. A procedural compliance audit cannot be told as a 2-beat story; a
  // narrative advisor-scene cannot become a one-line checklist.
  const formatHints: Record<FormatStyle, { topicGuidance: string; preferredContentTypes: string[] }> = {
    deep_dive: {
      topicGuidance: `Pick a topic with ONE central mechanism worth taking 4-6 sentences to explain. Good fit: a single under-appreciated dynamic (e.g. "how AUM-tied fees distort COI behavior"). Bad fit: a checklist topic with 8 unrelated items.`,
      preferredContentTypes: ["special", "take", "story"],
    },
    quick_hits: {
      topicGuidance: `Pick a topic that naturally breaks into 6-8 short, scannable items. Good fit: red-flag lists, warning signs, audit checklists, things-to-remove. Bad fit: one complex argument or a single narrative.`,
      preferredContentTypes: ["tactic", "special"],
    },
    contrarian: {
      topicGuidance: `Pick a topic where there's a clear "what everyone does" the issue can dismantle. Good fit: industry-default behaviors (scripted referral asks, "stay the course" speeches, COI lunches). Bad fit: technical procedures with no popular convention to overturn.`,
      preferredContentTypes: ["take", "rant"],
    },
    story: {
      topicGuidance: `Pick a topic that can be TOLD AS A SINGLE ADVISOR SCENE with a specific moment — a phone call, a meeting, a discovery, a decision an advisor made. The topic must have a HUMAN at its center, not a procedure. Bad fit (do NOT pick these): regulatory/compliance audits, agreement reviews, technical procedures, multi-item checklists — those have no scene to drop the reader into.`,
      preferredContentTypes: ["story", "take"],
    },
    data: {
      topicGuidance: `Pick a topic where research gives you multiple concrete figures. Good fit: industry studies, percentages, dollar gaps, time studies. Bad fit: voice/positioning topics where numbers don't naturally appear.`,
      preferredContentTypes: ["tactic", "special"],
    },
  };
  const fsHint = formatStyle ? formatHints[formatStyle] : undefined;
  // Format style OVERRIDES Day-of-Week affinity when they conflict — a locked
  // format=story on a Monday should NOT produce a Tactic just because DOW says
  // Mondays favor Tactic. The format determines the shape; the content type
  // must be compatible with the shape.
  const formatSection = fsHint
    ? `\n\n## Format Style (LOCKED — this OVERRIDES the Day-of-Week affinity above)\n${fsHint.topicGuidance}\n\n**Preferred contentType for this format:** ${fsHint.preferredContentTypes.join(" or ")}. Even if Day-of-Week affinity above recommends a different contentType, prefer one of these — picking a contentType that fights the format produces a confused issue.`
    : "";
  const fullPrompt = [
    userPrompt,
    dowHint ? `\n\n## Day-of-Week Affinity (general bias — overridden by Format Style below when they conflict)\n${dowHint}` : "",
    formatSection,
  ].join("");

  const start = Date.now();
  const response = await client.messages.create({
    model: HAIKU_MODEL,
    max_tokens: 600,
    temperature: 0.4,
    messages: [{ role: "user", content: fullPrompt }],
  });
  const latencyMs = Date.now() - start;
  const block = response.content[0];
  if (!block || block.type !== "text") {
    throw new Error("topic_proposer: missing text block");
  }

  let parsed: Record<string, unknown> | undefined;
  try {
    const json = extractJsonObject(block.text);
    parsed = JSON.parse(json) as Record<string, unknown>;
  } catch {
    // fallback handled below
  }

  // Round 9 (2026-10-30) — domain-rotation gate. Mark feedback: "there are
  // like 16 topics there shouldnt be this much overlap... this is dumb."
  // The 16-domain rotation rule lived in the proposer PROMPT since 10-16
  // but had no code-level enforcement. In 6 recent DGs (10-19 → 11-02),
  // domain 11 (Succession/M&A/buy-sell) fired three times (10-26, 10-30,
  // 11-02). This block classifies the proposal's domain, cross-references
  // the last 5 shipped topics, and triggers a re-roll if the domain
  // matches any of them. Same pattern as the headline shape classifier
  // from Round 7 — LLMs can't be trusted to self-enforce rotation.
  function classifyTopicDomain(text: string): number {
    const t = text.toLowerCase();
    // Order matters — more specific domains checked first. A topic that
    // reads like both tax AND succession (e.g. "GRAT for pre-sale estate
    // planning") should classify as the more specific one. Succession/M&A
    // wins when business owner / exit / liquidity event / earnout / sale
    // proceeds / aggregator / valuation are explicit.
    if (/\b(business\s+owner|post[-\s]?sale|pre[-\s]?sale|liquidity\s+event|exit|earnout|m&a|succession|buy[-\s]?sell|aggregator|sale\s+proceeds|valuation\s+multiple|exit\s+multiple|11\.6x|business\s+sale|post[-\s]?liquidity|sold\s+the\s+business|business\s+closed)/i.test(t)) return 11;
    if (/\b(roth\s+conversion|tax[-\s]?loss\s+harvest|qcd|donor[-\s]?advised|tax\s+calendar|state\s+residency|rmd|bunch\s+(ing|ed)?\s+charitable|tax[-\s]?gain\s+harvest|section\s+7520|hurdle\s+rate|tax\s+bracket|charitable\s+giving)/i.test(t)) return 3;
    if (/\b(slat|grat|dynasty\s+trust|generation[-\s]?skipping|step[-\s]?up\s+basis|crt|crummey|ilit|beneficiary\s+design|transfer\s+mechanic|estate\s+planning|estate\s+attorney|qsbs)/i.test(t)) return 4;
    if (/\b(whole\s+life|ltc|long[-\s]?term\s+care|disability\s+insurance|annuit(y|ies)|spia|dia|qlac|premium\s+financing|life\s+insurance|insurance\s+audit|insurance\s+strategy|disability\s+stress[-\s]?test)/i.test(t)) return 5;
    if (/\b(sec\s+exam|finra|reg\s+bi|dol\s+fiduciary|custody\s+rule|marketing\s+rule|wsp|audit\s+trail|compliance\s+documentation|supervisory|principal\s+review)/i.test(t)) return 9;
    if (/\b(aum\s+vs|flat[-\s]?fee|planning[-\s]?only\s+fee|retainer|fee\s+model|fee\s+compression|planning\s+fee|charge\s+for\s+planning)/i.test(t)) return 10;
    if (/\b(crm|planning\s+software|right\s?capital|emoney|moneyguide|ai\s+tool|outsourced\s+cio|workflow\s+automation|tech\s+stack)/i.test(t)) return 7;
    if (/\b(seo|podcast|speaking|linkedin|email\s+list|content\s+marketing|pr\s+(for|strategy)|growth\s+channel|audience\s+building|list[-\s]?building|referral\s+mechanic|coi\s+strategy|centers\s+of\s+influence)/i.test(t)) return 8;
    if (/\b(portfolio\s+construction|factor\s+investing|direct\s+indexing|alternatives|rebalanc|asset\s+allocation|concentrated\s+position|cash\s+deployment|deploy.*cash|sitting\s+cash|post[-\s]?sale\s+(portfolio|protocol|deployment))/i.test(t)) return 2;
    if (/\b(behavioral\s+finance|loss\s+aversion|present\s+bias|client\s+psychology|narrative\s+identity|anchoring|regret\s+aversion|paralysis)/i.test(t)) return 6;
    if (/\b(next[-\s]?gen|wealth\s+transfer|adult\s+children|educating\s+heirs|inheritance\s+timing)/i.test(t)) return 12;
    if (/\b(rate\s+expectation|duration|credit\s+spread|currency|geopolitical|macro|federal\s+reserve|fed|yield\s+curve|cycle)/i.test(t)) return 13;
    if (/\b(hiring\s+associate|operations\s+hire|partner\s+equity|physician\s+model|firm\s+building|founder\s+bottleneck|team\s+build|culture)/i.test(t)) return 14;
    if (/\b(contrarian\s+(stance|position)|fiduciary\s+ethic|industry\s+default|standing\s+against)/i.test(t)) return 15;
    if (/\b(client\s+retention|attrition|engagement|disengag|silent\s+client|clients\s+(left|leaving|stopped)|retention\s+lift)/i.test(t)) return 1;
    if (/\b(touchpoint|annual\s+review|service\s+tier|service\s+model|client\s+experience|discovery\s+call)/i.test(t)) return 16;
    return 0; // unclassified
  }
  // Round-9c (2026-11-02): cluster → domain lookup. When an issue_summary is
  // present it carries a reliable categorical `cluster` label — much more
  // trustworthy than regex-matching mainAngle prose. Added after 11-02
  // insurance repeat: 10-23 had NO summary, 10-28 had cluster="tax-scenarios"
  // but mainAngle regex didn't catch it. Direct cluster mapping fixes both.
  const CLUSTER_TO_DOMAIN: Record<string, number> = {
    "client-retention": 1, "client-attrition": 1, "attrition-and-silence": 1,
    "client-communication": 1,
    "investment-management": 2, "portfolio-construction": 2, "post-sale-portfolio": 2,
    "tax-scenarios": 3, "tax-strategy": 3, "tax-planning": 3, "tax-coordination": 3,
    "estate-planning": 4, "transfer-mechanics": 4, "estate-tax": 4, "basis-reset": 4,
    "insurance-coverage": 5, "insurance-coverage-defense": 5, "insurance-audit": 5,
    "insurance-strategy": 5, "life-insurance": 5, "disability-insurance": 5,
    "behavioral-finance": 6, "client-psychology": 6, "paralysis-and-permission": 6,
    "operations-tech-stack": 7, "operations-and-tech": 7, "crm-and-workflow": 7,
    "growth-marketing": 8, "growth-and-marketing": 8, "referral-mechanics": 8,
    "compliance-documentation": 9, "compliance-supervision": 9, "compliance": 9,
    "regulatory": 9,
    "fee-models": 10, "fee-and-pricing": 10, "pricing-structure": 10,
    "planning-fee-separation": 10,
    "m-and-a-valuation": 11, "succession-and-ma": 11, "post-sale-protocol": 11,
    "liquidity-event": 11, "post-liquidity": 11, "exit-planning": 11, "business-sale": 11,
    "succession": 11,
    "next-gen-transfer": 12, "wealth-transfer": 12,
    "macro-markets": 13, "macro-and-markets": 13,
    "firm-building": 14, "team-and-scaling": 14, "firm-structure": 14,
    "fiduciary-ethics": 15, "fiduciary-stance": 15,
    "client-experience": 16, "service-model": 16, "touchpoints": 16,
  };

  function classifyFromCluster(cluster: string | undefined): number {
    if (!cluster) return 0;
    const normalized = cluster.toLowerCase().trim();
    return CLUSTER_TO_DOMAIN[normalized] ?? 0;
  }

  const DOMAIN_LABEL: Record<number, string> = {
    1: "Client retention / attrition / engagement",
    2: "Investment management",
    3: "Tax strategy",
    4: "Estate planning",
    5: "Insurance",
    6: "Behavioral finance / client psychology",
    7: "Operations / tech stack",
    8: "Growth / marketing",
    9: "Compliance / regulatory",
    10: "Fee models / pricing",
    11: "Succession / M&A / buy-sell / post-sale",
    12: "Next-gen / wealth transfer",
    13: "Macro / markets / cycles",
    14: "Firm building / team",
    15: "Fiduciary ethics / stance",
    16: "Client experience / service model",
  };

  // Deterministic post-check: catch when the proposer stays in the
  // client-attrition / silence / engagement rut even though the prompt
  // tells it to rotate domains. Scans the proposed topic + angle for
  // "rut words" and if the last 3 issues also contain them, re-rolls
  // the proposer with a hard "do NOT propose this domain" instruction.
  // Added 10-16 after 11 consecutive DGs all converged on this one theme.
  const RUT_WORDS = [
    // Legacy attrition/silence rut (added 10-16)
    "silent", "silence", "quiet", "stopped", "left", "leaving", "lose", "lost",
    "missing", "gone", "drift", "drifted", "disengag", "engag", "retention",
    "attrition", "churn", "ghost", "ghosting", "showing up", "show up",
    "already left", "didn't show", "didnt show", "unseen", "ignored",
    "forgotten", "stayed quiet", "went dark", "went silent",
    // Negative-framing expansion added 2026-10-21 after Mark feedback that
    // the whole newsletter leans too negative. Catches compliance-threat,
    // exposure, liability, and "the X that catches you" framings even when
    // the specific regex headline-ban in HEADLINE_BAN_PATTERNS misses them.
    "proves you knew", "proves you", "the trap", "the liability",
    "the case against", "becomes evidence", "negligence", "exposure",
    "catches you", "catches up", "haunts you", "comes back", "backfires",
    "the hidden cost", "hidden price", "true cost", "actual cost",
    "the gap between", "the problem with", "why your", "where you fail",
    "doesn't work", "doesnt work", "won't work", "wont work",
    "stop doing", "quit doing", "the biggest mistake", "biggest mistake",
    "what you're doing wrong", "what youre doing wrong",
    "the thing that's killing", "whats killing", "what's killing",
    "red flag", "warning sign", "the signs you", "signs that",
    "capacity ceiling", "burnout", "overloaded", "stuck",
    "isn't 150", "isn't working", "aren't working", "arent working",
    // Round 4 expansion added 2026-10-26 after "Three gaps sitting in your
    // book right now" (insurance coverage gaps, defensively framed) slipped
    // the existing bans. "gap"/"gaps" standalone, "sitting in your book",
    // insurance-coverage-defense vocabulary.
    "gaps", "the gaps", "three gaps", "two gaps", "four gaps",
    "hole in your", "holes in your", "weak spots", "blind spot",
    "sitting in your", "sitting in a drawer", "waiting to blow",
    "uninsured", "underinsured", "exposure", "leakage", "unprotected",
    "coverage gap", "protection gap", "liability gap",
    "losses sitting", "money left on the table", "leaving money",
    "walking away from", "giving away",
    "estate tax leakage", "tax leakage",
  ];
  function hasRutWord(text: string): boolean {
    const low = text.toLowerCase();
    return RUT_WORDS.some((w) => low.includes(w));
  }
  // Clusters hard-banned during the positive-framing window (added
  // 2026-10-23). These clusters produce defensive/threat content no
  // matter how the headline is phrased ("Document the gap before the
  // claim arrives" — positive verb, defensive topic → still rejected).
  // Reinstate when positive window closes.
  const POSITIVE_WINDOW_BANNED_CLUSTERS = new Set([
    "compliance-documentation",
    "compliance-supervision",
    "client-communication",
    "team-and-scaling",
    // Added 2026-10-26 after "Three gaps sitting in your book right now"
    // (insurance-coverage-defense framing) slipped the earlier ban set.
    "insurance-coverage-defense",
  ]);
  const proposalText = `${typeof parsed?.topic === "string" ? parsed.topic : ""} ${typeof parsed?.angle === "string" ? parsed.angle : ""}`;
  const recent3 = recentIssues.slice(0, 3).map((r) => r.topic).join(" | ");
  const proposalInRut = hasRutWord(proposalText);
  const recentInRut = hasRutWord(recent3);
  const detectedCluster = detectClusterFromString(proposalText);
  const proposalInBannedCluster = detectedCluster != null && POSITIVE_WINDOW_BANNED_CLUSTERS.has(detectedCluster);
  // Round-9 domain-rotation gate: classify proposed domain + last 5 shipped
  // topics, trigger re-roll if the proposed domain matches any of the last 5.
  //
  // Round-9b fix (2026-11-02): originally used `recentIssues[i].topic` which
  // was almost always just the HEADLINE (the summaryByTopic.get(h) lookup
  // above fails because summary.topic != headline). Headlines don't contain
  // the classifier's regex triggers — "The 18-month window worth $40K-$180K
  // per exit" (clearly tax+succession) classifies as 0 because the specific
  // "liquidity event" / "basis reset" / "roth conversion" / etc. terms aren't
  // in the headline. So EVERY recent domain was 0, which meant NO proposals
  // ever triggered the re-roll. Round-9 was a no-op for 3 days.
  //
  // Use `recentIssueSummaries` directly — those have `mainAngle` + `keyTakes`
  // populated by the issue_summary stage, which captures the actual topical
  // content, not inbox-optimized headlines.
  const proposalDomain = classifyTopicDomain(proposalText);
  const classifierText = (s: typeof recentIssueSummaries[number]): string =>
    [s.topic, s.mainAngle, (s.keyTakes ?? []).join(" "), s.cluster].filter(Boolean).join(" ");
  // Prefer cluster-based classification when present (categorical, reliable).
  // Fall back to text regex when cluster is unmapped or missing.
  const recentDomains = recentIssueSummaries.slice(0, 5).map((s) => {
    const clusterDomain = classifyFromCluster(s.cluster);
    const domain = clusterDomain !== 0 ? clusterDomain : classifyTopicDomain(classifierText(s));
    return { topic: s.topic, domain };
  });
  const domainRepeat = proposalDomain !== 0
    ? recentDomains.find((r) => r.domain === proposalDomain)
    : undefined;
  const proposalInRecentDomain = Boolean(domainRepeat);

  if ((proposalInRut || proposalInBannedCluster || proposalInRecentDomain) && !contentTypeOverride) {
    console.warn("topic_proposer.reroll_triggered", {
      proposalTopic: parsed?.topic,
      proposalInRut,
      proposalInBannedCluster,
      proposalInRecentDomain,
      proposalDomain,
      proposalDomainLabel: DOMAIN_LABEL[proposalDomain] ?? "(unclassified)",
      recentDomains: recentDomains.map((r) => ({ topic: r.topic, domain: r.domain, label: DOMAIN_LABEL[r.domain] ?? "(unclassified)" })),
      detectedCluster,
      recent3: recent3.slice(0, 200),
    });
    const forbiddenDomains = Array.from(new Set(recentDomains.map((r) => r.domain).filter((d) => d !== 0)));
    const forbiddenDomainText = forbiddenDomains.length > 0
      ? forbiddenDomains.map((n) => `${n}=${DOMAIN_LABEL[n]}`).join(", ")
      : "(none classified)";
    const allowedDomainText = Array.from({ length: 16 }, (_, i) => i + 1)
      .filter((n) => !forbiddenDomains.includes(n))
      .map((n) => `${n}=${DOMAIN_LABEL[n]}`)
      .join(", ");
    const rejectReason = proposalInRecentDomain
      ? `That topic is in domain ${proposalDomain} (${DOMAIN_LABEL[proposalDomain]}) — the SAME domain as recent issue "${domainRepeat!.topic}". The 16-domain rotation rule is HARD: no domain can repeat within 5 issues. Forbidden domains for this re-roll (last 5 shipped): ${forbiddenDomainText}.`
      : proposalInBannedCluster
        ? `That topic is in the HARD-BANNED "${detectedCluster}" cluster during the current positive-framing window.`
        : `That topic is in the client-attrition / silence / engagement DOMAIN — the SAME domain as recent issues.`;
    const rerollPrompt = `${fullPrompt}

## ⛔ RE-ROLL REQUIRED — your previous proposal was in the rut

Your previous proposal was: "${parsed?.topic ?? ""}" (${parsed?.angle ?? ""}).

${rejectReason} The last 5 topics were: ${recentDomains.map((r) => `"${r.topic}" (domain ${r.domain}=${DOMAIN_LABEL[r.domain] ?? "unclassified"})`).join("; ")}.

Propose a DIFFERENT topic from a DIFFERENT DOMAIN.

HARD FORBIDDEN DOMAINS for this re-roll (used in last 5 shipped issues — DO NOT propose anything here): ${forbiddenDomainText}

ALLOWED DOMAINS (pick from one of these): ${allowedDomainText}

If NONE of the allowed domains fit the research well, re-roll with a different angle inside an allowed domain rather than returning to a forbidden one. Returning to a forbidden domain will trigger ANOTHER re-roll.

Also use a DIFFERENT framing than problem-identification. Try: opportunity, celebration, observation, instruction, or contrarian.

Return the SAME JSON schema as before.`;
    const rerollResponse = await client.messages.create({
      model: HAIKU_MODEL,
      max_tokens: 600,
      temperature: 0.5,
      messages: [{ role: "user", content: rerollPrompt }],
    });
    const rerollBlock = rerollResponse.content[0];
    if (rerollBlock && rerollBlock.type === "text") {
      try {
        const json = extractJsonObject(rerollBlock.text);
        const reparsed = JSON.parse(json) as Record<string, unknown>;
        const reparsedText = `${typeof reparsed?.topic === "string" ? reparsed.topic : ""} ${typeof reparsed?.angle === "string" ? reparsed.angle : ""}`;
        const reparsedCluster = detectClusterFromString(reparsedText);
        const reparsedBanned = reparsedCluster != null && POSITIVE_WINDOW_BANNED_CLUSTERS.has(reparsedCluster);
        const reparsedDomain = classifyTopicDomain(reparsedText);
        const reparsedDomainRepeat = reparsedDomain !== 0 && recentDomains.find((r) => r.domain === reparsedDomain);
        if (!hasRutWord(reparsedText) && !reparsedBanned && !reparsedDomainRepeat) {
          parsed = reparsed;
          console.info("topic_proposer.reroll_success", {
            newTopic: reparsed?.topic,
            newCluster: reparsedCluster,
            newDomain: reparsedDomain,
            newDomainLabel: DOMAIN_LABEL[reparsedDomain] ?? "(unclassified)",
          });
        } else {
          console.warn("topic_proposer.reroll_still_blocked_keeping_original", {
            rerollTopic: reparsed?.topic,
            rerollCluster: reparsedCluster,
            rerollDomain: reparsedDomain,
            rerollDomainLabel: DOMAIN_LABEL[reparsedDomain] ?? "(unclassified)",
            rerollInRut: hasRutWord(reparsedText),
            rerollInBannedCluster: reparsedBanned,
            rerollInRecentDomain: Boolean(reparsedDomainRepeat),
          });
        }
      } catch (err) {
        console.warn("topic_proposer.rut_reroll_parse_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  const validTypes: DailyGrindContentType[] = ["tactic", "take", "story", "rant", "special", "chronicle"];
  const raw = typeof parsed?.contentType === "string" ? parsed.contentType.toLowerCase() : "take";
  let contentType: DailyGrindContentType = (validTypes.includes(raw as DailyGrindContentType)
    ? raw
    : "take") as DailyGrindContentType;
  // Hard-override enforcement: if the caller locked a contentType, the
  // proposer's output is overwritten to match. The prompt tells the model
  // the lock is non-negotiable, but even if the model defies, we clamp
  // here so downstream stages (writer prompt, writer structure rules,
  // content_type_assigner persist) all see the correct type.
  if (contentTypeOverride && contentType !== contentTypeOverride) {
    console.warn("topic_proposer.content_type_override_enforced", {
      modelReturned: contentType,
      forcedTo: contentTypeOverride,
    });
    contentType = contentTypeOverride;
  }
  const topic = typeof parsed?.topic === "string" ? parsed.topic : "Advisor practice operations";
  const angle = typeof parsed?.angle === "string" ? parsed.angle : "Operational discipline drives outcomes";
  const frameworkReferences = Array.isArray(parsed?.frameworkReferences)
    ? (parsed.frameworkReferences as unknown[]).filter((f): f is string => typeof f === "string")
    : [];
  const rationale = typeof parsed?.rationale === "string" ? parsed.rationale : "fallback default";

  return {
    contentType,
    topic,
    angle,
    frameworkReferences,
    rationale,
    inputTokens: response.usage.input_tokens,
    outputTokens: response.usage.output_tokens,
    latencyMs,
  };
}

/**
 * Post-generation voice review pass. Scans the generated content for
 * hollowness markers Mark flagged in real feedback:
 *  - The Unspoken lacks scene/dollar-anchor (just stats, no story)
 *  - One theme word repeated across 3+ sections (mode-collapse)
 *  - The Closing restates The Number with no new angle
 *  - Sentence rhythm uniform (no short punch lines)
 *
 * Returns a pass/fail + specific defects. If failed, caller runs the
 * rewrite-to-sharpen pass. ~$0.005 per call.
 */

/**
 * Style pass — narrow surface-level polish using the spec'd prompt from
 * apps/pipeline/.../style_pass.ts. Catches em dashes, banned phrases,
 * rhythm issues, hedge softening. Does NOT rewrite for substance.
 *
 * Uses Haiku for cost efficiency. ~$0.01 per call. Runs immediately after
 * the writer phase and before the validators / voice review.
 */
async function runStylePass(
  client: Anthropic,
  content: DailyGrindContent,
  contentType: DailyGrindContentType,
  issueDate: string,
): Promise<{
  content: DailyGrindContent;
  emDashesRemoved: number;
  bannedPhrasesReplaced: string[];
  hedgesRemoved: number;
  summary: string;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
}> {
  const userPrompt = buildStylePassPrompt({
    brandId: "castor_abbott",
    edition: "weekday",
    issueDate,
    draftJson: JSON.stringify(content, null, 2),
    contentType,
  });

  const start = Date.now();
  const response = await client.messages.create({
    model: HAIKU_MODEL,
    max_tokens: 8000,
    temperature: 0.2,
    messages: [{ role: "user", content: userPrompt }],
  });
  const latencyMs = Date.now() - start;
  const block = response.content[0];
  if (!block || block.type !== "text") {
    throw new Error("style_pass: missing text block");
  }

  // Parse the styled draft (same shape as input, plus styleNotes)
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(extractJsonObject(block.text)) as Record<string, unknown>;
  } catch (err) {
    throw new Error(
      `style_pass: failed to parse JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const styleNotes = parsed.styleNotes as Record<string, unknown> | undefined;
  delete parsed.styleNotes; // remove from content payload — we keep stats separately
  const styledContent = parsed as unknown as DailyGrindContent;

  return {
    content: deepStripDashes(styledContent),
    emDashesRemoved: (styleNotes?.emDashesRemoved as number) ?? 0,
    bannedPhrasesReplaced: (styleNotes?.bannedPhrasesReplaced as string[]) ?? [],
    hedgesRemoved: (styleNotes?.hedgesRemoved as number) ?? 0,
    summary: (styleNotes?.summary as string) ?? "no summary",
    inputTokens: response.usage.input_tokens,
    outputTokens: response.usage.output_tokens,
    latencyMs,
  };
}

/**
 * Editor pass — spec'd substantive editorial review. Sonnet-based since
 * the review requires real judgment (framework honesty, earned-line
 * presence, content-type structural beats). ~$0.03 per call.
 *
 * Returns one of four verdicts:
 *  - approve: ship the approvedDraft (editor may have lightly polished)
 *  - approve_with_concerns: ship but flag for human review
 *  - revise: caller runs writer rewrite with revisionRequest
 *  - rewrite_section: caller runs writer section-rewrite with rewriteInstructions
 */
async function runEditorPass(
  client: Anthropic,
  content: DailyGrindContent,
  contentType: DailyGrindContentType,
  issueDate: string,
  iterationNumber: number,
  maxIterations: number,
  reviewContext?: {
    overusedPhrases?: Array<{ phrase: string; count: number }>;
    recentWorthKnowingHeadlines?: Array<{ issueDate: string; headline: string }>;
    recentMainHeadlines?: Array<{ issueDate: string; headline: string }>;
  },
): Promise<{
  verdict: "approve" | "revise" | "rewrite_section" | "approve_with_concerns";
  summary: string;
  specificFlags: Array<{ section: string; issue: string; severity: string; instruction: string }>;
  approvedDraft: DailyGrindContent | null;
  revisionRequest: string | null;
  rewriteSection: string | null;
  rewriteInstructions: string | null;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
}> {
  const userPrompt = buildEditorPassPrompt({
    brandId: "castor_abbott",
    edition: "weekday",
    issueDate,
    contentType,
    styledDraftJson: JSON.stringify(content, null, 2),
    iterationNumber,
    maxIterations,
    ...(reviewContext?.overusedPhrases ? { overusedPhrases: reviewContext.overusedPhrases } : {}),
    ...(reviewContext?.recentWorthKnowingHeadlines ? { recentWorthKnowingHeadlines: reviewContext.recentWorthKnowingHeadlines } : {}),
    ...(reviewContext?.recentMainHeadlines ? { recentMainHeadlines: reviewContext.recentMainHeadlines } : {}),
  });

  const start = Date.now();
  const response = await client.messages.create({
    model: MODEL,
    max_tokens: 8000,
    temperature: 0.3,
    messages: [{ role: "user", content: userPrompt }],
  });
  const latencyMs = Date.now() - start;
  const block = response.content[0];
  if (!block || block.type !== "text") {
    throw new Error("editor_pass: missing text block");
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(extractJsonObject(block.text)) as Record<string, unknown>;
  } catch (err) {
    throw new Error(
      `editor_pass: failed to parse JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const verdictRaw = typeof parsed.verdict === "string" ? parsed.verdict : "approve_with_concerns";
  const validVerdicts = ["approve", "revise", "rewrite_section", "approve_with_concerns"] as const;
  const verdict = (validVerdicts.includes(verdictRaw as (typeof validVerdicts)[number])
    ? verdictRaw
    : "approve_with_concerns") as (typeof validVerdicts)[number];

  const approvedDraft =
    parsed.approvedDraft && typeof parsed.approvedDraft === "object"
      ? (parsed.approvedDraft as DailyGrindContent)
      : null;

  return {
    verdict,
    summary: typeof parsed.summary === "string" ? parsed.summary : "",
    specificFlags: Array.isArray(parsed.specificFlags)
      ? (parsed.specificFlags as Array<{
          section: string;
          issue: string;
          severity: string;
          instruction: string;
        }>)
      : [],
    approvedDraft,
    revisionRequest: typeof parsed.revisionRequest === "string" ? parsed.revisionRequest : null,
    rewriteSection: typeof parsed.rewriteSection === "string" ? parsed.rewriteSection : null,
    rewriteInstructions:
      typeof parsed.rewriteInstructions === "string" ? parsed.rewriteInstructions : null,
    inputTokens: response.usage.input_tokens,
    outputTokens: response.usage.output_tokens,
    latencyMs,
  };
}

/**
 * Persona-driven substantive revision. Unlike runEditorRevision which says
 * "apply ONLY the flagged changes," this one tells the model to make the
 * structural changes needed so that the audience actually loves the piece.
 *
 * Used when score_aggregate returns verdict=fail. The revisionRequest carries
 * specific complaints from the lowest-love personas + benchmark-driven
 * priorities. The model is allowed (and pushed) to change scenes, framings,
 * earned lines, and Unspoken architecture — anything except facts, sources,
 * the verse, and the JSON schema.
 */
async function runPersonaRevision(
  client: Anthropic,
  content: DailyGrindContent,
  revisionRequest: string,
): Promise<{
  content: DailyGrindContent | null;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
}> {
  const userPrompt = `You are substantively revising a Daily Grind draft based on AUDIENCE FEEDBACK from a panel of 10 advisor personas. They did NOT love the current draft. You must change what they did not love.

Preserve EXACTLY:
- All facts, statistics, dollar amounts
- All sourceUrls and source names in worthKnowing
- The ancientTruth verse + reference
- The contentType
- The JSON schema shape

CHANGE freely:
- The Unspoken's scene, character action, and quotable line
- The framing of arguments in firstPull and mainContent
- The earned lines (the quotable, share-worthy positions)
- Closing direction (if it duplicates The Number)
- Section subheads if they read as generic

${revisionRequest}

Original draft:
${JSON.stringify(content, null, 2)}

Return the revised draft as a JSON object with the same schema. No preamble, no fences.`;

  const personaRevisionSystem = `You are rewriting a Daily Grind draft in Mark's voice to address specific audience complaints. The panel of advisors DIDN'T LOVE IT. Your job is to make changes that would change their love rating to YES. Be willing to rewrite scenes, redo earned lines, sharpen positions. Do NOT take the path of least resistance — superficial edits that ship the same draft with new words. If a section is fundamentally broken, REPLACE it.

Mark's voice: direct, contrarian, scene-anchored, specific. No AI vocabulary. No hedges. No em dashes.

Preserve facts, sources, URLs, verse, schema. Everything else is on the table.`;

  const start = Date.now();
  const response = await client.messages.create({
    model: MODEL,
    max_tokens: WRITER_MAX_TOKENS,
    temperature: 0.55,
    system: personaRevisionSystem,
    messages: [{ role: "user", content: userPrompt }],
  });
  const latencyMs = Date.now() - start;
  const block = response.content[0];
  if (!block || block.type !== "text") {
    return {
      content: null,
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      latencyMs,
    };
  }
  try {
    const revised = parseContent(block.text);
    return {
      content: deepStripDashes(revised),
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      latencyMs,
    };
  } catch {
    return {
      content: null,
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      latencyMs,
    };
  }
}

/**
 * If the editor flags revision needed, run a Sonnet rewrite of the full draft
 * with the editor's specific revision instructions. Same shape as voice
 * sharpen but with editor-level feedback (substantive, not surface).
 */
type RevisionVariant = "general" | "anchor_focus" | "tone_focus" | "section_rewrite";

/**
 * Infer the best revision variant to try based on what the editor
 * flagged. Iter 1 of the editor loop always runs "general" — the
 * standard apply-editor-feedback pass. If iter 1 fails and iter 2 is
 * about to run, we DON'T just repeat the same prompt. Instead we
 * inspect the editor's flags for signatures (anchor-phrase counts
 * mentioned, "scolding" wording, repetition) and pick a focused
 * variant whose prompt is purpose-built to attack that failure mode.
 * This is why iter 2 wasn't fixing anchor repetition — same prompt as
 * iter 1 only told the model to "apply the revisions," which it
 * already tried and failed. A phrase-count rewriter needs a
 * phrase-count prompt.
 */
export function pickRevisionVariant(
  revisionRequest: string,
  flags: Array<{ section?: string; issue?: string; instruction?: string }>,
): RevisionVariant {
  const corpus = [revisionRequest, ...flags.map((f) => `${f.issue ?? ""} ${f.instruction ?? ""}`)]
    .join(" ")
    .toLowerCase();
  // Anchor-phrase overuse signals: counts, "appears Nx", "cap at 3",
  // "repetition", "overuse."
  if (
    /\b\d+×|\bappears\s+\d+|\bcap at|\brepetition|\bovertag|\banchor\s+(?:phrase|noun)|\bover ?use/.test(corpus)
  ) {
    return "anchor_focus";
  }
  // Tone signals: scolding, finger-wagging, cliff-close, accusatory.
  if (/scold|finger[- ]wag|accus|cliff[- ]close|preach|hector|stop pretending|the ones who don't/.test(corpus)) {
    return "tone_focus";
  }
  // Section-level rewrite signals.
  if (/rewrite\s+(the\s+)?(section|paragraph|close|opening|first pull|main)/.test(corpus)) {
    return "section_rewrite";
  }
  return "general";
}

function revisionPromptForVariant(
  variant: RevisionVariant,
  content: DailyGrindContent,
  revisionRequest: string,
  flagsText: string,
): { user: string; system: string } {
  const common = `Preserve facts, sources, URLs, the ancientTruth verse, the contentType, and the JSON schema EXACTLY. Return a complete revised draft as a JSON object with the same schema. No preamble, no fences.`;
  const baseSystem = `You are revising a Daily Grind draft in Mark's voice. Mark talks like a sharp colleague who has watched 1000+ advisors fail or succeed. Direct, opinionated, contrarian. Do NOT change facts, source URLs, or the ancientTruth verse. Do NOT add em dashes. Do NOT hedge.`;
  switch (variant) {
    case "anchor_focus":
      return {
        system: `${baseSystem} This pass is SPECIFICALLY targeting anchor-phrase overuse. The prior revision failed to bring high-frequency nouns under the 3-use cap. You are a sentence surgeon, not a rewriter.`,
        user: `A prior editor pass flagged specific anchor phrases that exceed the 3-use cap. Your ONLY job this pass is to cut those counts down.

Editor's note:
${revisionRequest}

Specific flags:
${flagsText}

**Technique**: for each over-used phrase, go through the body paragraph by paragraph. For the first 3 occurrences, keep as-is. For every occurrence after the third, replace with ONE of: (a) a pronoun ("it," "that," "this," "the practice"), (b) a close synonym appropriate to that sentence ("framework," "arrangement," "model," "offer," "setup," "approach," "cadence"), or (c) a partial restatement ("what you promised her you'd do"). Vary — don't use the same substitute twice in a row.

Do NOT rewrite the argument. Do NOT add new paragraphs. Do NOT remove paragraphs. ONLY change nouns and pronouns to bring counts under the cap.

Original draft:
${JSON.stringify(content, null, 2)}

${common}`,
      };
    case "tone_focus":
      return {
        system: `${baseSystem} This pass is SPECIFICALLY targeting scolding/finger-wagging tone. Mark pushes the reader. He does NOT position himself above them.`,
        user: `A prior editor pass flagged scolding or accusatory tone. Your ONLY job this pass is to rewrite those specific moments into observations.

Editor's note:
${revisionRequest}

Specific flags:
${flagsText}

**Technique**: find phrasings like "the ones who don't X keep Y," "stop pretending," "you're still doing X" and rewrite as observations without accusing. Replacements:
- "The ones who don't..." → "The pattern that doesn't scale here is..."
- "Stop pretending it scales" → "At that size, the math stops working."
- "You're still doing X" → "The common move here is X. It made sense when..."
- Cliff-close ("...keep subsidizing the wrong accounts until —") → finish the sentence, name the actual consequence calmly.

Preserve the argument. Change ONLY the moments where the author positions himself above the reader.

Original draft:
${JSON.stringify(content, null, 2)}

${common}`,
      };
    case "section_rewrite":
      return {
        system: `${baseSystem} The prior pass left a specific section too weak or off. Rewrite that section only.`,
        user: `A prior editor pass flagged a specific section for rewrite. Rewrite ONLY that section; leave every other field verbatim.

Editor's note:
${revisionRequest}

Specific flags:
${flagsText}

Original draft:
${JSON.stringify(content, null, 2)}

${common}`,
      };
    case "general":
    default:
      return {
        system: baseSystem,
        user: `Apply the editor's specific revisions.

Editor revision request:
${revisionRequest}

Specific section flags:
${flagsText}

Original draft:
${JSON.stringify(content, null, 2)}

${common}`,
      };
  }
}

async function runEditorRevision(
  client: Anthropic,
  content: DailyGrindContent,
  revisionRequest: string,
  flags: Array<{ section: string; issue: string; instruction: string }>,
  variant: RevisionVariant = "general",
): Promise<{
  content: DailyGrindContent | null;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  variant: RevisionVariant;
}> {
  const flagsText = flags
    .map((f) => `- [${f.section}] ${f.issue} — ${f.instruction}`)
    .join("\n");

  const { user: userPrompt, system: editorRevisionSystem } = revisionPromptForVariant(
    variant,
    content,
    revisionRequest,
    flagsText,
  );

  const start = Date.now();
  const response = await client.messages.create({
    model: MODEL,
    max_tokens: WRITER_MAX_TOKENS,
    temperature: 0.45,
    system: editorRevisionSystem,
    messages: [{ role: "user", content: userPrompt }],
  });
  const latencyMs = Date.now() - start;
  const block = response.content[0];
  if (!block || block.type !== "text") {
    return {
      content: null,
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      latencyMs,
      variant,
    };
  }
  try {
    const revised = parseContent(block.text);
    return {
      content: deepStripDashes(revised),
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      latencyMs,
      variant,
    };
  } catch {
    return {
      content: null,
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      latencyMs,
      variant,
    };
  }
}

/**
 * Fact check — spec'd verification of every factual claim against the
 * original research. Catches cross-contamination, stat mismatches, unsourced
 * claims, anonymization failures. ~$0.03 per call. Sonnet-based since it
 * needs to reason about whether a claim is supported by research.
 */
async function runFactCheck(
  client: Anthropic,
  content: DailyGrindContent,
  research: ResearchBundle,
  issueDate: string,
): Promise<{
  verdict: "pass" | "fix_required" | "reject";
  summary: string;
  verifiedClaims: number;
  issues: Array<{
    section: string;
    claimInDraft: string;
    issueType: string;
    severity: string;
    fix: string;
  }>;
  fixedDraft: DailyGrindContent | null;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
}> {
  // Use structured research if present, else the legacy items[] list
  const researchPayload = research.structured ?? { items: research.items };

  const userPrompt = buildFactCheckPrompt({
    brandId: "castor_abbott",
    edition: "weekday",
    issueDate,
    finalDraftJson: JSON.stringify(content, null, 2),
    originalResearchJson: JSON.stringify(researchPayload, null, 2),
  });

  const start = Date.now();
  const response = await client.messages.create({
    model: MODEL,
    max_tokens: 8000,
    temperature: 0.1,
    messages: [{ role: "user", content: userPrompt }],
  });
  const latencyMs = Date.now() - start;
  const block = response.content[0];
  if (!block || block.type !== "text") {
    throw new Error("fact_check: missing text block");
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(extractJsonObject(block.text)) as Record<string, unknown>;
  } catch (err) {
    throw new Error(
      `fact_check: failed to parse JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const verdictRaw = typeof parsed.verdict === "string" ? parsed.verdict : "pass";
  const verdict: "pass" | "fix_required" | "reject" = ["pass", "fix_required", "reject"].includes(
    verdictRaw,
  )
    ? (verdictRaw as "pass" | "fix_required" | "reject")
    : "pass";

  const fixedDraft =
    parsed.fixedDraft && typeof parsed.fixedDraft === "object"
      ? (parsed.fixedDraft as DailyGrindContent)
      : null;

  return {
    verdict,
    summary: typeof parsed.summary === "string" ? parsed.summary : "",
    verifiedClaims: typeof parsed.verifiedClaims === "number" ? parsed.verifiedClaims : 0,
    issues: Array.isArray(parsed.issues)
      ? (parsed.issues as Array<{
          section: string;
          claimInDraft: string;
          issueType: string;
          severity: string;
          fix: string;
        }>)
      : [],
    fixedDraft,
    inputTokens: response.usage.input_tokens,
    outputTokens: response.usage.output_tokens,
    latencyMs,
  };
}

/**
 * Single-persona evaluation. Uses Haiku for cost (~$0.005 per call).
 * 10 of these run in parallel via runPersonaPanel.
 */
async function runPersonaEvaluate(
  client: Anthropic,
  content: DailyGrindContent,
  contentType: DailyGrindContentType,
  issueDate: string,
  personaSlug: string,
  personaSystemPrompt: string,
): Promise<{
  evaluation: PersonaEvaluation | null;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
}> {
  const userPrompt = buildPersonaEvaluatePrompt({
    brandId: "castor_abbott",
    edition: "weekday",
    issueDate,
    contentType,
    personaSlug: personaSlug as PersonaEvaluation["personaSlug"],
    factCheckedDraftJson: JSON.stringify(content, null, 2),
  });

  const start = Date.now();
  const response = await client.messages.create({
    model: HAIKU_MODEL,
    max_tokens: 2000,
    temperature: 0.4,
    system: personaSystemPrompt,
    messages: [{ role: "user", content: userPrompt }],
  });
  const latencyMs = Date.now() - start;
  const block = response.content[0];
  if (!block || block.type !== "text") {
    return {
      evaluation: null,
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      latencyMs,
    };
  }
  try {
    const parsed = JSON.parse(extractJsonObject(block.text)) as PersonaEvaluation;
    return {
      evaluation: parsed,
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      latencyMs,
    };
  } catch {
    return {
      evaluation: null,
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      latencyMs,
    };
  }
}

/**
 * Run all 10 persona evaluations in parallel. Failed individual evaluations
 * are filtered out; the score aggregator works on whatever survived.
 * Total cost: ~$0.05-0.10 (10 × Haiku calls).
 */
async function runPersonaPanel(
  client: Anthropic,
  content: DailyGrindContent,
  contentType: DailyGrindContentType,
  issueDate: string,
): Promise<{
  evaluations: PersonaEvaluation[];
  totalInputTokens: number;
  totalOutputTokens: number;
  maxLatencyMs: number;
  failedCount: number;
}> {
  const results = await Promise.all(
    PERSONAS.map((persona) =>
      runPersonaEvaluate(
        client,
        content,
        contentType,
        issueDate,
        persona.slug,
        persona.systemPrompt,
      ).catch((err) => ({
        evaluation: null,
        inputTokens: 0,
        outputTokens: 0,
        latencyMs: 0,
        error: err instanceof Error ? err.message : String(err),
      })),
    ),
  );

  const evaluations: PersonaEvaluation[] = [];
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let maxLatencyMs = 0;
  let failedCount = 0;

  for (const r of results) {
    totalInputTokens += r.inputTokens;
    totalOutputTokens += r.outputTokens;
    maxLatencyMs = Math.max(maxLatencyMs, r.latencyMs);
    if (r.evaluation) {
      evaluations.push(r.evaluation);
    } else {
      failedCount++;
    }
  }

  return {
    evaluations,
    totalInputTokens,
    totalOutputTokens,
    maxLatencyMs,
    failedCount,
  };
}

/**
 * Assemble HTML — generates inbox-optimized subject line + preview text.
 * Body HTML rendering itself is deterministic (handled by renderDailyGrindHtml);
 * this block focuses on the inbox-presentation layer only.
 *
 * Uses Haiku (~$0.005). Runs at the end of runWriterPhase so it has access
 * to the final-final content.
 */
async function runAssembleHtml(
  client: Anthropic,
  content: DailyGrindContent,
  contentType: DailyGrindContentType,
  issueDate: string,
  recentSubjectLines: string[],
): Promise<{
  result: AssembleHtmlOutput | null;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
}> {
  const userPrompt = buildAssembleHtmlPrompt({
    brandId: "castor_abbott",
    edition: "weekday",
    issueDate,
    contentType,
    finalDraftJson: JSON.stringify(content, null, 2),
    recentSubjectLines,
    baselineOpenRate: 0.42, // Solo Operator baseline; representative of segment
  });

  const start = Date.now();
  const response = await client.messages.create({
    model: HAIKU_MODEL,
    max_tokens: 800,
    temperature: 0.5,
    messages: [{ role: "user", content: userPrompt }],
  });
  const latencyMs = Date.now() - start;
  const block = response.content[0];
  if (!block || block.type !== "text") {
    return {
      result: null,
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      latencyMs,
    };
  }
  try {
    const parsed = JSON.parse(extractJsonObject(block.text)) as AssembleHtmlOutput;
    return {
      result: parsed,
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      latencyMs,
    };
  } catch {
    return {
      result: null,
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      latencyMs,
    };
  }
}

/**
 * Issue summary — runs at the very end of generation. Writes a structured
 * AI-readable summary of what the issue covered (topic, cluster, angle,
 * scenes, frameworks, sources, fresh-after window, revisit trigger).
 *
 * The topic_proposer reads these summaries when picking the next issue.
 * This is how the system actually KNOWS what's been done, not just sees
 * recent headlines. Haiku (~$0.005).
 */
async function runIssueSummary(
  client: Anthropic,
  content: DailyGrindContent,
  contentType: DailyGrindContentType,
  issueDate: string,
): Promise<{
  summary: IssueSummary | null;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
}> {
  const userPrompt = buildIssueSummaryPrompt({
    issueDate,
    contentType,
    finalDraftJson: JSON.stringify(content, null, 2),
  });

  const start = Date.now();
  const response = await client.messages.create({
    model: HAIKU_MODEL,
    max_tokens: 1500,
    temperature: 0.2,
    messages: [{ role: "user", content: userPrompt }],
  });
  const latencyMs = Date.now() - start;
  const block = response.content[0];
  if (!block || block.type !== "text") {
    return {
      summary: null,
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      latencyMs,
    };
  }
  try {
    const parsed = JSON.parse(extractJsonObject(block.text)) as IssueSummary;
    return {
      summary: parsed,
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      latencyMs,
    };
  } catch {
    return {
      summary: null,
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      latencyMs,
    };
  }
}

async function voiceReview(
  client: Anthropic,
  content: DailyGrindContent,
): Promise<{
  passed: boolean;
  score: number;
  defects: string[];
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
}> {
  const userPrompt = `Review this Daily Grind issue against Mark's voice bar. Mark's hallmarks: scene-anchored Unspoken with dollar punchline, sharp 12-20 word Flip reframe, First Pull with narrative tension (not stat dump), each section adds a NEW angle (no theme-word repetition), Closing lands somewhere The Number didn't already say, sentence rhythm varies (short punches + longer development).

ISSUE TO REVIEW:
- Headline: ${content.headline}
- The Number: ${content.openingTrifecta.theNumber.stat} — ${content.openingTrifecta.theNumber.description.slice(0, 200)}
- The Unspoken: ${content.openingTrifecta.theUnspoken}
- The Flip Reality: ${content.openingTrifecta.theFlip.reality}
- First Pull para 1: ${content.firstPull.paragraphs[0]}
- Main Content closing: ${content.mainContent.closing}
- Grounds for Thought: ${content.groundsForThought}

Check for these specific defects:

1. unspoken_timeline: The Unspoken is a TIMELINE of business events ("then you did X, then you did Y, then you did Z") instead of ONE specific moment with physical action. AI-ish failure mode. Canonical Unspokens drop into ONE moment (a single lunch, a single phone-screening habit, a single conference conversation) and STAY there. They do NOT chronicle a sequence of business changes.

2. unspoken_no_character_action: The Unspoken has no HUMAN DOING something physical. Canonical examples have: ordering the lobster, aggressive eye contact at a charity event, pretending to take a phone call, screening calls, rehearsing the "stay the course" speech. If the only verb in the Unspoken is "you built / you documented / you added / you launched" — that's state-of-affairs writing, not narrative.

3. unspoken_no_quotable_line: No single sentence in the Unspoken would survive being read alone. Canonical examples have: "The dog seems unconvinced about your long-term equity allocation." / "Their contact is still in your CRM tagged 'HOT COI'." / "$187 and exactly zero referrals." A reader should be able to screenshot one line.

4. theme_repetition: same theme word (e.g. "the gap") appears across 3+ sections.

5. closing_repeats_number: Closing restates the same claim as The Number with no new angle.

6. flip_too_long: The Flip Reality is over 25 words OR sounds analytical instead of punchy.

7. no_position: First Pull para 1 is a stat dump with no narrative or argument.

8. uniform_rhythm: all sentences in the same length range (no short punch lines under 8 words).

Return ONLY this JSON:
{
  "score": <1-10>,
  "passed": <true if score >= 7 AND no critical defects>,
  "defects": [<list of defect keys from above that fired>]
}`;

  const start = Date.now();
  const response = await client.messages.create({
    model: HAIKU_MODEL,
    max_tokens: VOICE_REVIEW_MAX_TOKENS,
    temperature: 0.1,
    messages: [{ role: "user", content: userPrompt }],
  });
  const latencyMs = Date.now() - start;
  const block = response.content[0];
  if (!block || block.type !== "text") {
    return {
      passed: false,
      score: 0,
      defects: ["review_failed_no_text"],
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      latencyMs,
    };
  }
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = JSON.parse(extractJsonObject(block.text)) as Record<string, unknown>;
  } catch {
    return {
      passed: false,
      score: 0,
      defects: ["review_parse_failed"],
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      latencyMs,
    };
  }
  const score = typeof parsed.score === "number" ? parsed.score : 0;
  const passed = parsed.passed === true;
  const defects = Array.isArray(parsed.defects)
    ? parsed.defects.filter((d): d is string => typeof d === "string")
    : [];
  return {
    passed,
    score,
    defects,
    inputTokens: response.usage.input_tokens,
    outputTokens: response.usage.output_tokens,
    latencyMs,
  };
}

/**
 * If voice review fails, run a Sonnet rewrite pass to sharpen the content
 * in Mark's voice. Reuses the same prompt logic as the admin rewrite endpoint
 * but in-pipeline. ~$0.05 per call. Triggered only when voiceReview flags defects.
 */
const VOICE_SHARPEN_SYSTEM = `You sharpen an existing Daily Grind issue in Mark's voice. Mark's voice is direct, contrarian, scene-anchored, specific. The reader is an independent financial advisor.

Preserve EXACTLY:
- All facts, numbers, statistics
- All sourceUrls and source names in worthKnowing
- The ancientTruth verse and reference (keep the verse text and book reference identical)
- The contentType
- The JSON schema

Sharpen these specific defects (only address the ones in the defects list provided):

- unspoken_timeline: The Unspoken is a TIMELINE of business events ("then you did X, then Y, then Z") instead of ONE specific moment. REWRITE: pick ONE specific moment from the topic (a single lunch / a single phone call / a single conference bar conversation / a single file-opening scene with WHO ELSE was there) and stay in it. Do NOT chronicle a sequence of business changes. The Unspoken is a SHORT STORY of one scene, not a recap of how the firm got here.

- unspoken_no_character_action: The Unspoken has no HUMAN doing something physical. REWRITE: add a character action. Examples from Mark's canonical: ordering the lobster, aggressive eye contact at a charity event, pretending to take a phone call, screening calls, rehearsing the "stay the course" speech so many times you could do it in your sleep. The verbs should be PHYSICAL not institutional ("you ordered" / "you nodded" / "you avoided" — NOT "you built" / "you documented" / "you added").

- unspoken_no_quotable_line: No single sentence in the Unspoken would survive being read alone. REWRITE: add one line of absurd or comic specificity that could be screenshot and shared. Examples: "(The dog seems unconvinced about your long-term equity allocation.)" / "Their contact is still in your CRM tagged 'HOT COI.'" / "You could've bought a nice watch. At least the watch would tell you something useful."

- hollow_unspoken: Combines the above three — the Unspoken lacks scene, action, and quotable line.

- theme_repetition: Find the theme word/phrase repeated across 3+ sections and rewrite the lower-priority instances with fresh language.

- closing_repeats_number: Rewrite the Main Content closing to land somewhere the Number paragraph didn't already say.

- flip_too_long: Compress The Flip Reality to 12-20 words. One sharp reframe.

- no_position: Rewrite First Pull para 1 to either (a) name conventional wisdom and signal the flip, or (b) tell a 2-character narrative with contrast. Not a stat dump.

- uniform_rhythm: Add at least 3 sentences under 8 words somewhere in the body for impact.

Do NOT:
- Add em dashes (use commas, periods, "...")
- Use AI vocabulary (crucial, robust, comprehensive, delve, leverage)
- Hedge ("of course this depends," "your mileage may vary")

Return the FULL revised JSON object with the same schema. No preamble, no fences.`;

async function voiceSharpenRewrite(
  client: Anthropic,
  content: DailyGrindContent,
  defects: string[],
): Promise<{
  content: DailyGrindContent | null;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
}> {
  const userPrompt = `Defects to address: ${defects.join(", ")}

Original issue JSON:
${JSON.stringify(content, null, 2)}

Return the revised JSON only.`;

  const start = Date.now();
  const response = await client.messages.create({
    model: MODEL,
    max_tokens: WRITER_MAX_TOKENS,
    temperature: 0.55,
    system: VOICE_SHARPEN_SYSTEM,
    messages: [{ role: "user", content: userPrompt }],
  });
  const latencyMs = Date.now() - start;
  const block = response.content[0];
  if (!block || block.type !== "text") {
    return {
      content: null,
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      latencyMs,
    };
  }
  try {
    const revised = parseContent(block.text);
    return {
      content: deepStripDashes(revised),
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      latencyMs,
    };
  } catch {
    return {
      content: null,
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      latencyMs,
    };
  }
}

// theMove validator — added 2026-10-27 as the structural forcing function
// against negative-hook drift. Writer must declare upside first; this gates
// whether the move counts. If it fails, caller regens the whole draft.
//
// Rules match the writer prompt in draft-weekday.ts "STEP 1 — DECLARE THE
// MOVE" section. Keep in sync.
const MOVE_CREATE_VERBS = [
  "add", "carve", "call", "launch", "charge", "switch", "price", "pitch",
  "hire", "separate", "open", "lead", "shift", "build", "ship", "introduce",
  "run", "schedule", "write", "post", "record", "send", "offer", "propose",
  "re-price", "reprice", "repackage", "re-package", "re-pitch", "repitch",
  "start", "set up", "spin up", "stand up", "name", "declare",
  // Round 6: capture/claim verbs — the move surfaces or unlocks something
  // the reader already owns but hasn't captured.
  "pull", "pocket", "capture", "claim", "unlock", "surface", "convert",
  "collect", "upgrade",
];
const MOVE_DEFENSE_VERBS = [
  "stop", "quit", "avoid", "fix", "document", "audit", "protect",
  "prevent", "address", "catch", "patch", "cover", "defend", "shore up",
  "mitigate", "remedy", "guard", "insulate",
  // Round 6: passive-observation verbs also fail — the move must CAPTURE,
  // not just WATCH. ("Track friction type" produced a bland result.)
  "track", "monitor", "measure", "log", "observe", "note",
  "review", "assess", "evaluate", "analyze",
];
const MOVE_GAIN_NOUNS = [
  "dollar", "dollars", "$", "revenue", "margin", "client", "clients",
  "close", "closes", "closed", "hire", "hires", "retention", "lift",
  "multiple", "book", "deal", "deals", "opening", "openings", "referral",
  "referrals", "upgrade", "win", "wins", "repositioning", "growth",
  "prospect", "prospects", "meeting", "meetings", "m&a", "pipeline",
  "conversion", "conversions", "yield", "return", "returns", "aum",
  "pay-back", "payback", "pays back", "paid back", "paid off", "payoff",
];
const MOVE_RUT_WORDS_IN_SENTENCE = [
  "gap", "hole", "exposure", "leakage", "uninsured", "underinsured",
  "silent", "silence", "missing", "lost", "broken", "hidden cost",
  "trap", "liability", "catches you", "isn't 150", "isn't working",
  "stop doing", "quit doing", "the biggest mistake", "red flag",
  "warning sign", "unprotected", "coverage gap", "protection gap",
  "losses sitting", "money left on the table",
];

export function validateTheMove(theMove: { verb: string; gain: string; sentence: string } | undefined): { ok: true } | { ok: false; reason: string } {
  if (!theMove) return { ok: false, reason: "theMove field missing from writer output" };
  const verb = (theMove.verb ?? "").trim();
  const gain = (theMove.gain ?? "").trim();
  const sentence = (theMove.sentence ?? "").trim();
  if (verb.length < 4) return { ok: false, reason: "theMove.verb is empty or too short" };
  if (gain.length < 4) return { ok: false, reason: "theMove.gain is empty or too short" };
  if (sentence.length < 20) return { ok: false, reason: "theMove.sentence is empty or too short" };
  const verbLow = verb.toLowerCase();
  // Rule 1: verb must start with a creating verb (not defense/correction)
  const startsWithDefense = MOVE_DEFENSE_VERBS.some((d) => verbLow.startsWith(d + " ") || verbLow === d);
  if (startsWithDefense) {
    return { ok: false, reason: `theMove.verb starts with a defensive verb ("${verb.split(/\s+/)[0]}"). Must create something, not prevent something.` };
  }
  const startsWithCreate = MOVE_CREATE_VERBS.some((c) => verbLow.startsWith(c + " ") || verbLow === c);
  if (!startsWithCreate) {
    return { ok: false, reason: `theMove.verb must start with a creating verb (Add, Carve, Call, Launch, Charge, Switch, Price, Pitch, Hire, Separate, Open, Lead, Shift, Build, Ship, Introduce, Run, Schedule, Write, Post, Record, Send, Offer, Propose). Got "${verb.split(/\s+/)[0]}".` };
  }
  // Rule 2: gain must contain at least one gain-noun
  const gainLow = gain.toLowerCase();
  const hasGainNoun = MOVE_GAIN_NOUNS.some((n) => gainLow.includes(n));
  if (!hasGainNoun) {
    return { ok: false, reason: `theMove.gain must name a concrete outcome (dollars, revenue, closes, clients, hires, retention lift, multiples, book, pipeline, M&A, growth, upgrade, repositioning). Got "${gain}".` };
  }
  // Rule 3: sentence must contain NO rut words
  const sentLow = sentence.toLowerCase();
  const rut = MOVE_RUT_WORDS_IN_SENTENCE.find((w) => sentLow.includes(w));
  if (rut) {
    return { ok: false, reason: `theMove.sentence contains defensive/problem-shaped language ("${rut}"). The move is a defensive move dressed up as positive. Rewrite as an upside the reader WILL CAPTURE.` };
  }
  return { ok: true };
}

// Patterns the writer keeps mode-collapsing onto. If a generated headline
// matches any of these, we rewrite via Haiku rather than ship a weak hook.
const HEADLINE_BAN_PATTERNS: Array<{ name: string; rx: RegExp }> = [
  { name: "Nobody's X", rx: /\bnobody'?s\b/i },
  { name: "Nobody Is/Asked/Tells", rx: /\bnobody\s+(is|are|asked|tells?|knows?|wants?)\b/i },
  { name: "What Nobody Tells You", rx: /^what\s+nobody\b/i },
  { name: "The Truth About X", rx: /^the\s+truth\s+about\b/i },
  { name: "Why X Matters", rx: /\bwhy\s+.+\s+matters?\b/i },
  { name: "Rethinking / Understanding", rx: /^(rethinking|understanding|reimagining)\b/i },
  { name: "N Ways / N Things / N Tips listicle", rx: /^\d+\s+(ways?|things?|tips?|reasons?|secrets?|steps?)\b/i },
  { name: "You're Not / You Aren't", rx: /\byou(\s|')?re\s+not\b/i },
  // Negative-framing bans added 2026-10-21 per Mark: "preview email is too
  // negative... the ai is pushing for negative because its 'captivating'
  // but that not what we want". Readers already open at 30%+ — the hook
  // isn't the problem. Push toward instruction/opportunity instead.
  { name: "Deflating comparison (X isn't Y, it's Z)", rx: /\b(isn'?t|is\s+not|aren'?t|are\s+not)\s+[\d\w]+\.?\s+it'?s\b/i },
  { name: "Negative deflation (your X is broken/dead/wrong)", rx: /\byour\s+[\w\s]+\s+is\s+(broken|dead|wrong|failing|dying|stuck|lost)\b/i },
  { name: "What X doesn't see / miss / know", rx: /\b(doesn'?t|does\s+not|don'?t|do\s+not)\s+(see|know|realize|notice|understand|get)\b/i },
  { name: "The X you're missing / losing / forgetting", rx: /\bthe\s+[\w\s]+\s+you'?re\s+(missing|losing|forgetting|overlooking|ignoring)\b/i },
  { name: "The X that's killing / costing / breaking", rx: /\bthat'?s\s+(killing|costing|breaking|destroying|wrecking|crushing)\b/i },
  { name: "The gap between X and Y (always diagnostic)", rx: /^the\s+gap\s+between\b/i },
  { name: "Stop/Quit/Don't directive (negative command)", rx: /^(stop|quit|don'?t|never|avoid)\s+/i },
  { name: "Why your X is wrong/broken", rx: /^why\s+your\s+[\w\s]+\s+(is|are)\s+(wrong|broken|failing|dead|dying)\b/i },
  // Second pass of negative-framing bans — added 2026-10-21 after
  // regen produced "The file that proves you knew" (compliance-threat
  // frame). The headline wasn't technically "X isn't Y" but was still
  // problem-identification/threat framing dressed as revelation.
  { name: "The X that proves/reveals/shows you Y (threat frame)", rx: /\bthat\s+(proves?|reveals?|shows?|exposes?|catches?|betrays?)\s+(you|what)\b/i },
  { name: "The X that becomes evidence/trap/liability", rx: /\bthat\s+(becomes?|is\s+now)\s+(evidence|the\s+trap|the\s+case|a\s+liability|a\s+weapon|the\s+weapon)\b/i },
  { name: "The X you knew / should have known", rx: /\b(you\s+knew|should\s+have\s+known|didn'?t\s+(know|see|catch))\b/i },
  { name: "The paper trail / audit / record against you", rx: /\b(paper\s+trail|audit\s+trail|the\s+logs?|the\s+records?)\s+(against|that\s+catch)/i },
  { name: "The hidden cost / price / tax of X", rx: /^the\s+(hidden|real|true)\s+(cost|price|tax|expense)\s+of\b/i },
  { name: "What X isn't telling you", rx: /\b(what|the\s+thing)\s+[\w\s]+\s+(isn'?t|aren'?t|won'?t)\s+tell/i },
  // Third pass of negative-framing bans — added 2026-10-22 after
  // "The $140K silence: What your insurance audit missed" slipped past
  // the past-tense versions of the earlier bans.
  { name: "What X missed/overlooked/caught (past-tense threat frame)", rx: /\bwhat\s+[\w\s]+\s+(missed|overlooked|skipped|failed|forgot|ignored|blew)\b/i },
  { name: "The $X silence/loss/mistake (dollar-amount of loss)", rx: /\$[\d.,]+[kmb]?\s+(silence|loss|mistake|cost|gap|hole|miss|misstep|liability)\b/i },
  { name: "The X audit (compliance threat frame)", rx: /\b(the|your)\s+[\w\s]+\s+audit\b/i },
  // Round 4 (2026-10-26): catch gap/hole/weakness enumerations and "sitting
  // in your book" frames. "Three gaps sitting in your book right now" slipped
  // every earlier ban because 'gaps' plural wasn't tracked.
  { name: "N gaps/holes/weaknesses in your/the X", rx: /\b(\d+|\btwo|\bthree|\bfour|\bfive|\bsix|\bseven|\beight|\bnine|\bten|a\s+few)\s+(gaps?|holes?|weaknesses?|blind\s+spots?|cracks?|leaks?|blocks?)\s+(in|sitting)\b/i },
  { name: "X sitting in your book/portfolio/drawer", rx: /\bsitting\s+in\s+(your|a|the)\s+(book|portfolio|drawer|file|cabinet)\b/i },
  { name: "Uninsured / underinsured X exposure", rx: /\b(uninsured|underinsured)\s+(exposure|loss(es)?|liability|risk)\b/i },
  { name: "The X leakage (loss framing)", rx: /\b(estate\s+tax|cash\s+flow|revenue|margin|opportunity)\s+leakage\b/i },
  // Round 6 (2026-10-27): catch neutral-descriptive textbook-chapter
  // shapes AND headlines that smuggle "gaps/holes/misses" past Round-4
  // bans by using them as terminal diagnostic nouns ("Four questions
  // that surface $200K+ planning gaps" — leaked past the N-gaps-IN ban
  // because "gaps" is terminal, not followed by "in" or "sitting").
  { name: "N <plural noun> that <diagnostic verb> (textbook shape)", rx: /^(the\s+)?(\d+|\btwo|\bthree|\bfour|\bfive|\bsix|\bseven|\beight|\bnine|\bten)\s+\w+s\s+(that|which)\s+(surfaces?|reveals?|exposes?|uncovers?|predicts?|produces?|causes?|identif|catches?|flags?|spots?)/i },
  { name: "Headline contains diagnostic terminal noun (gaps/holes/misses/losses)", rx: /\b(gaps|holes|misses|losses|leaks|cracks|weaknesses|blind\s+spots)\b/i },
  { name: "Surface/reveal X-problems (diagnostic action)", rx: /\b(surfaces?|reveals?|exposes?|uncovers?)\s+(the\s+)?[\w\s]*(gaps?|holes?|misses?|losses?|problems?|issues?|weaknesses?|liabil)/i },
];

function headlineBanMatch(headline: string): { name: string; rx: RegExp } | null {
  for (const p of HEADLINE_BAN_PATTERNS) {
    if (p.rx.test(headline)) return p;
  }
  return null;
}

const HEADLINE_REWRITE_SYSTEM_PROMPT = `You rewrite the H1 headline for The Daily Grind, a newsletter for independent financial advisors written in Mark's voice — sharp, specific, CAPTIVATING, and VALUE-FORWARD.

Two failure modes to avoid:
1. NEGATIVE-HOOK: diagnostic, blames the reader. Banned.
2. NEUTRAL-DESCRIPTIVE: reads like a textbook chapter title. Banned.

Aim for CAPTIVATING-POSITIVE: point at an UNCLAIMED PRIZE the reader already owns, with a reader-personal number ($/client, $/deal, %, multiple, timeline) when the body genuinely supports one.

The headline must:
- Be 5-12 words, title case.
- Pass AT LEAST ONE of these quality tests:
  (a) Names a DOLLAR AMOUNT, MULTIPLE, PERCENTAGE, or TIMELINE the reader can project onto their own book.
  (b) Implies the thing is ALREADY the reader's but not yet captured (unclaimed-waiting framing).
  (c) Names a specific WIN someone like the reader captured (case-study framing).
  (d) Starts with "Why..." when the body actually explains a MECHANISM worth knowing.

NO SPECIFIC EXAMPLES BELOW. We intentionally do NOT include example headlines in this prompt. When we did, the writer produced three consecutive "$X-$Y per client" headlines in a row (10-23, 10-28, 10-30) by copying the shape of the example. Instead, you'll see the user prompt specify (1) WHICH abstract shape(s) are OFF-LIMITS for this issue because recent issues used them, and (2) the specific details of this issue's theMove. Pick an allowed shape and compose from the theMove — don't pattern-match on any example you've seen before.

Abstract shapes (described by property, not example):
  • per-client-prize-range — reader-personal + range of dollars + per-client/deal
  • prize-waiting — the dollars are already in the reader's book, framed as waiting
  • quantified-distance — N moves/steps/questions between the reader and an outcome
  • captured-win — a specific firm shape who captured a specific thing in a specific period
  • time-to-payoff — a specific habit that pays back by a specific date
  • mechanism-why — starts with Why + explains the mechanism behind a specific reward
  • unlock — a reader-owned asset waiting to be surfaced
  • instructional — "How to X" (less preferred unless paired with a number)

BANNED patterns:
LEGACY: "Nobody's X", "What Nobody Tells You", "The Truth About X", "Why X Matters", "Rethinking/Understanding X", "N Ways/Things/Tips" listicles, "You're Not X".
NEGATIVE: "X isn't Y, it's Z", "Your X is broken/dead/wrong/failing", "What X doesn't see/know", "The X you're missing/losing", "The X that's killing/costing/breaking", "The gap between X and Y", "Stop/Quit/Don't X", "Why your X is wrong/broken", "Money left on the table".
NEUTRAL-DESCRIPTIVE: "The [N] [things] that [predict/produce/cause] [outcome]" when none of (a)-(d) apply. If your rewrite reads like a textbook chapter title with no prize framing, keep rewriting.

Return ONLY this JSON, no preamble:
{ "headline": "the rewritten H1" }`;

// Classify a headline into one of ~8 abstract shapes. Added 2026-10-30 after
// Mark feedback — the writer kept collapsing onto the "$X-$Y per client"
// shape for 10-23, 10-28, 10-30. Example leakage was the root cause (we
// gave Mark's own "$10K per client to unlock" as a prompt example and the
// model copied it). Shape classifier lets us detect same-shape repetition
// across issues even when the topic differs.
export type HeadlineShape =
  | "per-client-prize-range"
  | "prize-waiting"
  | "quantified-distance"
  | "captured-win"
  | "time-to-payoff"
  | "mechanism-why"
  | "unlock"
  | "instructional"
  | "other";

export function classifyHeadlineShape(headline: string): HeadlineShape {
  const h = headline.toLowerCase();
  // per-client-prize-range: per client/deal/household + ANY dollar amount
  // (range OR single value). 2026-11-02 bug: single-value "$2.3M per client"
  // used to fall through to "unlock" because the detector required TWO $
  // amounts. Mark reads any $-per-client as the same shape regardless of
  // whether it's a range, so classify both the same way.
  const hasAnyDollar = /\$[\d]/i.test(headline);
  const perReader = /\bper\s+(client|deal|household|advisor|rep|office|book|sale|engagement|exit)\b/i.test(headline);
  if (hasAnyDollar && perReader) return "per-client-prize-range";
  // captured-win: "How a $X firm did Y" / "How one X Y" / "What a $X Z"
  if (/\b(how\s+one|how\s+a\s+\$|what\s+a\s+\$|what\s+top|how\s+top|how\s+\w+\s+(advisor|rias?|firms?)\s+)/i.test(headline)) return "captured-win";
  // mechanism-why: starts with "Why" + body explains a mechanism
  if (/^why\b/i.test(headline)) return "mechanism-why";
  // quantified-distance: "N moves between you and a Nx/N%"
  if (/\b(moves|steps|questions|hires|hours|days|weeks|months|quarters)\s+(between\s+you\s+and|from)\b/i.test(headline)) return "quantified-distance";
  // time-to-payoff: "pays back by [period]" / "by [month/quarter/year-end]"
  if (/\b(pays?\s+back|pays?\s+off|paid\s+back|paid\s+off)\b/i.test(headline)) return "time-to-payoff";
  if (/\bby\s+(january|february|march|april|may|june|july|august|september|october|november|december|q[1-4]|year[-\s]?end|spring|fall|summer|winter|thanksgiving|christmas|new\s+year)/i.test(headline)) return "time-to-payoff";
  // unlock: "unlock" / "pocket" / "capture" / "surface" verbs
  if (/\b(unlocks?|pockets?|captures?|surfaces?|claims?|convert[s]?)\b/i.test(headline)) return "unlock";
  // prize-waiting: "hiding in" / "sitting in" / "waiting in" with reader's asset
  if (/\b(hiding|sitting|waiting)\s+in\b/i.test(headline)) return "prize-waiting";
  // instructional: "How to X"
  if (/^how\s+to\b/i.test(headline)) return "instructional";
  return "other";
}

// Soft-check: does the headline reference a prize-element (dollar amount,
// multiple, percentage, timeline, specific-win noun) from theMove.sentence?
// If not, the writer composed a headline disconnected from the declared
// move and we should route through the rewrite path even when no BAN regex
// fires. Added 2026-10-27 — Round-5 fix "Three CRM fields that predict
// closes" and Round-6 attempt "Four questions that surface $200K+ planning
// gaps" both passed the ban regexes but failed to carry the move's prize.
export function headlineCarriesPrize(headline: string, theMove: { sentence?: string } | undefined): boolean {
  if (!theMove?.sentence) return true; // nothing to compare against
  const h = headline.toLowerCase();
  // Prize-element 1: dollar amount, percentage, or multiple anywhere in headline
  if (/\$[\d]/i.test(headline) || /\d+%/i.test(headline) || /\d+\.?\d*x\b/i.test(headline)) return true;
  // Prize-element 2: unclaimed-prize framing + payoff timeline
  const prizeFrames = ["hiding", "to unlock", "sitting", "between you and", "waiting", "pocketed", "unlocks", "unlock", "pays back", "pays off", "paid back", "paid off"];
  if (prizeFrames.some((p) => h.includes(p))) return true;
  // Prize-element 2b: explicit payoff timeline ("by December", "by Q1", "by Thanksgiving", "by year-end")
  if (/\bby\s+(january|february|march|april|may|june|july|august|september|october|november|december|q[1-4]|year[-\s]?end|spring|fall|summer|winter|thanksgiving|christmas|new\s+year)/i.test(headline)) return true;
  // Prize-element 3: captured-win / case study
  if (/\bhow\s+one\b/i.test(headline) || /\bwhat\s+a\s+\$/i.test(headline) || /\bwhat\s+top\b/i.test(headline)) return true;
  // Prize-element 4: starts with "Why" (mechanism-tease)
  if (/^why\b/i.test(headline)) return true;
  return false;
}

async function rewriteBannedHeadline(
  client: Anthropic,
  issueDate: string,
  bannedHeadline: string,
  matchedPattern: string,
  recentHeadlines: string[],
  contextSummary: string,
  theMoveSentence: string | undefined,
): Promise<{ headline: string; inputTokens: number; outputTokens: number; latencyMs: number }> {
  const moveBlock = theMoveSentence
    ? `
THE MOVE this issue teaches (headline MUST carry the prize this names):
"${theMoveSentence}"

The headline you produce must reference at least one specific element from theMove — a dollar amount, a multiple, a percentage, a timeline (date / Q1 / by December), OR a prize-framing word ("hiding", "to unlock", "sitting in", "between you and"). If theMove.sentence has "$25K engagement" and "$200K-$800K tax savings", your headline should probably name one of those numbers. Carrying the prize is more important than being clever.
`
    : "";
  const userPrompt = `Issue date: ${issueDate}
Issue context (from first paragraph): ${contextSummary}
${moveBlock}
The writer produced this headline, which failed the quality bar:
"${bannedHeadline}"  ← ${matchedPattern}

Rewrite it. The new headline must NOT match any banned pattern AND must be structurally different from these recent headlines:
${recentHeadlines.slice(0, 15).map((h) => `- ${h}`).join("\n") || "(none)"}

Return JSON only.`;
  const start = Date.now();
  const response = await client.messages.create({
    model: HAIKU_MODEL,
    max_tokens: HEADLINE_REWRITE_MAX_TOKENS,
    temperature: 0.8,
    system: HEADLINE_REWRITE_SYSTEM_PROMPT,
    messages: [{ role: "user", content: userPrompt }],
  });
  const latencyMs = Date.now() - start;
  const block = response.content[0];
  if (!block || block.type !== "text") {
    throw new Error("headline_rewrite: response missing text block");
  }
  const json = extractJsonObject(block.text);
  const parsed = JSON.parse(json) as Record<string, unknown>;
  return {
    headline: requireString(parsed, "headline", "headline_rewrite"),
    inputTokens: response.usage.input_tokens,
    outputTokens: response.usage.output_tokens,
    latencyMs,
  };
}

const VERSE_SWAP_SYSTEM_PROMPT = `You pick a Bible verse for The Daily Grind, a newsletter for independent financial advisors. The host is Mark at Castor Abbott.

This is **daily standalone wisdom** — the verse does NOT need to relate to the issue's topic. Pick something that teaches general wisdom on living, working, character, integrity, humility, prudence, patience, counsel, or stewardship. Variety across books is good.

**Imagery that is OFF-LIMITS (hard fail — pick a different verse):**
- Predation that casts the READER as prey: "sheep among wolves" (Matt 10:16), being hunted / devoured / stalked. Enemies/battle/warfare as METAPHOR for competition, strategy, or guarding your work is FINE — business is often framed this way. The line: don't put the reader in the sheep-eaten-by-wolves position. "Gird your loins / stand your ground / know your rival" style verses work. "The wolf eats the lamb" does not.
- Nihilistic mortality framings: anything that implies the reader's work is pointless because they'll die anyway. Ecclesiastes 9:10 "in the realm of the dead... there is neither working nor planning nor knowledge nor wisdom" is the canonical bad pick here. Also "all is vanity / vapor" verses taken out of context, "the dead know nothing," "dust to dust" grimness. The reader got up at 5am to run their practice — the verse can't tell them it doesn't matter.
- Apocalyptic / weeping-and-gnashing-of-teeth imagery (Revelation generally, Matthew 24-25 judgment passages, Jesus-rebukes-Pharisees passages).
- Fire / brimstone / lake-of-fire / casting-out imagery.
- Verses that read as scolding the reader (woe-to-you, hypocrite, fools, etc.) — the newsletter already has an argument; Ancient Truth is the counter-rhythm, warmth, not a second confrontation.

**Favored tone:** steady, grounded, encouraging, reflective. Think "lamp to my feet" more than "sword to divide." The reader is on their third coffee at 8am; the verse should steady them, not alarm them. Battle imagery that steadies (David preparing, Nehemiah's wall, Paul's armor-of-God framing applied to resolve/integrity) is welcome. Battle imagery that leaves the reader feeling preyed upon or futile is not.

Avoid these AI-default verses: Proverbs 21:5, Proverbs 24:27, Proverbs 16:9, Proverbs 16:3, Proverbs 15:22, Proverbs 22:3, Proverbs 27:23 (used too often), Ecclesiastes 4:9-10, Matthew 10:16.

Pull from a wide range: less-cited Proverbs (3, 11, 14, 18, 20, 25, 29), Matthew (Sermon on the Mount beatitudes, parables), James (early chapters), Ecclesiastes (3, 7, 11), Psalms, Luke (parables of the sower/prodigal/good samaritan), Philippians, Colossians. Rotate books across issues.

The application is 2-3 sentences explaining the verse's PLAIN meaning. Do not tie it to a specific advisor tactic or topic. Direct, not preachy. No "as believers" or "trust in His plan." Match the warm/grounded tone of the verse itself.

Return ONLY this JSON, no preamble:
{
  "verse": "the verse text in quotes",
  "reference": "Book Chapter:Verse (Translation)",
  "application": "2-3 sentences explaining the verse's general wisdom"
}`;

async function swapBannedVerse(
  client: Anthropic,
  issueDate: string,
  headline: string,
  topicSummary: string,
  banned: string[],
  temperature = 0.6,
  forceNonProverbs = false,
): Promise<{
  verse: string;
  reference: string;
  application: string;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
}> {
  const bookConstraint = forceNonProverbs
    ? `\n\nMANDATORY: Do NOT pick a verse from Proverbs. Use Ecclesiastes, Psalms, James, Luke, Matthew, Mark, John, Acts, 1 Corinthians, Philippians, or Colossians. Proverbs is exhausted for this issue.`
    : "";

  const userPrompt = `Issue date: ${issueDate}
Issue headline (for context only — verse does NOT need to match): ${headline}

BANNED VERSES — DO NOT use any of these (or any verse that's the most-common AI default like Proverbs 21:5):
${banned.map((b) => `- ${b}`).join("\n")}

Pick a different verse for general daily wisdom. Do NOT match the headline's topic.${bookConstraint}`;

  const start = Date.now();
  const response = await client.messages.create({
    model: HAIKU_MODEL,
    max_tokens: VERSE_SWAP_MAX_TOKENS,
    temperature,
    system: VERSE_SWAP_SYSTEM_PROMPT,
    messages: [{ role: "user", content: userPrompt }],
  });
  const latencyMs = Date.now() - start;
  const firstBlock = response.content[0];
  if (!firstBlock || firstBlock.type !== "text") {
    throw new Error("verse_swap: response missing text block");
  }
  const json = extractJsonObject(firstBlock.text);
  const parsed = JSON.parse(json) as Record<string, unknown>;
  return {
    verse: requireString(parsed, "verse", "verse_swap"),
    reference: requireString(parsed, "reference", "verse_swap"),
    application: requireString(parsed, "application", "verse_swap"),
    inputTokens: response.usage.input_tokens,
    outputTokens: response.usage.output_tokens,
    latencyMs,
  };
}

async function runWriterPhase(
  client: Anthropic,
  issueDate: string,
  research: ResearchBundle,
  recentTopics: string[],
  recentVerses: string[],
  recentConcepts: string[],
  contentType: DailyGrindContentType,
  pipeline: PipelineStageRecord[] = [],
  proposal?: {
    contentType: string;
    topic: string;
    angle: string;
    frameworkReferences: string[];
  },
  formatStyle?: FormatStyle,
  db?: SupabaseClient,
  tonalRegister?: TonalRegister,
  rebrand?: keyof typeof REBRAND_CONTEXTS,
): Promise<{
  content: DailyGrindContent;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  panelResult: ScoreAggregateResult | null;
}> {
  // If we have a topic proposal AND structured research, use the spec'd
  // draft_weekday prompt (per-type structure + production rules + canonical
  // few-shot examples + structured research with primaryFindings etc).
  // Otherwise fall back to the legacy buildWriterUserPrompt path.
  // Load recent Worth Knowing headlines so the writer skips items that
  // rehash a recent WK. Fed to both the draft-weekday prompt (pre-write
  // filter on WK selection) and the editor pass (post-write catch).
  const preWriteRecentWK = db
    ? await loadRecentWorthKnowingItems(db, issueDate, 45).catch(() => [])
    : [];
  // Recent first-paragraph openers so the writer rotates opener SHAPE
  // (2026-11-09: Fri + Mon both opened "[someone] called me").
  const preWriteRecentOpeners = db
    ? await loadRecentOpeners(db, issueDate, 8).catch(() => [])
    : [];

  const useStructuredDraft = proposal && research.structured;
  const basePrompt = useStructuredDraft
    ? buildDraftWeekdayPrompt({
        issueDate,
        approvedTopic: proposal,
        structuredResearch: research.structured!,
        ...(formatStyle ? { formatStyle } : {}),
        ...(tonalRegister ? { tonalRegister } : {}),
        ...(preWriteRecentWK.length > 0 ? { recentWorthKnowingHeadlines: preWriteRecentWK } : {}),
        ...(preWriteRecentOpeners.length > 0 ? { recentOpeners: preWriteRecentOpeners } : {}),
      })
    : buildWriterUserPrompt(
        issueDate,
        research,
        contentType,
        recentTopics,
        recentVerses,
        [],
        recentConcepts,
      );
  const userPrompt = buildRebrandOverrideBlock(rebrand) + basePrompt;

  // Load ONLY the content-type-specific voice module via getDailyGrindVoiceSystemPrompt(contentType).
  // Previously the const DAILY_GRIND_VOICE_SYSTEM_PROMPT was used, which
  // composed ALL 5 content-type modules into a single ~51K-token prompt.
  // That left the writer guessing which structure to use. Now the writer sees
  // only the relevant content-type spec for this issue.
  const contentTypeVoicePrompt = getDailyGrindVoiceSystemPrompt(contentType);
  const start = Date.now();
  const response = await client.messages.create({
    model: MODEL,
    max_tokens: WRITER_MAX_TOKENS,
    temperature: WRITER_TEMPERATURE,
    system: [
      {
        type: "text",
        text: contentTypeVoicePrompt,
        cache_control: { type: "ephemeral" },
      },
    ],
    messages: [{ role: "user", content: userPrompt }],
  });
  let totalLatency = Date.now() - start;
  let totalInput = response.usage.input_tokens;
  let totalOutput = response.usage.output_tokens;

  const firstBlock = response.content[0];
  if (!firstBlock || firstBlock.type !== "text") {
    throw new Error("writer: response missing text block");
  }
  let content = parseContent(firstBlock.text);

  // STAGE: theMove validator — added 2026-10-27 as the structural forcing
  // function against negative-hook drift. If the writer skipped theMove or
  // declared a defensive/problem-shaped move, regen ONCE with the specific
  // failure reason surfaced. Composing from a declared upside before the
  // headline is the whole point of this gate; it's cheaper than regenerating
  // headlines downstream and catches the root cause in-prompt.
  {
    const moveCheck = validateTheMove(content.theMove);
    if (!moveCheck.ok) {
      console.warn("writer.the_move_invalid.regenerating", {
        reason: moveCheck.reason,
        proposedVerb: content.theMove?.verb ?? "",
        proposedGain: content.theMove?.gain ?? "",
        proposedSentence: content.theMove?.sentence ?? "",
      });
      const moveRegenStart = Date.now();
      const moveRegenPrompt = `${userPrompt}

## ⛔ RE-DRAFT REQUIRED — theMove failed the structural upside check

Your previous theMove was:
- verb: "${content.theMove?.verb ?? "(missing)"}"
- gain: "${content.theMove?.gain ?? "(missing)"}"
- sentence: "${content.theMove?.sentence ?? "(missing)"}"

Reason it failed: ${moveCheck.reason}

Re-draft the ENTIRE issue. Start by rewriting theMove so it passes:
1. verb starts with a CREATING verb (Add, Carve, Call, Launch, Charge, Switch, Price, Pitch, Hire, Separate, Open, Lead, Shift, Build, Ship, Introduce, Run, Schedule, Write, Post, Record, Send, Offer, Propose). Not stop/quit/avoid/fix/document/audit/protect/prevent/address/catch.
2. gain contains at least one of: dollars, revenue, margin, closes, clients, hires, retention lift, multiple, book, deals, openings, referrals, upgrade, wins, repositioning, growth, prospects, meetings, M&A, pipeline, conversion, yield, AUM, payback.
3. sentence contains NONE of these rut words: gap, hole, exposure, leakage, uninsured, silent, silence, missing, lost, broken, hidden cost, trap, liability, catches you, "stop doing", "the biggest mistake", red flag.

Then compose the headline FROM theMove.sentence (not the other way around), and compose everything else to deliver that specific move. Return the full JSON object again.`;
      const moveRegenResponse = await client.messages.create({
        model: MODEL,
        max_tokens: WRITER_MAX_TOKENS,
        temperature: WRITER_TEMPERATURE,
        system: [{ type: "text", text: contentTypeVoicePrompt, cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: moveRegenPrompt }],
      });
      totalLatency += Date.now() - moveRegenStart;
      totalInput += moveRegenResponse.usage.input_tokens;
      totalOutput += moveRegenResponse.usage.output_tokens;
      const regenBlock = moveRegenResponse.content[0];
      if (regenBlock && regenBlock.type === "text") {
        try {
          const regenContent = parseContent(regenBlock.text);
          const recheck = validateTheMove(regenContent.theMove);
          content = regenContent;
          pipeline.push({
            name: "the_move_regen",
            status: recheck.ok ? "success" : "warning",
            latencyMs: Date.now() - moveRegenStart,
            notes: recheck.ok
              ? `theMove regen passed on second try: "${regenContent.theMove?.sentence ?? ""}"`
              : `theMove regen still invalid (${recheck.reason}) — shipping with downstream guardrails as backstop`,
            data: {
              originalReason: moveCheck.reason,
              regenVerb: regenContent.theMove?.verb ?? "",
              regenGain: regenContent.theMove?.gain ?? "",
              regenSentence: regenContent.theMove?.sentence ?? "",
            },
          });
        } catch (parseErr) {
          pipeline.push({
            name: "the_move_regen",
            status: "warning",
            latencyMs: Date.now() - moveRegenStart,
            notes: `theMove regen output failed to parse (${parseErr instanceof Error ? parseErr.message : String(parseErr)}) — keeping original draft, shipping with downstream guardrails as backstop`,
          });
        }
      } else {
        pipeline.push({
          name: "the_move_regen",
          status: "warning",
          latencyMs: Date.now() - moveRegenStart,
          notes: `theMove regen returned no text block — keeping original draft`,
        });
      }
    } else {
      pipeline.push({
        name: "the_move_check",
        status: "success",
        latencyMs: 0,
        notes: `theMove passed: "${content.theMove?.sentence ?? ""}"`,
      });
    }
  }

  // Strip banned dashes globally before any further processing.
  // Voice modules forbid em/en/figure dashes — the model still emits them
  // occasionally despite the rules. This belt-and-suspenders pass replaces
  // them with proper punctuation so the rendered email is always clean.
  content = deepStripDashes(content);

  // STAGE: style_pass — spec'd narrow polish (em dash + banned phrases +
  // hedge softening + rhythm). Haiku-based, ~$0.01 per call. Surgical:
  // doesn't rewrite substance, only surface-level violations.
  const styleStart = Date.now();
  try {
    const styled = await runStylePass(client, content, contentType, issueDate);
    content = styled.content;
    totalLatency += Date.now() - styleStart;
    totalInput += styled.inputTokens;
    totalOutput += styled.outputTokens;
    pipeline.push({
      name: "style_pass",
      status: "success",
      latencyMs: Date.now() - styleStart,
      notes: `em-dashes removed: ${styled.emDashesRemoved}, banned phrases: ${styled.bannedPhrasesReplaced.length}, hedges: ${styled.hedgesRemoved}. ${styled.summary}`,
      data: {
        emDashesRemoved: styled.emDashesRemoved,
        bannedPhrasesReplaced: styled.bannedPhrasesReplaced,
        hedgesRemoved: styled.hedgesRemoved,
      },
    });
  } catch (err) {
    pipeline.push({
      name: "style_pass",
      status: "warning",
      latencyMs: Date.now() - styleStart,
      notes: `style_pass failed, shipping unstyled draft: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  // Validate Worth Knowing URLs against research bundle. If the writer
  // hallucinated a URL not in research, do one targeted retry pointing at
  // the specific items that are actually available. Same recovery pattern
  // as the duplicate-URL case — better to ship a corrected issue than fail.
  const researchUrlSet = new Set(research.items.map((r) => r.url));
  const invalidUrlIndices = content.worthKnowing
    .map((w, i) => (researchUrlSet.has(w.sourceUrl) ? -1 : i))
    .filter((i) => i >= 0);
  if (invalidUrlIndices.length === 0) {
    pipeline.push({
      name: "worth_knowing_url_check",
      status: "success",
      notes: "all 3 sourceUrls match research items",
    });
  }
  if (invalidUrlIndices.length > 0) {
    const goodUrls = new Set(
      content.worthKnowing
        .filter((w) => researchUrlSet.has(w.sourceUrl))
        .map((w) => w.sourceUrl),
    );
    const unused = research.items.filter((r) => !goodUrls.has(r.url));
    if (unused.length >= invalidUrlIndices.length) {
      const retryPrompt = `${userPrompt}

(Retry note: the previous draft cited ${invalidUrlIndices.length} URL${invalidUrlIndices.length > 1 ? "s" : ""} that don't appear in the research bundle (invented sources). Every Worth Knowing item's sourceUrl must EXACTLY MATCH one of the URLs in the research array above. Available research items you haven't used yet:
${unused.slice(0, 8).map((u) => `- ${u.source}: ${u.title} (${u.url})`).join("\n")}

Pick from those for the Worth Knowing slots. Use the URL verbatim.)`;
      const retryStart = Date.now();
      const retry = await client.messages.create({
        model: MODEL,
        max_tokens: WRITER_MAX_TOKENS,
        temperature: WRITER_TEMPERATURE,
        system: [
          {
            type: "text",
            text: contentTypeVoicePrompt,
            cache_control: { type: "ephemeral" },
          },
        ],
        messages: [{ role: "user", content: retryPrompt }],
      });
      totalLatency += Date.now() - retryStart;
      totalInput += retry.usage.input_tokens;
      totalOutput += retry.usage.output_tokens;
      const retryBlock = retry.content[0];
      let retrySucceeded = false;
      if (retryBlock && retryBlock.type === "text") {
        try {
          let retryContent = parseContent(retryBlock.text);
          retryContent = deepStripDashes(retryContent);
          // Only accept retry if it produces a valid bundle
          const retryUnknownUrls = retryContent.worthKnowing.filter(
            (w) => !researchUrlSet.has(w.sourceUrl),
          );
          if (retryUnknownUrls.length === 0) {
            content = retryContent;
            retrySucceeded = true;
          }
        } catch {
          // Retry failed — fall through to the validate call below which
          // will throw with the original invalid-URL error.
        }
      }
      pipeline.push({
        name: "worth_knowing_url_check",
        status: retrySucceeded ? "retried" : "warning",
        notes: retrySucceeded
          ? `writer hallucinated ${invalidUrlIndices.length} URL(s); retry produced valid bundle`
          : `writer hallucinated ${invalidUrlIndices.length} URL(s); retry did not recover`,
      });
    }
  }
  // Final repair (NON-FATAL): drop any worth-knowing item still pointing at a
  // URL not in (verified) research, backfilling from unused research items.
  // Never throws — a hallucinated source must not kill the whole issue.
  {
    const before = content.worthKnowing.length;
    const repaired = repairWorthKnowingUrls(content.worthKnowing, research);
    if (repaired.droppedCount > 0 || repaired.backfilledCount > 0) {
      content = { ...content, worthKnowing: repaired.items };
      pipeline.push({
        name: "worth_knowing_repair",
        status: "warning",
        notes: `dropped ${repaired.droppedCount} item(s) with invalid/hallucinated source URLs; backfilled ${repaired.backfilledCount} from verified research (was ${before}, now ${repaired.items.length})`,
        output: {
          dropped: repaired.droppedCount,
          backfilled: repaired.backfilledCount,
          finalCount: repaired.items.length,
        },
      });
    }
  }

  // Worth Knowing distinctness retry: if the writer cited the same story 2-3
  // ways, do one targeted retry pointing at specific UNUSED research items.
  // This used to throw and kill the issue; the new behavior keeps the writer
  // free of negative-constraint noise in the main prompt while still
  // guaranteeing 3 distinct stories ship.
  const dupes = findDuplicateSourceUrls(content.worthKnowing);
  if (dupes.length === 0) {
    pipeline.push({
      name: "worth_knowing_distinctness",
      status: "success",
      notes: "all 3 sourceUrls distinct",
    });
  }
  if (dupes.length > 0) {
    const usedUrls = new Set(content.worthKnowing.map((w) => w.sourceUrl));
    const unused = research.items.filter((r) => !usedUrls.has(r.url));
    if (unused.length >= 1) {
      const retryPrompt = `${userPrompt}

(Retry note: the previous draft used the same sourceUrl in multiple Worth Knowing slots. Each Worth Knowing item must point to a different research item. Suggested replacements drawn from research items you didn't use yet — pick any of these for the duplicated slot(s):
${unused.slice(0, 5).map((u) => `- ${u.source}: ${u.title} (${u.url})`).join("\n")})`;
      const retryStart = Date.now();
      const retry = await client.messages.create({
        model: MODEL,
        max_tokens: WRITER_MAX_TOKENS,
        temperature: WRITER_TEMPERATURE,
        system: [
          {
            type: "text",
            text: contentTypeVoicePrompt,
            cache_control: { type: "ephemeral" },
          },
        ],
        messages: [{ role: "user", content: retryPrompt }],
      });
      totalLatency += Date.now() - retryStart;
      totalInput += retry.usage.input_tokens;
      totalOutput += retry.usage.output_tokens;
      const retryBlock = retry.content[0];
      let dupeRetrySucceeded = false;
      if (retryBlock && retryBlock.type === "text") {
        try {
          let retryContent = parseContent(retryBlock.text);
          retryContent = deepStripDashes(retryContent);
          // Accept the retry only if every URL is real research AND distinct.
          const researchUrlSet2 = new Set(research.items.map((r) => r.url));
          const allValid = retryContent.worthKnowing.every((w) =>
            researchUrlSet2.has(w.sourceUrl),
          );
          if (allValid && findDuplicateSourceUrls(retryContent.worthKnowing).length === 0) {
            content = retryContent;
            dupeRetrySucceeded = true;
          }
        } catch {
          // Retry parse failed — keep the original (with dupes). Better to
          // ship the issue with one repeated URL than fail the whole send.
        }
      }
      pipeline.push({
        name: "worth_knowing_distinctness",
        status: dupeRetrySucceeded ? "retried" : "warning",
        notes: dupeRetrySucceeded
          ? `writer used ${dupes.length} duplicate URL(s); retry produced distinct bundle`
          : `writer used ${dupes.length} duplicate URL(s); retry did not recover, shipping with duplicates`,
      });
    }
  }

  // STAGE: the_number_source_check — HARD RULE. The Number's stat is a
  // factual claim and must carry a source URL that matches one of the
  // verified research items. If the writer left it blank or pointed at a
  // URL not in (verified) research, do one targeted retry; if that fails,
  // backfill from the best available research item so we never ship an
  // unsourced Number.
  {
    const researchUrls = new Map(research.items.map((r) => [r.url, r]));
    const num = content.openingTrifecta.theNumber;
    const sourcedOk = num.sourceUrl !== "" && researchUrls.has(num.sourceUrl);
    if (sourcedOk) {
      pipeline.push({
        name: "the_number_source_check",
        status: "success",
        notes: `The Number sourced to ${num.sourceName} (${num.sourceUrl})`,
      });
    } else {
      // Targeted retry: ask the writer to attach a real research URL to the stat.
      const availableForNumber = research.items
        .slice(0, 8)
        .map((r) => `- ${r.source}: ${r.title} (${r.url})`)
        .join("\n");
      const numberRetryPrompt = `${userPrompt}

(Retry note: theNumber.sourceUrl was ${num.sourceUrl === "" ? "MISSING" : `"${num.sourceUrl}" which is not a real research URL`}. The Number's stat MUST be backed by one of these verified research items — set theNumber.sourceUrl to the exact URL (verbatim) and theNumber.sourceName to the publisher. If the current stat can't be tied to one of these, change the stat to one that can:
${availableForNumber})`;
      const numRetryStart = Date.now();
      let numberFixed = false;
      try {
        const numRetry = await client.messages.create({
          model: MODEL,
          max_tokens: WRITER_MAX_TOKENS,
          temperature: WRITER_TEMPERATURE,
          system: [{ type: "text", text: contentTypeVoicePrompt, cache_control: { type: "ephemeral" } }],
          messages: [{ role: "user", content: numberRetryPrompt }],
        });
        totalLatency += Date.now() - numRetryStart;
        totalInput += numRetry.usage.input_tokens;
        totalOutput += numRetry.usage.output_tokens;
        const numRetryBlock = numRetry.content[0];
        if (numRetryBlock && numRetryBlock.type === "text") {
          const retried = deepStripDashes(parseContent(numRetryBlock.text));
          const rn = retried.openingTrifecta.theNumber;
          if (rn.sourceUrl !== "" && researchUrls.has(rn.sourceUrl)) {
            content = retried;
            numberFixed = true;
          }
        }
      } catch {
        // fall through to backfill
      }

      if (numberFixed) {
        pipeline.push({
          name: "the_number_source_check",
          status: "retried",
          latencyMs: Date.now() - numRetryStart,
          notes: `The Number was unsourced; retry attached a verified source (${content.openingTrifecta.theNumber.sourceName})`,
        });
      } else {
        // Backfill: attach the first verified research item as the source so
        // the Number is never unsourced. Flag for human review.
        const fallback = research.items[0];
        if (fallback) {
          content = {
            ...content,
            openingTrifecta: {
              ...content.openingTrifecta,
              theNumber: {
                ...content.openingTrifecta.theNumber,
                sourceUrl: fallback.url,
                sourceName: fallback.source,
              },
            },
          };
          pipeline.push({
            name: "the_number_source_check",
            status: "warning",
            latencyMs: Date.now() - numRetryStart,
            notes: `The Number was unsourced and retry failed; backfilled source to ${fallback.source} (${fallback.url}) — VERIFY the stat actually comes from this source`,
          });
        } else {
          pipeline.push({
            name: "the_number_source_check",
            status: "warning",
            latencyMs: Date.now() - numRetryStart,
            notes: `The Number is unsourced and no research item available to backfill — flagged for human review`,
          });
        }
      }
    }
  }

  // STAGE: editor_pass — spec'd substantive editorial review with revision
  // loop. Sonnet evaluates voice integrity, framework honesty, earned-line
  // presence, strong close, content-type-specific structural beats.
  // Up to 2 iterations before forced approve_with_concerns.
  //
  // The repetition context (recent WK headlines + main headlines + phrase
  // over-use counts on the CURRENT draft) is loaded ONCE before the loop
  // and fed to every editor iteration — so revisions see the same "avoid"
  // list. Phrase counts are recomputed each iteration because the draft
  // changes between iterations.
  const recentWKHeadlines = db
    ? await loadRecentWorthKnowingItems(db, issueDate, 45).catch(() => [])
    : [];
  const recentMainHeadlines = recentTopics.slice(0, 12).map((h, i) => ({
    issueDate: `-${i + 1}`,
    headline: h,
  }));

  // 3 iters so we get: general revision (iter 1), focused variant (iter 2),
  // and one more pass with any remaining focused flag (iter 3). 2 iters
  // meant anchor-repetition issues shipped with warning because the second
  // iter ran the same general prompt that failed on iter 1.
  // Capped from 3 → 1 on 2026-10-22. Same reason as voice-review sharpen
  // and persona_revision caps earlier today — pipeline keeps timing out
  // at Vercel's edge even with Fluid Compute. Each editor iteration is
  // a Sonnet editor + optional Sonnet revision = 20-60s. Three sequential
  // iterations ate ~60-180s of a ~5-min budget. Single pass still catches
  // most issues; remaining ones ship as pending_review_with_warnings.
  const MAX_EDITOR_ITERATIONS = 1;
  let editorFinalVerdict: string = "no_verdict";
  let editorIterationsUsed = 0;
  for (let iter = 1; iter <= MAX_EDITOR_ITERATIONS; iter++) {
    editorIterationsUsed = iter;
    const editorStart = Date.now();
    try {
      const overusedPhrases = findOverusedPhrases(collectDraftBodyText(content), 3);
      const editor = await runEditorPass(
        client,
        content,
        contentType,
        issueDate,
        iter,
        MAX_EDITOR_ITERATIONS,
        { overusedPhrases, recentWorthKnowingHeadlines: recentWKHeadlines, recentMainHeadlines },
      );
      totalLatency += editor.latencyMs;
      totalInput += editor.inputTokens;
      totalOutput += editor.outputTokens;

      if (editor.verdict === "approve" || editor.verdict === "approve_with_concerns") {
        // Use the approved draft if the editor provided one (lightly polished),
        // otherwise keep current content.
        if (editor.approvedDraft) {
          content = deepStripDashes(editor.approvedDraft);
        }
        pipeline.push({
          name: "editor_pass",
          status: editor.verdict === "approve" ? "success" : "warning",
          latencyMs: Date.now() - editorStart,
          notes: `iter ${iter}/${MAX_EDITOR_ITERATIONS} verdict=${editor.verdict}: ${editor.summary}${editor.specificFlags.length > 0 ? ` (${editor.specificFlags.length} flags)` : ""}`,
          data: { verdict: editor.verdict, flagCount: editor.specificFlags.length },
        });
        editorFinalVerdict = editor.verdict;
        break;
      }

      // Revision needed — re-run writer with editor feedback
      const revisionRequest =
        editor.verdict === "revise"
          ? editor.revisionRequest ?? ""
          : `Rewrite the ${editor.rewriteSection ?? "flagged"} section. Instructions: ${editor.rewriteInstructions ?? ""}`;

      if (!revisionRequest) {
        pipeline.push({
          name: "editor_pass",
          status: "warning",
          latencyMs: Date.now() - editorStart,
          notes: `iter ${iter} verdict=${editor.verdict} but no revision text; shipping as-is`,
        });
        break;
      }

      // Iter 1 uses the general-purpose revision prompt. Iter 2 inspects
      // what the editor flagged and switches to a FOCUSED variant whose
      // prompt is tuned for that specific failure mode. Previously iter 2
      // was just a replay of iter 1's prompt, which is why anchor-repetition
      // kept slipping through — the "apply the revisions" prompt the model
      // already tried isn't going to produce a different result.
      const variant: RevisionVariant =
        iter === 1 ? "general" : pickRevisionVariant(revisionRequest, editor.specificFlags);

      pipeline.push({
        name: "editor_pass",
        status: "retried",
        latencyMs: Date.now() - editorStart,
        notes: `iter ${iter}/${MAX_EDITOR_ITERATIONS} verdict=${editor.verdict}: ${editor.summary}. Running revision (variant=${variant}).`,
      });

      const revStart = Date.now();
      const revised = await runEditorRevision(
        client,
        content,
        revisionRequest,
        editor.specificFlags,
        variant,
      );
      totalLatency += revised.latencyMs;
      totalInput += revised.inputTokens;
      totalOutput += revised.outputTokens;

      if (revised.content) {
        content = revised.content;
        editorFinalVerdict = `${editor.verdict}_revised_iter${iter}_${variant}`;
        pipeline.push({
          name: "editor_revision",
          status: "retried",
          latencyMs: Date.now() - revStart,
          notes: `applied editor's revision instructions (variant=${variant})`,
        });
      } else {
        pipeline.push({
          name: "editor_revision",
          status: "warning",
          latencyMs: Date.now() - revStart,
          notes: `revision call failed to parse, keeping current draft`,
        });
        break;
      }
    } catch (err) {
      pipeline.push({
        name: "editor_pass",
        status: "warning",
        latencyMs: Date.now() - editorStart,
        notes: `editor_pass error: ${err instanceof Error ? err.message : String(err)}`,
      });
      editorFinalVerdict = `error_iter${iter}`;
      break;
    }
  }
  // ─── editor_gate ──────────────────────────────────────────────────────────
  // Explicit decision record: did the editor loop terminate by approval, by
  // exhausting iterations, or by error?
  {
    const exhausted = editorIterationsUsed >= MAX_EDITOR_ITERATIONS && !editorFinalVerdict.startsWith("approve");
    const passed = editorFinalVerdict === "approve";
    const gateStatus: PipelineStageRecord["status"] = passed
      ? "success"
      : exhausted
        ? "warning"
        : "warning";
    pipeline.push({
      name: "editor_gate",
      status: gateStatus,
      notes: passed
        ? `editor approved on iter ${editorIterationsUsed}`
        : exhausted
          ? `exhausted ${MAX_EDITOR_ITERATIONS} editor iterations without clean approve (final: ${editorFinalVerdict}); shipping anyway`
          : `editor loop ended early (final: ${editorFinalVerdict})`,
      input: {
        maxIterations: MAX_EDITOR_ITERATIONS,
        iterationsUsed: editorIterationsUsed,
      },
      output: {
        finalVerdict: editorFinalVerdict,
        decision: passed ? "proceed" : "proceed_with_warning",
        reason: passed
          ? "clean approval"
          : exhausted
            ? "iterations exhausted, accepting current draft"
            : "loop ended without approval",
      },
    });
  }

  // STAGE: anchor_surgeon — post-gen fixer that actually brings anchor-phrase
  // counts under the cap. Editor variant-revision reliably IDENTIFIES overuse
  // but doesn't reliably FIX it: full-draft rewrites dilute the brief. The
  // surgeon takes a different kind of call: deterministic counts, then one
  // narrow Haiku pass per over-used phrase on only the affected paragraphs.
  // Runs only when the editor shipped with warnings (success case: skip).
  const surgeonStart = Date.now();
  try {
    const { runAnchorSurgeon } = await import("./editor-surgeon");
    const result = await runAnchorSurgeon(client, content, { maxPhrases: 4 });
    if (result.skippedReason) {
      pipeline.push({
        name: "anchor_surgeon",
        status: "skipped",
        latencyMs: Date.now() - surgeonStart,
        notes: `no phrase exceeded cap (${result.skippedReason})`,
      });
    } else {
      content = result.content;
      totalInput += result.inputTokens;
      totalOutput += result.outputTokens;
      totalLatency += Date.now() - surgeonStart;
      const brought = result.passes.filter((p) => p.after <= 3).length;
      const total = result.passes.length;
      pipeline.push({
        name: "anchor_surgeon",
        status: brought === total ? "retried" : "warning",
        latencyMs: Date.now() - surgeonStart,
        notes: result.passes
          .map((p) => `"${p.phrase}" ${p.before}→${p.after} (${p.paragraphsChanged} paragraphs)`)
          .join("; "),
        data: { passes: result.passes },
      });
    }
  } catch (err) {
    pipeline.push({
      name: "anchor_surgeon",
      status: "warning",
      latencyMs: Date.now() - surgeonStart,
      notes: `surgeon threw, draft unchanged: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  // STAGE: fact_check — verify every factual claim against original research.
  // Catches stat mismatches, cross-contamination, unsourced claims,
  // anonymization failures. Three verdicts:
  //  - pass: ship as-is
  //  - fix_required: use the fixedDraft auto-correction
  //  - reject: ship with warning (we don't loop back to writer; ship with flag)
  const factCheckStart = Date.now();
  try {
    const factResult = await runFactCheck(client, content, research, issueDate);
    totalLatency += factResult.latencyMs;
    totalInput += factResult.inputTokens;
    totalOutput += factResult.outputTokens;

    if (factResult.verdict === "fix_required" && factResult.fixedDraft) {
      content = deepStripDashes(factResult.fixedDraft);
      // 2026-11-06: verify the flagged claims are ACTUALLY gone after the
      // auto-correct. Previously the code trusted the LLM-returned fixedDraft
      // blindly — a draft where the LLM returned a near-identical "fix" that
      // left the fabricated details intact (e.g. "Schwab study of 3,400
      // declined recommendations" survived a fix_required pass with the
      // pipeline noting "5 issue(s) auto-corrected"). Now we scan the
      // post-fix content for each issue's claimInDraft text — if ANY
      // survives, demote the stage to warning so downstream flows know the
      // auto-fix didn't actually resolve the facts.
      const contentBlob = JSON.stringify(content).toLowerCase();
      const survivedClaims = factResult.issues.filter((issue) => {
        const claim = (issue.claimInDraft || "").trim().toLowerCase();
        if (claim.length < 8) return false;
        // Take a fingerprint of the claim (first ~40 chars) — if it's still
        // in the content verbatim, the auto-fix didn't remove it.
        const fingerprint = claim.slice(0, 40);
        return contentBlob.includes(fingerprint);
      });
      const survivedHigh = survivedClaims.filter((i) => i.severity === "high");
      if (survivedHigh.length > 0) {
        // 2026-12-15: a surviving HIGH claim (fabricated named person/quote/stat) must not ship.
        pipeline.push({ name: "fact_check", status: "failed", latencyMs: Date.now() - factCheckStart, notes: `HARD STOP: ${survivedHigh.length} high-severity claim(s) still present after auto-correct. First: "${survivedHigh[0]?.claimInDraft?.slice(0, 140) ?? "?"}"`, data: { verdict: factResult.verdict, survivedIssues: survivedHigh.map((i) => ({ section: i.section, claimSnippet: i.claimInDraft?.slice(0, 160) ?? "", severity: i.severity })) } });
        throw new Error(`fact_check_hard_stop: ${survivedHigh.length} fabricated high-severity claim(s) survived auto-correct: ${survivedHigh.map((i) => i.claimInDraft?.slice(0, 80)).join(" | ")}`);
      }
      if (survivedClaims.length > 0) {
        pipeline.push({
          name: "fact_check",
          status: "warning",
          latencyMs: Date.now() - factCheckStart,
          notes: `verdict=fix_required, ${factResult.issues.length} issue(s) flagged BUT ${survivedClaims.length} claim fingerprint(s) still present after auto-correct — the LLM returned a fix that didn't actually remove the flagged text. Needs human review. First survivor: "${survivedClaims[0]?.claimInDraft?.slice(0, 120) ?? "?"}"`,
          data: {
            verdict: factResult.verdict,
            issueCount: factResult.issues.length,
            survivedCount: survivedClaims.length,
            survivedIssues: survivedClaims.map((i) => ({
              section: i.section,
              claimSnippet: i.claimInDraft?.slice(0, 160) ?? "",
              severity: i.severity,
            })),
          },
        });
      } else {
        pipeline.push({
          name: "fact_check",
          status: "retried",
          latencyMs: Date.now() - factCheckStart,
          notes: `verdict=fix_required, ${factResult.issues.length} issue(s) auto-corrected and verified removed from content. ${factResult.summary}`,
          data: { verdict: factResult.verdict, issueCount: factResult.issues.length },
        });
      }
    } else if (factResult.verdict === "fix_required" && !factResult.fixedDraft) {
      // LLM said "fix_required" but didn't return a fixedDraft. The old code
      // silently fell through to the pass branch — now log a warning so
      // downstream flows know fact_check could not apply its own fix.
      pipeline.push({
        name: "fact_check",
        status: "warning",
        latencyMs: Date.now() - factCheckStart,
        notes: `verdict=fix_required BUT the LLM returned no fixedDraft — ${factResult.issues.length} issue(s) flagged with no auto-correction applied. Needs human review. ${factResult.summary}`,
        data: {
          verdict: factResult.verdict,
          issueCount: factResult.issues.length,
          issues: factResult.issues.slice(0, 5),
        },
      });
    } else if (factResult.verdict === "reject") {
      // 2026-12-15: reject means fabricated names/quotes/stats. Do not ship it.
      pipeline.push({
        name: "fact_check",
        status: "failed",
        latencyMs: Date.now() - factCheckStart,
        notes: `HARD STOP: verdict=reject (${factResult.issues.length} high-severity issues). ${factResult.summary}`,
        data: { verdict: factResult.verdict, issueCount: factResult.issues.length, issues: factResult.issues },
      });
      throw new Error(`fact_check_hard_stop: reject — ${factResult.issues.slice(0, 3).map((i) => i.claimInDraft?.slice(0, 80)).join(" | ")}`);
    } else {
      pipeline.push({
        name: "fact_check",
        status: "success",
        latencyMs: Date.now() - factCheckStart,
        notes: `verdict=pass, ${factResult.verifiedClaims} claims verified. ${factResult.summary}`,
        data: { verdict: factResult.verdict, verifiedClaims: factResult.verifiedClaims },
      });
    }
  } catch (err) {
    pipeline.push({
      name: "fact_check",
      status: "warning",
      latencyMs: Date.now() - factCheckStart,
      notes: `fact_check failed: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  // STAGE: persona_panel — 10 calibrated audience personas read the issue in
  // parallel. Each produces open/read/click/reply/forward/unsubscribe
  // probabilities + love rating + voice fit + flags + persona-voice reaction.
  // ~$0.05-0.10 total (10 Haiku calls). Score aggregator computes pass/fail.
  //
  // GATING: if verdict=fail and we have revision budget, run a persona-driven
  // editor_revision pass that addresses specific complaints, then re-run the
  // panel ONCE to confirm. Max 1 revision (cost-bounded).
  let panelResult: ScoreAggregateResult | null = null;
  let panelEvaluations: Awaited<ReturnType<typeof runPersonaPanel>>["evaluations"] = [];
  const panelStart = Date.now();
  try {
    const panel = await runPersonaPanel(client, content, contentType, issueDate);
    totalLatency += panel.maxLatencyMs;
    totalInput += panel.totalInputTokens;
    totalOutput += panel.totalOutputTokens;
    panelEvaluations = panel.evaluations;

    if (panel.evaluations.length === 0) {
      pipeline.push({
        name: "persona_panel",
        status: "failed",
        latencyMs: Date.now() - panelStart,
        notes: `all 10 persona evaluations failed`,
      });
    } else {
      panelResult = scoreAggregate(panel.evaluations, contentType);
      pipeline.push({
        name: "persona_panel",
        status: panel.failedCount === 0 ? "success" : "warning",
        latencyMs: Date.now() - panelStart,
        notes: `${panel.evaluations.length}/10 personas evaluated (${panel.failedCount} failed). ${panelResult.summary}`,
        data: {
          evaluations: panel.evaluations.length,
          failed: panel.failedCount,
          loveRate: panelResult.metrics.loveRate,
          shareRate: panelResult.metrics.shareRate,
          weightedUnsubscribeProb: panelResult.metrics.weightedUnsubscribeProb,
          voiceFitAvg: panelResult.metrics.voiceFitAvg,
        },
      });

      pipeline.push({
        name: "score_aggregate",
        status: panelResult.verdict === "pass" ? "success" : "warning",
        notes: `verdict=${panelResult.verdict}. ${panelResult.hardStops.length > 0 ? `Hard stops: ${panelResult.hardStops.join("; ")}` : "no hard stops"}`,
        data: {
          verdict: panelResult.verdict,
          metrics: panelResult.metrics,
          benchmarks: panelResult.benchmarks,
          benchmarkResults: panelResult.benchmarkResults,
          hardStops: panelResult.hardStops,
          perPersona: panelResult.perPersonaSummary,
        },
      });
    }
  } catch (err) {
    pipeline.push({
      name: "persona_panel",
      status: "warning",
      latencyMs: Date.now() - panelStart,
      notes: `persona_panel error: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  // ─── persona_gate ────────────────────────────────────────────────────────
  // Per spec `04_content_pipeline.spec.md:708`: `while (!qualityResult.passed
  // && revisionCycle < 3)`. The spec's "passed" is binary — ALL benchmarks
  // met, no hard stops. Anything else triggers the revision loop, regardless
  // of whether it's pass_with_concerns (1 miss) or fail (2+ misses).
  if (panelResult && panelEvaluations.length > 0) {
    const verdict = panelResult.verdict;
    if (verdict === "pass") {
      pipeline.push({
        name: "persona_gate",
        status: "success",
        notes: `verdict=pass → shipping as-is`,
        input: { verdict, metrics: panelResult.metrics, benchmarks: panelResult.benchmarks },
        output: { decision: "proceed", reason: "all benchmarks met" },
      });
    } else if (panelResult.hardStops.length > 0) {
      // Hard stops mean catastrophic — skip revision, ship with warning so
      // we can debug the persona behaviour rather than mask it.
      pipeline.push({
        name: "persona_gate",
        status: "warning",
        notes: `verdict=fail with hard stops → shipping with warning (no revision will help)`,
        input: { verdict, hardStops: panelResult.hardStops },
        output: {
          decision: "proceed_with_warning",
          reason: `hard stops present: ${panelResult.hardStops.join("; ")}`,
        },
      });
    } else {
      // verdict is pass_with_concerns OR fail with no hard stops → run the
      // spec'd quality-gate revision loop, up to 3 cycles per
      // `04_content_pipeline.spec.md:708`. Each cycle:
      //   1. Build revision recommendations from current panel feedback
      //   2. Apply persona-driven revision
      //   3. Re-run persona panel
      //   4. If pass, exit; otherwise loop.
      // Capped from 3 → 1 on 10-16 because the full pipeline hit Vercel's
      // ~300s serverless timeout on regen calls. Each revision cycle is
      // one Sonnet revision + a 10-Haiku persona panel re-run → 25-45s.
      // Three cycles in series ate up to 2+ minutes of a 5-minute budget.
      // Cap at 1 cycle: still allows one correction pass; if that doesn't
      // reach "pass" the issue ships as "pending_review_with_warnings"
      // (same spec terminal state as exhausting 3 cycles would have given).
      const MAX_REVISION_CYCLES = 1;
      pipeline.push({
        name: "persona_gate",
        status: "retried",
        notes: `verdict=fail (no hard stops) → entering revision loop (up to ${MAX_REVISION_CYCLES} cycles per spec)`,
        input: { verdict, metrics: panelResult.metrics, benchmarks: panelResult.benchmarks },
        output: {
          decision: "revise_with_loop",
          reason: `soft fail — multiple benchmarks missed; running up to ${MAX_REVISION_CYCLES} revision cycles`,
          initialMetrics: panelResult.metrics,
        },
      });

      let revisionCycle = 0;
      let lastMetrics = panelResult.metrics;
      while (panelResult.verdict !== "pass" && revisionCycle < MAX_REVISION_CYCLES) {
        revisionCycle++;
        const cycleStart = Date.now();
        const promptBuild = buildPersonaRevisionPrompt(panelEvaluations, panelResult);
        // Augment the revision request with the spec's structured
        // revision_recommendations field (built from benchmarks + flags +
        // low-love reactions). This is what the spec passes to the editor
        // block on each revision cycle.
        const combinedRevisionRequest = `${promptBuild.revisionRequest}

## Structured revision_recommendations (from score_aggregator, per spec)

${panelResult.revisionRecommendations.map((r) => `- ${r}`).join("\n")}

## Common flags (CONSIDER priority — address this cycle)

${panelResult.commonFlags
  .filter((f) => f.priority === "CONSIDER")
  .map((f) => `- "${f.trigger}" (raised by ${f.personas.length} personas: ${f.personas.join(", ")})`)
  .join("\n") || "(none)"}`;

        let revisedOk = false;
        try {
          const revised = await runPersonaRevision(client, content, combinedRevisionRequest);
          totalLatency += revised.latencyMs;
          totalInput += revised.inputTokens;
          totalOutput += revised.outputTokens;
          if (revised.content) {
            content = revised.content;
            revisedOk = true;
            pipeline.push({
              name: `persona_revision_cycle${revisionCycle}`,
              status: "retried",
              latencyMs: Date.now() - cycleStart,
              notes: `cycle ${revisionCycle}/${MAX_REVISION_CYCLES}: applied persona-driven revision (${promptBuild.prioritizedFixes.length} fixes + ${panelResult.revisionRecommendations.length} structured recs)`,
              input: {
                cycle: revisionCycle,
                prioritizedFixes: promptBuild.prioritizedFixes,
                revisionRecommendations: panelResult.revisionRecommendations,
                considerFlags: panelResult.commonFlags
                  .filter((f) => f.priority === "CONSIDER")
                  .map((f) => f.trigger),
              },
              output: { reviseStatus: "applied" },
            });
          } else {
            pipeline.push({
              name: `persona_revision_cycle${revisionCycle}`,
              status: "warning",
              latencyMs: Date.now() - cycleStart,
              notes: `cycle ${revisionCycle}: revision call failed to parse; keeping prior draft and exiting loop`,
            });
            break;
          }
        } catch (err) {
          pipeline.push({
            name: `persona_revision_cycle${revisionCycle}`,
            status: "warning",
            latencyMs: Date.now() - cycleStart,
            notes: `cycle ${revisionCycle} revision error: ${err instanceof Error ? err.message : String(err)} — exiting loop`,
          });
          break;
        }

        if (!revisedOk) break;

        // Re-run persona panel after this cycle's revision
        const recheckStart = Date.now();
        try {
          const recheck = await runPersonaPanel(client, content, contentType, issueDate);
          totalLatency += recheck.maxLatencyMs;
          totalInput += recheck.totalInputTokens;
          totalOutput += recheck.totalOutputTokens;
          if (recheck.evaluations.length > 0) {
            const recheckResult = scoreAggregate(recheck.evaluations, contentType);
            const deltaLove = recheckResult.metrics.loveRate - lastMetrics.loveRate;
            const deltaShare = recheckResult.metrics.shareRate - lastMetrics.shareRate;
            panelEvaluations = recheck.evaluations;
            panelResult = recheckResult;
            lastMetrics = recheckResult.metrics;
            pipeline.push({
              name: `persona_panel_cycle${revisionCycle}`,
              status:
                recheckResult.verdict === "pass"
                  ? "success"
                  : recheckResult.verdict === "pass_with_concerns"
                    ? "warning"
                    : "warning",
              latencyMs: Date.now() - recheckStart,
              notes: `cycle ${revisionCycle}/${MAX_REVISION_CYCLES} post-revision verdict=${recheckResult.verdict}. ${recheckResult.summary}`,
              input: { cycle: revisionCycle },
              output: {
                verdict: recheckResult.verdict,
                metrics: recheckResult.metrics,
                deltaLoveRate: deltaLove,
                deltaShareRate: deltaShare,
                improved: recheckResult.metrics.loveRate > lastMetrics.loveRate || recheckResult.verdict === "pass",
              },
            });
          } else {
            pipeline.push({
              name: `persona_panel_cycle${revisionCycle}`,
              status: "warning",
              latencyMs: Date.now() - recheckStart,
              notes: `cycle ${revisionCycle}: recheck produced zero evaluations — exiting loop`,
            });
            break;
          }
        } catch (err) {
          pipeline.push({
            name: `persona_panel_cycle${revisionCycle}`,
            status: "warning",
            latencyMs: Date.now() - recheckStart,
            notes: `cycle ${revisionCycle} recheck failed: ${err instanceof Error ? err.message : String(err)} — exiting loop`,
          });
          break;
        }
      }

      // Loop terminated — log final cycle outcome
      pipeline.push({
        name: "persona_revision_loop_end",
        status: panelResult.verdict === "pass" ? "success" : "warning",
        notes:
          panelResult.verdict === "pass"
            ? `revision loop converged on cycle ${revisionCycle}/${MAX_REVISION_CYCLES} (verdict=pass)`
            : revisionCycle >= MAX_REVISION_CYCLES
              ? `exhausted ${MAX_REVISION_CYCLES} revision cycles, final verdict=${panelResult.verdict} (will mark pending_review_with_warnings per spec)`
              : `loop exited early on cycle ${revisionCycle} due to revision/recheck error`,
        input: { maxCycles: MAX_REVISION_CYCLES, cyclesUsed: revisionCycle },
        output: {
          finalVerdict: panelResult.verdict,
          finalMetrics: panelResult.metrics,
        },
      });
    }
  }

  // Headline pattern check: THREE gates. (1) ban-regex match. (2) prize-carry
  // soft gate from theMove.sentence. (3) Round-7 shape-rotation ban: if this
  // issue's headline shape matches any of the last 3 issues' shapes, reject
  // and rewrite with instruction to pick a DIFFERENT shape. All three route
  // to the same Haiku rewrite path with the reason surfaced; up to 3 attempts.
  try {
    const headlineBan = headlineBanMatch(content.headline);
    const carriesPrize = headlineCarriesPrize(content.headline, content.theMove);
    const currentShape = classifyHeadlineShape(content.headline);
    const recentShapes = recentTopics.slice(0, 3).map((h) => ({ h, shape: classifyHeadlineShape(h) }));
    const sameShapeRepeat = recentShapes.find((r) => r.shape === currentShape && currentShape !== "other");
    const triggerReason: { kind: "ban" | "weak_prize" | "shape_repeat" | "ok"; detail: string } =
      headlineBan ? { kind: "ban", detail: `matches "${headlineBan.name}"` }
      : !carriesPrize ? { kind: "weak_prize", detail: "headline carries no prize element from theMove.sentence (no $/multiple/%/timeline/unclaim-frame/why-mechanism)" }
      : sameShapeRepeat ? { kind: "shape_repeat", detail: `headline shape "${currentShape}" also used by recent issue "${sameShapeRepeat.h}" — pick a DIFFERENT shape (allowed: ${(['per-client-prize-range','prize-waiting','quantified-distance','captured-win','time-to-payoff','mechanism-why','unlock','instructional'] as HeadlineShape[]).filter((s) => !recentShapes.some((r) => r.shape === s)).join(", ") || "any shape except the one above"})` }
      : { kind: "ok", detail: "" };
    if (triggerReason.kind === "ok") {
      pipeline.push({
        name: "headline_check",
        status: "success",
        notes: `headline passes both gates: "${content.headline}"`,
      });
    }
    if (triggerReason.kind !== "ok") {
      const contextSummary = content.firstPull.paragraphs[0] ?? content.headline;
      const originalHeadline = content.headline;
      let rewritten: string | null = null;
      let reasonForRewriter = triggerReason.detail;
      let headlineAttempts = 0;
      for (let attempt = 0; attempt < 3; attempt++) {
        headlineAttempts++;
        const result = await rewriteBannedHeadline(
          client,
          issueDate,
          content.headline,
          reasonForRewriter,
          recentTopics,
          contextSummary,
          content.theMove?.sentence,
        );
        totalInput += result.inputTokens;
        totalOutput += result.outputTokens;
        totalLatency += result.latencyMs;
        const newMatch = headlineBanMatch(result.headline);
        const newCarriesPrize = headlineCarriesPrize(result.headline, content.theMove);
        const newShape = classifyHeadlineShape(result.headline);
        const newShapeRepeat = recentShapes.find((r) => r.shape === newShape && newShape !== "other");
        if (!newMatch && newCarriesPrize && !newShapeRepeat) {
          rewritten = result.headline;
          break;
        }
        reasonForRewriter = newMatch
          ? `matches "${newMatch.name}"`
          : newShapeRepeat
            ? `shape "${newShape}" still matches recent "${newShapeRepeat.h}" — pick a DIFFERENT shape (allowed: ${(['per-client-prize-range','prize-waiting','quantified-distance','captured-win','time-to-payoff','mechanism-why','unlock','instructional'] as HeadlineShape[]).filter((s) => !recentShapes.some((r) => r.shape === s)).join(", ")})`
            : "headline carries no prize element from theMove.sentence (no $/multiple/%/timeline/unclaim-frame/why-mechanism) — carry a specific prize from theMove";
      }
      if (rewritten) {
        content = deepStripDashes({ ...content, headline: rewritten });
        pipeline.push({
          name: "headline_check",
          status: "retried",
          notes: `original "${originalHeadline}" (${triggerReason.kind}: ${triggerReason.detail}); Haiku rewrite (${headlineAttempts} attempts) → "${rewritten}"`,
        });
      } else {
        pipeline.push({
          name: "headline_check",
          status: "warning",
          notes: `original "${originalHeadline}" (${triggerReason.kind}: ${triggerReason.detail}); ${headlineAttempts} rewrites also failed, shipping original`,
        });
      }
    }
  } catch (err) {
    pipeline.push({
      name: "headline_check",
      status: "warning",
      notes: `headline_check threw, shipping original "${content.headline}": ${err instanceof Error ? err.message : String(err)}`,
    });
  }
  // If all 3 rewrites still matched a banned pattern (or the whole check
  // threw), we fall through here with the original headline — at least the
  // rest of the content ships.

  if (
    recentVerses.length === 0 ||
    !verseConflictsWithRecent(content.ancientTruth.reference, recentVerses)
  ) {
    pipeline.push({
      name: "verse_swap",
      status: "skipped",
      notes: `verse "${content.ancientTruth.reference}" not in ban list (${recentVerses.length} recent verses tracked)`,
    });
  }
  if (
    recentVerses.length > 0 &&
    verseConflictsWithRecent(content.ancientTruth.reference, recentVerses)
  ) {
    const originalVerse = content.ancientTruth.reference;
    const banned = [...recentVerses, content.ancientTruth.reference];
    // Escalate temperature on each retry to shake Haiku out of mode-collapse
    // when the ban list is large. From attempt 3 onward, also force a
    // non-Proverbs book — Haiku tends to mode-collapse on the same Proverbs
    // verse repeatedly when bumping temperature alone doesn't help.
    const temps = [0.6, 0.8, 0.9, 1.0, 1.0];
    let swap: Awaited<ReturnType<typeof swapBannedVerse>> | null = null;
    try {
      for (let attempt = 0; attempt < temps.length; attempt++) {
        const result = await swapBannedVerse(
          client,
          issueDate,
          content.headline,
          content.firstPull.paragraphs[0] ?? content.headline,
          banned,
          temps[attempt],
          attempt >= 2, // forceNonProverbs from attempt 3 onward
        );
        totalInput += result.inputTokens;
        totalOutput += result.outputTokens;
        totalLatency += result.latencyMs;
        if (!verseConflictsWithRecent(result.reference, banned)) {
          swap = result;
          break;
        }
        banned.push(result.reference);
      }
    } catch (err) {
      // Haiku swap errored past the retry loop — ship the writer's
      // original verse rather than fail the issue. One repeat verse in
      // 125 is better than no issue going out.
      pipeline.push({
        name: "verse_swap",
        status: "warning",
        notes: `verse_swap threw, shipping original "${originalVerse}": ${err instanceof Error ? err.message : String(err)}`,
      });
    }

    // If all 5 retries still picked a banned verse, ship the writer's original
    // pick rather than fail the entire issue. A repeated verse in one issue out
    // of 125 is far less bad than no issue going out at all. Log so we can
    // monitor frequency — if this fires often, we tighten the swap prompt
    // further or curate a known-safe verse pool.
    if (!swap) {
      console.warn(
        `[daily-grind] verse swap exhausted after ${temps.length} attempts — shipping original verse "${content.ancientTruth.reference}". Banned candidates: ${banned.join(", ")}`,
      );
      pipeline.push({
        name: "verse_swap",
        status: "warning",
        notes: `"${originalVerse}" in ban list; ${temps.length} Haiku swaps also picked banned verses, shipping original`,
      });
    } else {
      pipeline.push({
        name: "verse_swap",
        status: "retried",
        notes: `"${originalVerse}" in ban list → Haiku picked "${swap.reference}"`,
      });
      content.ancientTruth = deepStripDashes({
        verse: swap.verse,
        reference: swap.reference,
        application: swap.application,
      });
    }
  }

  return {
    content,
    inputTokens: totalInput,
    outputTokens: totalOutput,
    latencyMs: totalLatency,
    panelResult,
  };
}

// ─── Public ─────────────────────────────────────────────────────────────────

export async function generateDailyGrindIssue(opts: {
  issueDate: string;
  recentTopics?: string[];
  recentVerses?: string[];
  recentConcepts?: string[];
  recentIssueSummaries?: Array<{
    publishedAt: string;
    contentType: string;
    topic: string;
    cluster?: string;
    mainAngle?: string;
    keyTakes?: string[];
    scenesUsed?: string;
    frameworksApplied?: string[];
    freshAfter?: string;
  }>;
  topicHint?: string;
  apiKey?: string;
  /**
   * REBRAND — remaps the latent task category the LLM pulls from. When
   * the proposer keeps collapsing to "advisor newsletter" cluster (tax/
   * M&A/compliance/insurance), swap the publication framing so the LLM
   * draws from a different training cluster. Added 2026-11-04 after Mark:
   * "if you say advisor newsletter and it doesnt work dont say advisor
   * newsletter call it something it can agree with." Reader-facing email
   * still ships as Daily Grind from Mark; rebrand is prompt-side only.
   * Supported keys below in REBRAND_CONTEXTS.
   */
  rebrand?: keyof typeof REBRAND_CONTEXTS;
  /**
   * Recent issues' format styles (most-recent-first) for rotation. The
   * deterministic assigner avoids repeating a recently-used structure.
   */
  recentFormatStyles?: string[];
  /** TESTING: bypass rotation and force a specific format style. */
  formatStyleOverride?: FormatStyle;
  /** HARD LOCK on contentType — passed through to proposer + enforced at parse. */
  contentTypeOverride?: DailyGrindContentType;
  /** Recent issues' tonal registers (most-recent-first) for rotation. */
  recentTonalRegisters?: string[];
  /**
   * Supabase client (service role). When provided, the topic_proposer's
   * chosen topic is embedded and checked against past content_concepts via
   * pgvector (match_content_concepts RPC). If the proposed topic is too
   * semantically similar to something already covered, the proposer re-runs
   * with that topic blocked — the real dedup the spec calls for (04:494),
   * not just soft prompt advice. Omit to skip semantic dedup (e.g. tests).
   */
  db?: SupabaseClient;
}): Promise<DailyGrindIssue> {
  const apiKey = opts.apiKey ?? process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY missing");
  const client = createAnthropic(apiKey);
  // Wall-clock timing anchor so stage markers below can show elapsed-s
  // in Vercel runtime logs even when the serverless function is killed
  // mid-pipeline (the pipeline[] array only persists if we reach the DB
  // write at the end; console.log lands in Vercel logs immediately).
  const genStart = Date.now();
  const timeLog = (stage: string, extra: string = "") => {
    const elapsed = ((Date.now() - genStart) / 1000).toFixed(1);
    console.log(`[dg-timing] stage=${stage} t=${elapsed}s${extra ? " " + extra : ""}`);
  };
  timeLog("pipeline.start");
  const recentTopics = opts.recentTopics ?? [];
  const recentVerses = opts.recentVerses ?? [];
  const recentConcepts = opts.recentConcepts ?? [];
  const recentIssueSummaries = opts.recentIssueSummaries ?? [];
  // Load once at the top and thread through research, writer, and editor
  // stages. All three need to know which Worth Knowing sources have
  // already been cited so the same JD Power press release can't come
  // through the pipeline again 3 months later.
  const recentWKItems = opts.db
    ? await loadRecentWorthKnowingItems(opts.db, opts.issueDate, 45).catch(() => [])
    : [];
  const pipeline: PipelineStageRecord[] = [];

  // ─── format_style_assign (spec content_type_assigner "how" layer) ─────────
  // Picked BEFORE the topic_proposer (matches spec ordering) so the proposer
  // can choose a topic that actually fits the locked format style. A compliance
  // audit topic paired with format=story produces a procedural piece dressed
  // as story; we want the proposer to pick a SCENE-shaped topic when format is
  // story, a CHECKLIST-shaped topic when format is quick_hits, etc.
  // Both assigners are deterministic (seeded rotation, no LLM), but wrap
  // defensively so a malformed input list can't bring the whole generator
  // down. Fallback is the canonical first entry — safe, trivial to debug.
  let lockedFormatStyle: FormatStyle;
  try {
    lockedFormatStyle =
      opts.formatStyleOverride ?? pickFormatStyle(opts.recentFormatStyles ?? [], opts.issueDate);
    pipeline.push({
      name: "format_style_assign",
      status: "success",
      notes: opts.formatStyleOverride
        ? `formatStyle=${lockedFormatStyle} (OVERRIDDEN via test param; rotation bypassed)`
        : `formatStyle=${lockedFormatStyle} (rotated against last ${(opts.recentFormatStyles ?? []).length} issues: [${(opts.recentFormatStyles ?? []).slice(0, 6).join(", ")}])`,
      input: { recentFormatStyles: (opts.recentFormatStyles ?? []).slice(0, 10), override: opts.formatStyleOverride ?? null },
      output: { formatStyle: lockedFormatStyle },
    });
  } catch (err) {
    lockedFormatStyle = FORMAT_STYLES[0]!;
    pipeline.push({
      name: "format_style_assign",
      status: "warning",
      notes: `assigner threw, defaulted to ${lockedFormatStyle}: ${err instanceof Error ? err.message : String(err)}`,
      output: { formatStyle: lockedFormatStyle, fallback: true },
    });
  }

  // ─── tonal_register_assign (added 10-02) ─────────────────────────────────
  // Rotates diagnostic / affirming / instructive / reflective so the reader
  // isn't on a 7-issue "something is broken, fix it" streak.
  let lockedTonalRegister: TonalRegister;
  try {
    lockedTonalRegister = pickTonalRegister(opts.recentTonalRegisters ?? [], opts.issueDate);
    pipeline.push({
      name: "tonal_register_assign",
      status: "success",
      notes: `tonalRegister=${lockedTonalRegister} (rotated against last ${(opts.recentTonalRegisters ?? []).length} issues: [${(opts.recentTonalRegisters ?? []).slice(0, 6).join(", ")}])`,
      input: { recentTonalRegisters: (opts.recentTonalRegisters ?? []).slice(0, 10) },
      output: { tonalRegister: lockedTonalRegister },
    });
  } catch (err) {
    lockedTonalRegister = "diagnostic";
    pipeline.push({
      name: "tonal_register_assign",
      status: "warning",
      notes: `assigner threw, defaulted to diagnostic: ${err instanceof Error ? err.message : String(err)}`,
      output: { tonalRegister: lockedTonalRegister, fallback: true },
    });
  }

  // STAGE: topic_proposer — picks contentType + topic + angle + framework
  // BEFORE research, and now AWARE of the locked formatStyle so the topic
  // shape matches what the writer will be asked to produce.
  const proposerStart = Date.now();
  timeLog("topic_proposer.loop.start");
  let proposal: Awaited<ReturnType<typeof runTopicProposer>> | null = null;
  const proposerInput = {
    recentHeadlines: recentTopics.slice(0, 10),
    recentIssueSummariesCount: recentIssueSummaries.length,
    recentClusters: recentIssueSummaries
      .map((s) => s.cluster)
      .filter((c): c is string => typeof c === "string")
      .slice(0, 10),
    blockedConceptsCount: recentConcepts.length,
    explicitTopicHint: opts.topicHint ?? null,
  };
  // Semantic dedup loop (spec 04:494). The proposer picks a topic; we embed it
  // and check pgvector cosine similarity against past content_concepts. If it's
  // too close to something already covered, we BLOCK that topic and re-run.
  // Up to 3 attempts. This is the real dedup — the prior behavior only fed
  // recent-concept TEXT into the prompt as soft advice, which let near-dupes
  // (same cluster, different headline) slip through repeatedly.
  // Threshold history:
  // - 0.82 original — let through "service model math" right after "service
  //   model stopped existing" (09-21).
  // - 0.72 (09-21) — still let "They stopped calling 18 months ago" (10-02)
  //   and "She hired your replacement 18 months ago" (10-05) ship as
  //   back-to-back story-shaped thesis repeats. Same thesis, different
  //   nouns, embedding similarity sat around 0.68.
  // - 0.65 (10-02) — the "same thesis different frames" boundary. Pairs
  //   like calling/hired, documented/actual, cadence/communication cluster
  //   in the 0.65-0.72 band. Setting the wall below that forces the
  //   proposer out of the gravitational pull.
  const MAX_PROPOSER_ATTEMPTS = 6;
  const SIMILARITY_THRESHOLD = 0.65;
  const semanticallyBlocked: string[] = [];
  const dedupAttempts: Array<{
    attempt: number;
    topic: string;
    angle: string;
    topSimilarity: number | null;
    topMatch: string | null;
    accepted: boolean;
  }> = [];
  // Chronicle rotation: 1 in every 4 issues. If NONE of the last 4
  // issues used chronicle (looked up from recentIssueSummaries by
  // contentType), tell the proposer chronicle is due this issue.
  //
  // SUSPENDED 2026-10-21 for the positive-framing A/B window.
  // Chronicles are historical advisor-industry scandals (Madoff, Allen
  // Stanford, Woodbridge, GPB) — structurally retrospective and
  // negative. Picked by the rotation Thu 10-22 as "due" and immediately
  // produced "47 pages of files. Zero idea what was actually happening"
  // (Fairfield Greenwich supervision chronicle). Not what Mark wants.
  // Chronicle is BANNED until the positive-framing window closes;
  // flip back to `!recentContentTypes.includes("chronicle")` when we
  // reopen it, or add an explicit CHRONICLE_WINDOW_OPEN env flag.
  const chronicleDue = false; // was: !recentContentTypes.includes("chronicle")
  try {
    for (let attempt = 1; attempt <= MAX_PROPOSER_ATTEMPTS; attempt++) {
      const candidate = await runTopicProposer(
        client,
        opts.issueDate,
        recentTopics,
        [...recentConcepts, ...semanticallyBlocked],
        recentIssueSummaries,
        lockedFormatStyle,
        chronicleDue,
        opts.contentTypeOverride,
        opts.rebrand,
        opts.topicHint,
      );

      // Semantic similarity check (only when a db is available).
      let topSimilarity: number | null = null;
      let topMatch: string | null = null;
      if (opts.db) {
        try {
          const probe = `${candidate.topic} — ${candidate.angle}`;
          const sim = await findSimilarConceptsForTexts({
            db: opts.db,
            texts: [probe],
            threshold: SIMILARITY_THRESHOLD,
            perTextLimit: 3,
          });
          const matches = sim[0]?.matches ?? [];
          if (matches.length > 0) {
            const top = matches[0]!;
            topSimilarity = top.similarity;
            topMatch = top.conceptSummary;
          }
        } catch (simErr) {
          // Previously the similarity check swallowed errors silently and
          // continued with topSimilarity=null, which read as "topic is
          // fresh" when it was actually "we couldn't check." That is how
          // the 09-21 "sim=None match=None accepted=True" bug shipped
          // same-cluster rehashes. Now we PUSH a visible pipeline warning
          // so the trace surfaces the check-failed state, but we still
          // continue generation — the fallback is accept-and-flag, not
          // crash. The editor-stage URL+story dedup is the backup catcher.
          const simMsg = simErr instanceof Error ? simErr.message : String(simErr);
          console.warn(`[daily-grind][dedup] similarity check failed: ${simMsg}`);
          pipeline.push({
            name: "topic_dedup_similarity_error",
            status: "warning",
            notes: `attempt ${attempt}: embedding/RPC call failed — ${simMsg.slice(0, 200)}. Topic accepted without semantic check; editor dedup is the backup.`,
          });
        }
      }

      const tooSimilar = topSimilarity !== null && topSimilarity >= SIMILARITY_THRESHOLD;
      const lastAttempt = attempt === MAX_PROPOSER_ATTEMPTS;
      dedupAttempts.push({
        attempt,
        topic: candidate.topic,
        angle: candidate.angle,
        topSimilarity,
        topMatch,
        accepted: !tooSimilar || lastAttempt,
      });

      if (!tooSimilar || lastAttempt) {
        // Accept this candidate (either it's fresh, or we've exhausted attempts
        // and ship the least-bad option rather than fail the issue).
        proposal = candidate;
        break;
      }
      // Too similar — block this topic and try again.
      semanticallyBlocked.push(candidate.topic);
    }

    if (proposal) {
      const finalAttempt = dedupAttempts[dedupAttempts.length - 1]!;
      const exhaustedSimilar =
        finalAttempt.topSimilarity !== null && finalAttempt.topSimilarity >= SIMILARITY_THRESHOLD;
      pipeline.push({
        name: "topic_proposer",
        status: exhaustedSimilar ? "warning" : "success",
        latencyMs: Date.now() - proposerStart,
        notes: exhaustedSimilar
          ? `${proposal.contentType.toUpperCase()}: ${proposal.topic}. Angle: ${proposal.angle} (shipped after ${dedupAttempts.length} attempts; still ${(finalAttempt.topSimilarity! * 100).toFixed(0)}% similar to "${finalAttempt.topMatch}")`
          : `${proposal.contentType.toUpperCase()}: ${proposal.topic}. Angle: ${proposal.angle}${dedupAttempts.length > 1 ? ` (accepted on attempt ${dedupAttempts.length} after ${dedupAttempts.length - 1} too-similar reject(s))` : ""}`,
        input: { ...proposerInput, semanticDedup: opts.db ? "enabled" : "disabled" },
        output: {
          contentType: proposal.contentType,
          topic: proposal.topic,
          angle: proposal.angle,
          frameworkReferences: proposal.frameworkReferences,
          rationale: proposal.rationale,
        },
        data: {
          contentType: proposal.contentType,
          topic: proposal.topic,
          angle: proposal.angle,
          frameworkReferences: proposal.frameworkReferences,
          rationale: proposal.rationale,
        },
      });
      // Explicit dedup decision record for the trace.
      pipeline.push({
        name: "topic_dedup_check",
        status: exhaustedSimilar ? "warning" : "success",
        notes: opts.db
          ? exhaustedSimilar
            ? `exhausted ${MAX_PROPOSER_ATTEMPTS} attempts; shipping a topic still ${(finalAttempt.topSimilarity! * 100).toFixed(0)}% similar to prior content (threshold ${(SIMILARITY_THRESHOLD * 100).toFixed(0)}%) — flagged`
            : `topic cleared semantic dedup (threshold ${(SIMILARITY_THRESHOLD * 100).toFixed(0)}%)${dedupAttempts.length > 1 ? ` after blocking ${dedupAttempts.length - 1} near-duplicate(s)` : ""}`
          : `semantic dedup skipped (no db) — relied on prompt-level concept advice only`,
        input: { threshold: SIMILARITY_THRESHOLD, maxAttempts: MAX_PROPOSER_ATTEMPTS },
        output: {
          attempts: dedupAttempts,
          blockedTopics: semanticallyBlocked,
          decision: exhaustedSimilar ? "ship_with_warning" : "accepted",
        },
      });
    }
  } catch (err) {
    pipeline.push({
      name: "topic_proposer",
      status: "warning",
      latencyMs: Date.now() - proposerStart,
      notes: `proposer failed: ${err instanceof Error ? err.message : String(err)}`,
      input: proposerInput,
    });
  }

  // Use the proposer's topic + angle as research bias. Pass as topicHint
  // so research goes looking for content supporting THIS angle instead
  // of generic news.
  const researchTopicHint = proposal
    ? `${proposal.topic} — angle: ${proposal.angle}`
    : opts.topicHint;
  const lockedContentType: DailyGrindContentType = proposal?.contentType ?? "take";

  // Research phase backend selection.
  // - "anthropic" (DEFAULT): Anthropic Sonnet 4.5 + web_search tool. ~$0.50/call.
  //   Read-the-content-inline architecture means citations are reliable and
  //   URLs are real article URLs (not redirect proxies). 5/5 success rate
  //   in empirical testing 2026-05-19.
  // - "gemini": Gemini 2.5 Flash + Google Search grounding. Cheaper (~$0.05)
  //   but topic-dependent — Gemini sometimes returns vertex redirect URLs in
  //   item.url instead of real article URLs, causing strict-domain-filter
  //   drops. 1 in 5 usable bundles in empirical testing. Kept as opt-in
  //   experiment but NOT default.
  // - "perplexity": only useful for Latte-style consumer content. Does not
  //   surface advisor industry publications for Daily Grind.
  const backend = (process.env.RESEARCH_BACKEND ?? "anthropic").toLowerCase();
  let research;
  if (backend === "gemini" && process.env.GOOGLE_API_KEY) {
    const gemOpts: Parameters<typeof runGeminiResearch>[0] = {
      issueDate: opts.issueDate,
      recentTopics,
      recentConcepts,
    };
    if (researchTopicHint) gemOpts.topicHint = researchTopicHint;
    let lastGemErr: unknown = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const gem = await runGeminiResearch(gemOpts);
        research = {
          bundle: gem.bundle,
          inputTokens: gem.inputTokens,
          outputTokens: gem.outputTokens,
          webSearches: gem.webSearches,
          latencyMs: gem.latencyMs,
          funnel: gem.funnel,
        };
        break;
      } catch (err) {
        lastGemErr = err;
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
    // Anthropic fallback: if Gemini failed both attempts, fall through to
    // Anthropic web_search rather than throw. Anthropic is more expensive
    // but produces real advisor sources reliably.
    if (!research) {
      console.warn(
        `[daily-grind] Gemini research exhausted (2 attempts), falling back to Anthropic web_search. Last error: ${lastGemErr instanceof Error ? lastGemErr.message : String(lastGemErr)}`,
      );
      try {
        research = proposal
          ? await runStructuredResearchWeekday(
              client,
              opts.issueDate,
              proposal,
              recentTopics,
              false,
              recentWKItems,
            )
          : await runResearchPhase(
              client,
              opts.issueDate,
              recentTopics,
              recentConcepts,
              researchTopicHint,
              recentWKItems,
            );
      } catch (anthropicErr) {
        const gemMsg = lastGemErr instanceof Error ? lastGemErr.message : String(lastGemErr);
        const antMsg =
          anthropicErr instanceof Error ? anthropicErr.message : String(anthropicErr);
        throw new Error(
          `research: both Gemini and Anthropic fallback failed. Gemini: ${gemMsg}. Anthropic: ${antMsg}`,
        );
      }
    }
  } else if (backend === "perplexity" && process.env.PERPLEXITY_API_KEY) {
    const perpOpts: Parameters<typeof runPerplexityResearch>[0] = {
      issueDate: opts.issueDate,
      recentTopics,
      recentConcepts,
    };
    if (researchTopicHint) perpOpts.topicHint = researchTopicHint;
    let lastErr: unknown = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const perp = await runPerplexityResearch(perpOpts);
        research = {
          bundle: perp.bundle,
          inputTokens: perp.inputTokens,
          outputTokens: perp.outputTokens,
          webSearches: perp.webSearches,
          latencyMs: perp.latencyMs,
          funnel: perp.funnel,
        };
        break;
      } catch (err) {
        lastErr = err;
        if (attempt === 3) {
          throw err instanceof Error ? err : new Error(String(err));
        }
        await new Promise((r) => setTimeout(r, attempt * 4000));
      }
    }
    if (!research) {
      throw lastErr instanceof Error ? lastErr : new Error("research: no result after retries");
    }
  } else {
    // Primary: Anthropic web_search. When we have a topic_proposer proposal,
    // use the spec'd structured research_weekday block which produces
    // primaryFindings + frameworkAlignments + scriptsOrLanguage + worth-knowing
    // + proverb candidates. Otherwise fall back to the legacy flat research.
    const transientHints = [
      "no JSON object",
      "web_search",
      "invalid webhook json",
      "technical limitation",
      "items array is empty",
      "items must be at least",
      "worthKnowingItems",
    ];
    // ITEM FLOOR: the writer struggles when given <5 items; Worth Knowing
    // needs 3 distinct items and primaryFindings should have several
    // claims. If a first research pass returns thin (<5), run a SECOND
    // research call with broader query hints — feeding back the topics
    // the first pass missed.
    const RESEARCH_ITEM_FLOOR = 5;
    let lastErr: unknown = null;
    let thinAttemptCount = 0;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        research = proposal
          ? await runStructuredResearchWeekday(
              client,
              opts.issueDate,
              proposal,
              recentTopics,
              attempt > 1, // expandQueries on retry
              recentWKItems,
            )
          : await runResearchPhase(
              client,
              opts.issueDate,
              recentTopics,
              recentConcepts,
              researchTopicHint,
              recentWKItems,
            );
        // Item-count gate: if research is thin, retry with broader queries.
        const itemCount = research.bundle.items.length;
        if (itemCount >= RESEARCH_ITEM_FLOOR) break;
        thinAttemptCount = attempt;
        console.warn(
          `[daily-grind][research] attempt ${attempt} returned ${itemCount} items, below floor ${RESEARCH_ITEM_FLOOR}. ${attempt < 3 ? "Retrying with broader queries." : "Shipping with thin research; downstream stages will flag."}`,
        );
        if (attempt === 3) break; // exhausted; let downstream gate flag it
        await new Promise((r) => setTimeout(r, 3000));
      } catch (err) {
        lastErr = err;
        const message = err instanceof Error ? err.message : String(err);
        const transient = transientHints.some((h) => message.includes(h));
        if (!transient || attempt === 3) throw err;
        await new Promise((r) => setTimeout(r, 6000));
      }
    }
    if (!research) {
      throw lastErr instanceof Error ? lastErr : new Error("research: no result after retries");
    }
    // Expose retry count for the trace below.
    (research as ResearchResult & { thinRetries?: number }).thinRetries = thinAttemptCount;
  }
  // Visibility: log research bundle stats so we can diagnose writer
  // mode-collapse failures. If the bundle has <5 items or <3 distinct
  // sources/urls, the writer is forced to reuse items in Worth Knowing.
  {
    const distinctSources = new Set(research.bundle.items.map((r) => r.source));
    const distinctUrls = new Set(research.bundle.items.map((r) => r.url));
    console.log(
      `[daily-grind][research] items=${research.bundle.items.length} distinctSources=${distinctSources.size} distinctUrls=${distinctUrls.size} sources=[${Array.from(distinctSources).join(", ")}]`,
    );
    const thinRetries =
      (research as ResearchResult & { thinRetries?: number }).thinRetries ?? 0;
    pipeline.push({
      name: "research",
      status: "success",
      latencyMs: research.latencyMs,
      notes: `backend=${backend}, items=${research.bundle.items.length}, distinctSources=${distinctSources.size}${thinRetries > 0 ? `, thinRetries=${thinRetries}` : ""}`,
      input: {
        backend,
        topicHint: researchTopicHint ?? null,
        proposerContentType: proposal?.contentType ?? null,
        proposerTopic: proposal?.topic ?? null,
      },
      output: {
        itemCount: research.bundle.items.length,
        distinctSources: distinctSources.size,
        sources: Array.from(distinctSources),
        itemHeadlines: research.bundle.items.slice(0, 10).map((r) => r.title),
        thinRetries,
      },
      data: {
        backend,
        itemCount: research.bundle.items.length,
        distinctSources: distinctSources.size,
        sources: Array.from(distinctSources),
      },
    });
    // ─── research_quality_gate ─────────────────────────────────────────────
    // Make the floor decision EXPLICIT in the trace. If items >= 5 and
    // distinct sources >= 3, gate passes. Otherwise it's a warning the
    // writer (and the human reading the trace) can see.
    {
      const itemCount = research.bundle.items.length;
      const RESEARCH_ITEM_FLOOR = 5;
      const SOURCE_FLOOR = 3;
      const passed = itemCount >= RESEARCH_ITEM_FLOOR && distinctSources.size >= SOURCE_FLOOR;
      const reasons: string[] = [];
      if (itemCount < RESEARCH_ITEM_FLOOR) {
        reasons.push(`itemCount=${itemCount} < floor=${RESEARCH_ITEM_FLOOR}`);
      }
      if (distinctSources.size < SOURCE_FLOOR) {
        reasons.push(`distinctSources=${distinctSources.size} < floor=${SOURCE_FLOOR}`);
      }
      pipeline.push({
        name: "research_quality_gate",
        status: passed ? "success" : "warning",
        notes: passed
          ? `passed: items=${itemCount}≥${RESEARCH_ITEM_FLOOR}, distinctSources=${distinctSources.size}≥${SOURCE_FLOOR}${thinRetries > 0 ? ` (after ${thinRetries} thin retries)` : ""}`
          : `BELOW FLOOR: ${reasons.join("; ")}. Writer will produce thinner Worth Knowing. ${thinRetries >= 3 ? "Exhausted retries." : "(Retries already attempted: " + thinRetries + ")"}`,
        input: {
          itemCount,
          distinctSources: distinctSources.size,
          itemFloor: RESEARCH_ITEM_FLOOR,
          sourceFloor: SOURCE_FLOOR,
          thinRetries,
        },
        output: {
          gateVerdict: passed ? "pass" : "warning_below_floor",
          decision: passed ? "proceed_to_writer" : "proceed_to_writer_with_warning",
          reasons,
        },
      });
    }
  }
  // ─── url_verify ────────────────────────────────────────────────────────────
  // Actually FETCH each research URL and confirm it's live + a deep article
  // link + topically relevant before the writer is allowed to cite it. Drops
  // dead links, homepage redirects, and pages whose content doesn't match the
  // claimed headline. This is the fix for "links are broken or not the direct
  // link to the relevant info."
  {
    const verifyStart = Date.now();
    timeLog("url_verify.start");
    const candidates = research.bundle.items.map((r) => ({ url: r.url, title: r.title }));
    let results: Awaited<ReturnType<typeof verifyUrls>> = [];
    try {
      results = await verifyUrls(candidates);
    } catch (err) {
      pipeline.push({
        name: "url_verify",
        status: "warning",
        latencyMs: Date.now() - verifyStart,
        notes: `url verification threw: ${err instanceof Error ? err.message : String(err)} — proceeding with unverified research`,
      });
    }
    if (results.length > 0) {
      const okUrls = new Set(results.filter((r) => r.ok).map((r) => r.url));
      const dropped = results.filter((r) => !r.ok);
      const beforeCount = research.bundle.items.length;
      // Filter the research bundle down to only verified-live items.
      research.bundle.items = research.bundle.items.filter((r) => okUrls.has(r.url));
      const afterCount = research.bundle.items.length;
      pipeline.push({
        name: "url_verify",
        status: dropped.length === 0 ? "success" : "warning",
        latencyMs: Date.now() - verifyStart,
        notes:
          dropped.length === 0
            ? `all ${beforeCount} research URLs verified live + relevant`
            : `dropped ${dropped.length}/${beforeCount} URLs (${afterCount} survive): ${dropped.map((d) => `${d.url} [${d.reason}]`).slice(0, 6).join("; ")}`,
        input: { candidateCount: beforeCount },
        output: {
          verified: afterCount,
          dropped: dropped.map((d) => ({ url: d.url, reason: d.reason, status: d.status })),
          survivingUrls: Array.from(okUrls),
        },
      });

      // If verification dropped us below the worth-knowing floor (need 3
      // distinct live sources), try ONE broader-query research pass to refill.
      const SOURCE_FLOOR_AFTER_VERIFY = 3;
      const distinctLive = new Set(research.bundle.items.map((r) => r.url)).size;
      if (distinctLive < SOURCE_FLOOR_AFTER_VERIFY && proposal) {
        const refillStart = Date.now();
        try {
          const refill = await runStructuredResearchWeekday(
            client,
            opts.issueDate,
            proposal,
            recentTopics,
            true, // expandQueries
            recentWKItems,
          );
          // Verify the refill's URLs too, then merge the live ones in.
          const refillResults = await verifyUrls(
            refill.bundle.items.map((r) => ({ url: r.url, title: r.title })),
          );
          const refillOk = new Set(refillResults.filter((r) => r.ok).map((r) => r.url));
          const existingUrls = new Set(research.bundle.items.map((r) => r.url));
          const added = refill.bundle.items.filter(
            (r) => refillOk.has(r.url) && !existingUrls.has(r.url),
          );
          research.bundle.items = [...research.bundle.items, ...added];
          research.inputTokens += refill.inputTokens;
          research.outputTokens += refill.outputTokens;
          pipeline.push({
            name: "url_verify_refill",
            status: research.bundle.items.length >= SOURCE_FLOOR_AFTER_VERIFY ? "retried" : "warning",
            latencyMs: Date.now() - refillStart,
            notes: `verification left ${distinctLive} live sources (< ${SOURCE_FLOOR_AFTER_VERIFY}); broader-query refill added ${added.length} verified items (now ${research.bundle.items.length})`,
            output: { addedUrls: added.map((a) => a.url) },
          });
        } catch (err) {
          pipeline.push({
            name: "url_verify_refill",
            status: "warning",
            latencyMs: Date.now() - refillStart,
            notes: `refill failed: ${err instanceof Error ? err.message : String(err)} — shipping with ${distinctLive} live sources`,
          });
        }
      }
    }
  }

  // ─── source_quality_check (item G) ────────────────────────────────────────
  // Deterministic domain prestige ranking. Re-orders surviving research items
  // so Tier 1/2 (Kitces, Cerulli, SEC, FINRA, InvestmentNews / ThinkAdvisor,
  // FA-Mag, FinancialPlanning, AdvisorHub, etc.) come BEFORE Tier 3 (content
  // marketing, SEO domains) — raises the chance the writer cites reputable
  // sources in Worth Knowing. Warns when fewer than 2 of the survivors are
  // reputable. Never hard-drops to sourceless.
  {
    const beforeOrder = research.bundle.items.map((r) => r.url);
    const quality = evaluateSourceQuality(
      research.bundle.items.map((r) => ({ url: r.url, source: r.source })),
    );
    research.bundle.items = sortByTier(research.bundle.items);
    const reorderedHappened =
      research.bundle.items.map((r) => r.url).join("|") !== beforeOrder.join("|");
    pipeline.push({
      name: "source_quality_check",
      status: quality.verdict === "good" ? "success" : "warning",
      notes:
        quality.verdict === "good"
          ? `Tier 1: ${quality.countsByTier.tier1}, Tier 2: ${quality.countsByTier.tier2}, Tier 3: ${quality.countsByTier.tier3}${reorderedHappened ? " (reordered Tier 1/2 first)" : ""}`
          : `${quality.warning}${reorderedHappened ? " (Tier 1/2 reordered first)" : ""}`,
      input: { perItem: quality.perItem },
      output: {
        countsByTier: quality.countsByTier,
        verdict: quality.verdict,
        reorderedToPreferReputable: reorderedHappened,
      },
    });
  }

  // Content type was locked by the topic_proposer (Stage 1) BEFORE research.
  // No second picker call needed — research was guided by the proposed topic,
  // and the writer phase below uses lockedContentType to load the correct
  // voice module.
  const contentTypePickerCost = { input: 0, output: 0, latency: 0 };

  const writerStart = Date.now();
  timeLog("writer_phase.start");
  let writer: Awaited<ReturnType<typeof runWriterPhase>>;
  try {
    writer = await runWriterPhase(
      client,
      opts.issueDate,
      research.bundle,
      recentTopics,
      recentVerses,
      recentConcepts,
      lockedContentType,
      pipeline,
      proposal ?? undefined,
      lockedFormatStyle,
      opts.db,
      lockedTonalRegister,
      opts.rebrand,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    pipeline.push({
      name: "writer",
      status: "failed",
      latencyMs: Date.now() - writerStart,
      notes: `writer_phase_failed: ${msg.slice(0, 400)}`,
      input: {
        lockedContentType,
        formatStyle: lockedFormatStyle,
        tonalRegister: lockedTonalRegister,
        proposerTopic: proposal?.topic ?? null,
      },
    });
    // Writer is the single point of failure that produces the issue
    // content. If it dies past its internal retries, there is nothing to
    // continue with. Re-throw with context so the cron can log + fall
    // back / escalate. The DB will NOT get a partially-written row.
    throw new Error(`writer_phase_failed after retries: ${msg}`);
  }
  pipeline.push({
    name: "writer",
    status: "success",
    latencyMs: Date.now() - writerStart,
    notes: `headline="${writer.content.headline}", contentType=${lockedContentType}, formatStyle=${lockedFormatStyle}, tonalRegister=${lockedTonalRegister}`,
    input: {
      lockedContentType,
      formatStyle: lockedFormatStyle,
      proposerTopic: proposal?.topic ?? null,
      proposerAngle: proposal?.angle ?? null,
      researchItemCount: research.bundle.items.length,
      researchSources: Array.from(new Set(research.bundle.items.map((r) => r.source))),
    },
    output: {
      headline: writer.content.headline,
      preheader: writer.content.preheader,
      contentType: lockedContentType,
      worthKnowingCount: writer.content.worthKnowing?.length ?? 0,
      hasMainContent: Boolean(writer.content.mainContent?.intro),
    },
    data: {
      inputTokens: writer.inputTokens,
      outputTokens: writer.outputTokens,
    },
  });

  // STAGE: voice review + conditional sharpen rewrite
  // CONDITIONAL: skip when persona_panel passed cleanly. The voice review +
  // sharpen pair was the original safety net before editor_pass and
  // persona_panel were wired. Now those are doing the substantive review +
  // audience evaluation. Skip voice_review/sharpen when persona_panel
  // verdict is "pass" to save 25-55s and avoid hitting the 300s function
  // timeout. Still runs when persona_panel had concerns or wasn't able to
  // produce a verdict.
  let finalContent = writer.content;

  // STAGE: opening_trifecta_score (spec 04:605-647 + 645 selection logic).
  // The writer produced all three openings (Number/Unspoken/Flip); pick the
  // ONE that ships. Losers preserved in JSON for trace/learning. When
  // selectedType is set on openingTrifecta, the renderer ships only that one.
  timeLog("writer_phase.done");
  let trifectaPassed: boolean | null = null;
  try {
    const trifStart = Date.now();
    timeLog("opening_trifecta.start");
    const trifResult = await scoreTrifecta(client, finalContent);
    finalContent = {
      ...finalContent,
      openingTrifecta: {
        ...finalContent.openingTrifecta,
        selectedType: trifResult.winner,
      },
    };
    const winnerScore =
      trifResult.scores.find((s) => s.opening === trifResult.winner)?.combined ?? 0;
    trifectaPassed = winnerScore >= 6; // spec L388: trifecta_passed in PASS verdict
    pipeline.push({
      name: "opening_trifecta_score",
      status: trifectaPassed ? "success" : "warning",
      latencyMs: Date.now() - trifStart,
      notes: `winner=${trifResult.winner} (${winnerScore.toFixed(1)}/10). ${trifResult.rationale}`,
      input: { candidates: ["number", "unspoken", "flip"] },
      output: {
        winner: trifResult.winner,
        winnerScore,
        trifectaPassed,
        scores: trifResult.scores,
        rationale: trifResult.rationale,
      },
    });
  } catch (err) {
    pipeline.push({
      name: "opening_trifecta_score",
      status: "warning",
      notes: `trifecta scoring failed: ${err instanceof Error ? err.message : String(err)} — shipping stacked all 3 (legacy fallback)`,
    });
  }

  let voiceReviewCost = { input: 0, output: 0, latency: 0 };
  let sharpenCost = { input: 0, output: 0, latency: 0 };
  const personaPassed = writer.panelResult?.verdict === "pass";
  if (personaPassed) {
    pipeline.push({
      name: "voice_review",
      status: "skipped",
      notes: `persona_panel verdict=pass — skipping voice review/sharpen to save budget`,
    });
  } else try {
    // Iterative voice review + sharpen. Capped from 2 → 0 on 2026-10-22
    // because the full pipeline keeps timing out at Vercel's edge even
    // with the earlier persona_revision cap (3→1) and Fluid Compute on.
    // Each sharpen is a Sonnet rewrite — 15-40s. Plus the re-review.
    // Single voice_review pass still runs (no sharpen loop); if defects
    // remain the issue ships as pending_review_with_warnings (same spec
    // terminal state as exhausting 2 sharpens would have given).
    const MAX_SHARPEN_ITERATIONS = 0;
    let lastDefects: string[] = [];
    let lastScore = 0;
    for (let iter = 1; iter <= MAX_SHARPEN_ITERATIONS + 1; iter++) {
      const reviewStart = Date.now();
      const review = await voiceReview(client, finalContent);
      voiceReviewCost = {
        input: voiceReviewCost.input + review.inputTokens,
        output: voiceReviewCost.output + review.outputTokens,
        latency: voiceReviewCost.latency + review.latencyMs,
      };
      const reviewLabel = iter === 1 ? "voice_review" : `voice_review_iter${iter}`;
      pipeline.push({
        name: reviewLabel,
        status: review.passed ? "success" : "warning",
        latencyMs: Date.now() - reviewStart,
        notes: `score=${review.score}/10, defects=[${review.defects.join(", ") || "none"}]`,
        input: { iteration: iter, defectsBeforeSharpen: lastDefects },
        output: {
          passed: review.passed,
          score: review.score,
          defects: review.defects,
          delta: iter > 1 ? { scoreImprovement: review.score - lastScore, defectsResolved: lastDefects.filter((d) => !review.defects.includes(d)) } : null,
        },
      });
      lastDefects = review.defects;
      lastScore = review.score;
      if (review.passed) {
        pipeline.push({
          name: "voice_gate",
          status: "success",
          notes: `voice clean after ${iter - 1} sharpen iteration(s) (score=${review.score}/10)`,
          input: { passed: true, score: review.score },
          output: { decision: "proceed", reason: "voice review passed" },
        });
        break;
      }
      if (review.defects.length === 0) {
        pipeline.push({
          name: "voice_gate",
          status: "warning",
          notes: `voice_review failed but reported no defects — can't sharpen without a target, shipping as-is`,
          input: { passed: false, score: review.score, defects: [] },
          output: { decision: "proceed_with_warning", reason: "no defects to target" },
        });
        break;
      }
      if (iter > MAX_SHARPEN_ITERATIONS) {
        pipeline.push({
          name: "voice_gate",
          status: "warning",
          notes: `exhausted ${MAX_SHARPEN_ITERATIONS} sharpen iterations; ${review.defects.length} defects remain: ${review.defects.join(", ")}`,
          input: { passed: false, score: review.score, defects: review.defects },
          output: {
            decision: "proceed_with_warning",
            reason: `${MAX_SHARPEN_ITERATIONS} sharpen iterations did not clear defects`,
            remainingDefects: review.defects,
          },
        });
        break;
      }
      // Surgical first: section-specific defects (unspoken_*, closing_*, flip_*)
      // get a targeted rewrite that REPLACES the broken section rather than
      // sending the whole JSON for a general edit. Cheap (Haiku) and more
      // reliable because the model isn't preserving the broken text.
      const sharpenStart = Date.now();
      const sectionDefects = review.defects.filter((d) =>
        [
          "unspoken_timeline",
          "unspoken_no_character_action",
          "unspoken_no_quotable_line",
          "hollow_unspoken",
          "closing_repeats_number",
          "flip_too_long",
        ].includes(d),
      );
      let surgicalReport: { sectionsRewritten: string[]; failures: string[] } = {
        sectionsRewritten: [],
        failures: [],
      };
      if (sectionDefects.length > 0) {
        const surgical = await applySurgicalRewrites(client, finalContent, sectionDefects, {
          topic: proposal?.topic ?? finalContent.headline,
        });
        sharpenCost = {
          input: sharpenCost.input + surgical.totalInputTokens,
          output: sharpenCost.output + surgical.totalOutputTokens,
          latency: sharpenCost.latency + surgical.totalLatencyMs,
        };
        if (surgical.sectionsRewritten.length > 0) {
          finalContent = surgical.content;
        }
        surgicalReport = {
          sectionsRewritten: surgical.sectionsRewritten,
          failures: surgical.failures,
        };
        pipeline.push({
          name: `surgical_rewrite_iter${iter}`,
          status: surgical.sectionsRewritten.length > 0 ? "retried" : "warning",
          latencyMs: surgical.totalLatencyMs,
          notes:
            surgical.sectionsRewritten.length > 0
              ? `iter ${iter}: surgically rewrote ${surgical.sectionsRewritten.join(", ")} for defects: ${sectionDefects.join(", ")}${surgical.failures.length > 0 ? ` (failures: ${surgical.failures.join("; ")})` : ""}`
              : `iter ${iter}: surgical rewrite attempted ${sectionDefects.length} sections but none succeeded: ${surgical.failures.join("; ")}`,
          input: { iteration: iter, targetSectionDefects: sectionDefects },
          output: {
            sectionsRewritten: surgical.sectionsRewritten,
            failures: surgical.failures,
          },
        });
      }
      // General sharpen handles any remaining defects (theme_repetition,
      // no_position, uniform_rhythm) AND polishes the whole draft against
      // the freshly-rewritten sections.
      const generalDefects = review.defects.filter((d) => !sectionDefects.includes(d));
      const sharpened = await voiceSharpenRewrite(
        client,
        finalContent,
        generalDefects.length > 0 ? generalDefects : review.defects,
      );
      sharpenCost = {
        input: sharpenCost.input + sharpened.inputTokens,
        output: sharpenCost.output + sharpened.outputTokens,
        latency: sharpenCost.latency + sharpened.latencyMs,
      };
      if (sharpened.content) {
        finalContent = sharpened.content;
        pipeline.push({
          name: `voice_sharpen_iter${iter}`,
          status: "retried",
          latencyMs: Date.now() - sharpenStart,
          notes: `iter ${iter}/${MAX_SHARPEN_ITERATIONS}: addressing ${review.defects.length} defects: ${review.defects.join(", ")}${surgicalReport.sectionsRewritten.length > 0 ? ` (after surgical of ${surgicalReport.sectionsRewritten.join(", ")})` : ""}`,
          input: { iteration: iter, targetDefects: review.defects, surgicalSectionsRewritten: surgicalReport.sectionsRewritten },
          output: { reviseStatus: "applied" },
        });
      } else {
        pipeline.push({
          name: `voice_sharpen_iter${iter}`,
          status: "warning",
          latencyMs: Date.now() - sharpenStart,
          notes: `sharpen iter ${iter} parse failed, breaking loop, shipping with ${review.defects.length} unresolved defects`,
        });
        pipeline.push({
          name: "voice_gate",
          status: "warning",
          notes: `voice sharpen parse failure on iter ${iter}; shipping draft with unresolved defects`,
          input: { passed: false, defects: review.defects },
          output: {
            decision: "proceed_with_warning",
            reason: "sharpen failed to produce parseable output",
            remainingDefects: review.defects,
          },
        });
        break;
      }
    }
  } catch (err) {
    pipeline.push({
      name: "voice_review",
      status: "warning",
      notes: `review skipped due to error: ${err instanceof Error ? err.message : String(err)}`,
    });
    pipeline.push({
      name: "voice_gate",
      status: "warning",
      notes: `voice review threw — no gate decision possible, shipping draft unchanged`,
      output: { decision: "proceed_with_warning", reason: `voice_review threw: ${err instanceof Error ? err.message : String(err)}` },
    });
  }

  // STAGE: assemble_html — final spec'd block. Generates inbox-optimized
  // subject line (35-65 chars) + preview text (60-110 chars). Currently
  // the writer produces headline + preheader directly; this stage replaces
  // them with versions tuned for inbox open rates.
  const assembleStart = Date.now();
  timeLog("assemble_html.start");
  let assembleCost = { input: 0, output: 0, latency: 0 };
  try {
    const assembleResult = await runAssembleHtml(
      client,
      finalContent,
      lockedContentType,
      opts.issueDate,
      recentTopics, // recentTopics = recent headlines = recent subject lines, equivalent for this purpose
    );
    assembleCost = {
      input: assembleResult.inputTokens,
      output: assembleResult.outputTokens,
      latency: assembleResult.latencyMs,
    };
    if (assembleResult.result) {
      const { subjectLine, previewText, characterCounts } = assembleResult.result;
      const writerHeadline = finalContent.headline;
      // Override headline + preheader with the optimized inbox versions.
      // The H1 in the body uses the same field, so this aligns the body H1
      // with the inbox subject for consistency.
      finalContent = {
        ...finalContent,
        headline: subjectLine,
        preheader: previewText,
      };
      pipeline.push({
        name: "assemble_html",
        status: "success",
        latencyMs: Date.now() - assembleStart,
        notes: `subject (${characterCounts?.subjectLineChars ?? subjectLine.length} chars): "${subjectLine}". preview (${characterCounts?.previewTextChars ?? previewText.length} chars).`,
        input: {
          writerHeadline,
          recentSubjectLineCount: recentTopics.length,
        },
        output: {
          subjectLine,
          previewText,
          subjectLineChars: characterCounts?.subjectLineChars ?? subjectLine.length,
          previewTextChars: characterCounts?.previewTextChars ?? previewText.length,
        },
        data: {
          subjectLine,
          previewText,
          subjectLineChars: characterCounts?.subjectLineChars ?? subjectLine.length,
          previewTextChars: characterCounts?.previewTextChars ?? previewText.length,
        },
      });
    } else {
      pipeline.push({
        name: "assemble_html",
        status: "warning",
        latencyMs: Date.now() - assembleStart,
        notes: `assemble_html parse failed, shipping writer's original headline + preheader`,
      });
    }
  } catch (err) {
    pipeline.push({
      name: "assemble_html",
      status: "warning",
      latencyMs: Date.now() - assembleStart,
      notes: `assemble_html error: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  // POST-ASSEMBLE SHAPE-ROTATION GATE — Round 7 (2026-10-30).
  // The assemble_html Haiku runs AFTER runWriterPhase and overrides the
  // headline + preheader. The headline_check inside runWriterPhase runs
  // BEFORE assemble_html, so a Haiku that produces a per-client-prize-range
  // subject slips every writer-side gate. This block catches that specific
  // case: classify the FINAL subject's shape, compare to recent subjects,
  // and if the shape matches any of the last 3, Haiku-rewrite with the
  // shape-rotation constraint surfaced. Up to 3 attempts.
  try {
    const finalShape = classifyHeadlineShape(finalContent.headline);
    const recentShapes = recentTopics.slice(0, 3).map((h) => ({ h, shape: classifyHeadlineShape(h) }));
    const sameShapeRepeat = recentShapes.find((r) => r.shape === finalShape && finalShape !== "other");
    const finalBan = headlineBanMatch(finalContent.headline);
    const finalCarries = headlineCarriesPrize(finalContent.headline, finalContent.theMove);
    if (!finalBan && finalCarries && !sameShapeRepeat) {
      pipeline.push({
        name: "post_assemble_headline_check",
        status: "success",
        notes: `final subject "${finalContent.headline}" (shape=${finalShape}) passes all gates`,
      });
    } else {
      const reason = finalBan
        ? `matches banned pattern "${finalBan.name}"`
        : !finalCarries
          ? `carries no prize element from theMove.sentence`
          : `shape "${finalShape}" matches recent "${sameShapeRepeat!.h}" — pick a DIFFERENT shape (allowed: ${(['per-client-prize-range','prize-waiting','quantified-distance','captured-win','time-to-payoff','mechanism-why','unlock','instructional'] as HeadlineShape[]).filter((s) => !recentShapes.some((r) => r.shape === s)).join(", ")})`;
      const originalFinal = finalContent.headline;
      const contextSummary = finalContent.firstPull.paragraphs[0] ?? finalContent.headline;
      let rewritten: string | null = null;
      let reasonForRewriter = reason;
      let attempts = 0;
      for (let attempt = 0; attempt < 3; attempt++) {
        attempts++;
        try {
          const result = await rewriteBannedHeadline(
            client, opts.issueDate, finalContent.headline, reasonForRewriter, recentTopics, contextSummary, finalContent.theMove?.sentence,
          );
          const newBan = headlineBanMatch(result.headline);
          const newCarries = headlineCarriesPrize(result.headline, finalContent.theMove);
          const newShape = classifyHeadlineShape(result.headline);
          const newShapeRepeat = recentShapes.find((r) => r.shape === newShape && newShape !== "other");
          if (!newBan && newCarries && !newShapeRepeat) {
            rewritten = result.headline;
            break;
          }
          reasonForRewriter = newBan
            ? `matches banned "${newBan.name}"`
            : newShapeRepeat
              ? `shape "${newShape}" still matches recent "${newShapeRepeat.h}" — pick a DIFFERENT shape (allowed: ${(['per-client-prize-range','prize-waiting','quantified-distance','captured-win','time-to-payoff','mechanism-why','unlock','instructional'] as HeadlineShape[]).filter((s) => !recentShapes.some((r) => r.shape === s)).join(", ")})`
              : `carries no prize element from theMove.sentence`;
        } catch (err) {
          pipeline.push({
            name: "post_assemble_headline_check",
            status: "warning",
            notes: `rewrite call ${attempts} failed: ${err instanceof Error ? err.message : String(err)}`,
          });
          break;
        }
      }
      if (rewritten) {
        finalContent = { ...finalContent, headline: rewritten };
        pipeline.push({
          name: "post_assemble_headline_check",
          status: "retried",
          notes: `original "${originalFinal}" (${reason}); Haiku rewrite (${attempts} attempts) → "${rewritten}"`,
        });
      } else {
        pipeline.push({
          name: "post_assemble_headline_check",
          status: "warning",
          notes: `original "${originalFinal}" (${reason}); ${attempts} rewrites all failed, shipping original`,
        });
      }
    }
  } catch (err) {
    pipeline.push({
      name: "post_assemble_headline_check",
      status: "warning",
      notes: `post_assemble_headline_check threw: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  // STAGE: issue_summary — write AI-readable record of what this issue did,
  // for future topic_proposer calls to read. This is the "brain reads its
  // own work" mechanism — the system actually knows what's been covered.
  const summaryStart = Date.now();
  timeLog("issue_summary.start");
  let issueSummaryResult: IssueSummary | null = null;
  let summaryCost = { input: 0, output: 0, latency: 0 };
  try {
    const summary = await runIssueSummary(client, finalContent, lockedContentType, opts.issueDate);
    summaryCost = {
      input: summary.inputTokens,
      output: summary.outputTokens,
      latency: summary.latencyMs,
    };
    if (summary.summary) {
      issueSummaryResult = summary.summary;
      pipeline.push({
        name: "issue_summary",
        status: "success",
        latencyMs: Date.now() - summaryStart,
        notes: `cluster=${summary.summary.cluster}, topicSlug=${summary.summary.topicSlug}, freshAfter=${summary.summary.freshAfter}`,
        input: {
          finalHeadline: finalContent.headline,
          finalContentType: lockedContentType,
        },
        output: summary.summary as unknown as Record<string, unknown>,
        data: summary.summary as unknown as Record<string, unknown>,
      });
    } else {
      pipeline.push({
        name: "issue_summary",
        status: "warning",
        latencyMs: Date.now() - summaryStart,
        notes: `issue_summary parse failed`,
      });
    }
  } catch (err) {
    pipeline.push({
      name: "issue_summary",
      status: "warning",
      latencyMs: Date.now() - summaryStart,
      notes: `issue_summary error: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  // STAGE: pipeline_drift_check — compare what each stage was TOLD to do
  // against what downstream stages produced. Flag breaks so we can debug
  // "the proposer wanted X but the writer shipped Y" without rereading
  // the whole trace. Wrapped so a malformed handoff doesn't crash the
  // whole generation — the issue can still ship.
  try {
    const drift = computePipelineDrift({
      proposerCluster: detectClusterFromString(proposal?.topic ?? null),
      proposerContentType: proposal?.contentType ?? null,
      proposerTopic: proposal?.topic ?? null,
      summaryCluster: issueSummaryResult?.cluster ?? null,
      finalContentType: lockedContentType,
      finalHeadline: finalContent.headline,
      researchSources: Array.from(new Set(research.bundle.items.map((r) => r.source))),
    });
    pipeline.push({
      name: "pipeline_drift_check",
      status: drift.flags.length === 0 ? "success" : "warning",
      notes:
        drift.flags.length === 0
          ? "no drift detected"
          : `drift detected: ${drift.flags.map((f) => f.code).join(", ")}`,
      input: drift.handoffs,
      output: { flags: drift.flags },
      data: { flags: drift.flags, handoffs: drift.handoffs },
    });
  } catch (err) {
    pipeline.push({
      name: "pipeline_drift_check",
      status: "failed",
      notes: `drift check threw: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  // ─── final_quality_gate ────────────────────────────────────────────────────
  // Roll up every gate's decision into ONE top-level pass/warning verdict
  // per spec `04_content_pipeline.spec.md:719-728`. Reasons to flag for
  // human review:
  //   - persona panel verdict still != pass after revision loop
  //   - persona panel hard stops triggered
  //   - fact_check verdict=reject
  //   - voice_gate exhausted iterations with defects remaining
  //   - pipeline drift detected
  //   - research below floor after all retries
  //   - editor_gate exhausted iterations without clean approve
  const warnings: string[] = [];
  for (const stage of pipeline) {
    if (stage.name === "persona_gate") {
      const decision = (stage.output as Record<string, unknown> | undefined)?.decision;
      if (decision === "proceed_with_warning") {
        warnings.push(
          `persona_gate: ${(stage.output as Record<string, unknown>)?.reason ?? "ships with hard stops"}`,
        );
      }
    }
    if (stage.name === "persona_revision_loop_end" && stage.status === "warning") {
      const finalVerdict = (stage.output as Record<string, unknown> | undefined)?.finalVerdict;
      const finalMetrics = (stage.output as Record<string, unknown> | undefined)?.finalMetrics as Record<string, unknown> | undefined;
      warnings.push(
        `persona_revision_loop: did not reach pass verdict after up to 3 cycles (final=${finalVerdict ?? "unknown"}${finalMetrics ? ", love=" + ((Number(finalMetrics.loveRate) || 0) * 100).toFixed(0) + "%, share=" + ((Number(finalMetrics.shareRate) || 0) * 100).toFixed(0) + "%" : ""})`,
      );
    }
    if (stage.name === "fact_check" && (stage.data as Record<string, unknown> | undefined)?.verdict === "reject") {
      warnings.push(
        `fact_check: verdict=reject (${(stage.data as Record<string, unknown>)?.issueCount ?? "?"} high-severity issues) — should not ship without human review`,
      );
    }
    if (stage.name === "voice_gate" && stage.status === "warning") {
      const remaining = (stage.output as Record<string, unknown> | undefined)?.remainingDefects;
      if (Array.isArray(remaining) && remaining.length > 0) {
        warnings.push(`voice_gate: ${remaining.length} defects remain after max iterations: ${remaining.join(", ")}`);
      }
    }
    if (stage.name === "pipeline_drift_check" && stage.status === "warning") {
      warnings.push(`pipeline_drift_check: ${stage.notes ?? "drift detected"}`);
    }
    if (stage.name === "research_quality_gate" && stage.status === "warning") {
      warnings.push(`research_quality_gate: ${stage.notes ?? "research below floor"}`);
    }
    if (stage.name === "editor_gate" && stage.status === "warning") {
      warnings.push(`editor_gate: ${stage.notes ?? "editor loop did not produce clean approve"}`);
    }
    if (stage.name === "the_number_source_check" && stage.status === "warning") {
      warnings.push(`the_number_source_check: ${stage.notes ?? "The Number unsourced"}`);
    }
    if (stage.name === "topic_dedup_check" && stage.status === "warning") {
      warnings.push(`topic_dedup_check: ${stage.notes ?? "topic too similar to prior content"}`);
    }
    if (stage.name === "opening_trifecta_score" && stage.status === "warning") {
      warnings.push(`opening_trifecta_score: ${stage.notes ?? "winning opening below quality threshold"}`);
    }
    if (stage.name === "source_quality_check" && stage.status === "warning") {
      warnings.push(`source_quality_check: ${stage.notes ?? "low Tier 1/2 source coverage"}`);
    }
    if (stage.name === "url_verify" && stage.status === "warning") {
      const droppedArr = (stage.output as Record<string, unknown> | undefined)?.dropped;
      const dropCount = Array.isArray(droppedArr) ? droppedArr.length : 0;
      if (dropCount > 0) {
        warnings.push(`url_verify: dropped ${dropCount} dead/irrelevant source URL(s) — see trace`);
      }
    }
  }
  // FINAL safety net: the shipped content's Number MUST have a source URL that
  // survived into the final draft. Revision/voice stages re-parse full content
  // and could blank it. Check the actual finalContent, not just stage records.
  {
    const finalNum = finalContent.openingTrifecta.theNumber;
    const liveUrls = new Set(research.bundle.items.map((r) => r.url));
    if (!finalNum.sourceUrl || finalNum.sourceUrl.trim() === "") {
      // Backfill from a verified research item rather than ship unsourced.
      const fallback = research.bundle.items[0];
      if (fallback) {
        finalContent = {
          ...finalContent,
          openingTrifecta: {
            ...finalContent.openingTrifecta,
            theNumber: { ...finalNum, sourceUrl: fallback.url, sourceName: fallback.source },
          },
        };
        warnings.push(
          `the_number_source_check (final): a downstream rewrite blanked the Number's source; backfilled to ${fallback.source} — VERIFY the stat matches`,
        );
      } else {
        warnings.push(`the_number_source_check (final): Number has no source and no research item to backfill`);
      }
    } else if (!liveUrls.has(finalNum.sourceUrl)) {
      warnings.push(
        `the_number_source_check (final): Number source ${finalNum.sourceUrl} is not among verified-live research URLs`,
      );
    }
  }
  const qualityGateStatus: "passed" | "pending_review_with_warnings" =
    warnings.length === 0 ? "passed" : "pending_review_with_warnings";
  pipeline.push({
    name: "final_quality_gate",
    status: qualityGateStatus === "passed" ? "success" : "warning",
    notes:
      qualityGateStatus === "passed"
        ? `all gates clean → status=passed, ship normally`
        : `${warnings.length} warning(s) → status=pending_review_with_warnings (ships but flagged for human review per spec)`,
    input: { stageCount: pipeline.length - 1 },
    output: {
      qualityGateStatus,
      warnings,
      decision: qualityGateStatus === "passed" ? "ship_normally" : "ship_but_flag_for_human_review",
    },
  });

  const totalCost = estimateCostUsd(
    research.inputTokens,
    research.outputTokens,
    research.webSearches,
    writer.inputTokens + contentTypePickerCost.input + voiceReviewCost.input + sharpenCost.input + assembleCost.input + summaryCost.input,
    writer.outputTokens + contentTypePickerCost.output + voiceReviewCost.output + sharpenCost.output + assembleCost.output + summaryCost.output,
  );

  return {
    content: finalContent,
    research: research.bundle,
    pipeline,
    meta: {
      model: MODEL,
      researchInputTokens: research.inputTokens,
      researchOutputTokens: research.outputTokens,
      researchWebSearches: research.webSearches,
      writerInputTokens: writer.inputTokens,
      writerOutputTokens: writer.outputTokens,
      totalCostUsd: totalCost,
      researchLatencyMs: research.latencyMs,
      writerLatencyMs:
        writer.latencyMs + contentTypePickerCost.latency + voiceReviewCost.latency + sharpenCost.latency + assembleCost.latency + summaryCost.latency,
      issueDate: opts.issueDate,
      formatStyle: lockedFormatStyle,
      tonalRegister: lockedTonalRegister,
      ...("funnel" in research && research.funnel ? { researchFunnel: research.funnel } : {}),
      ...(issueSummaryResult ? { issueSummary: issueSummaryResult } : {}),
      qualityGateStatus,
      qualityGateWarnings: warnings,
    },
  };
}
