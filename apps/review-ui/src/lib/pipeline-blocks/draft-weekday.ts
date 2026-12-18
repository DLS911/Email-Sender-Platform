/**
 * Draft Weekday Block — adapted from
 * /apps/pipeline/src/prompt-templates/blocks/draft_weekday.ts
 *
 * Spec'd writer prompt. Takes the topic_proposer output + structured research
 * and produces the issue draft. Key elements adopted from the spec:
 * - Per-content-type section structure baked into the prompt
 * - Explicit production rules (anti-patterns, specifics-over-generalities)
 * - Author-credibility constraint (Mark is not a practicing advisor)
 * - draftNotes field for editor flags
 *
 * One adaptation vs the spec: the output schema preserves my richer
 * DailyGrindContent shape (Opening Trifecta + First Pull + Worth Knowing +
 * Main Content with howTo + Grounds for Thought + Ancient Truth + P.S.)
 * because that matches the published archive (lobster lunch, niche trap, etc.)
 * — the spec'd simpler shape (greeting + mainSection + signoff) doesn't.
 *
 * The CANONICAL_EXAMPLES few-shot block + voice review/sharpen pass run
 * AFTER this prompt — those layers stay on top.
 */

import { CANONICAL_EXAMPLES } from "../daily-grind-voice-prompt";
import type { StructuredResearchOutput } from "./research-weekday";

export type FormatStyle = "deep_dive" | "quick_hits" | "contrarian" | "story" | "data";

export type DraftWeekdayInput = {
  issueDate: string;
  approvedTopic: {
    contentType: string;
    topic: string;
    angle: string;
    frameworkReferences: string[];
  };
  structuredResearch: StructuredResearchOutput;
  /**
   * The "how" layer (spec 04:451-458) that pairs with the content type "what"
   * layer. The SAME content type reads very differently across these five —
   * 50+ combinations across the week. Drives the Main Content + This First Pull
   * structure. Optional for back-compat; defaults to deep_dive.
   */
  formatStyle?: FormatStyle;
  /**
   * The "feel" of this specific issue. Rotated across diagnostic / affirming /
   * instructive / reflective so the reader isn't on a diagnostic streak. The
   * writer must honor this register — if affirming, no "stop pretending" or
   * "you're doing it wrong" framing; if instructive, teach without implying
   * the reader has been failing; if reflective, question-oriented rather than
   * procedure-oriented.
   */
  tonalRegister?: "diagnostic" | "affirming" | "instructive" | "reflective";
  /**
   * Worth Knowing items from the last N prior issues (headline + URL).
   * Two-axis dedup: writer must skip any research item whose URL matches
   * anything on this list (catches JD Power press release rehashes with
   * different framings) OR whose headline is substantively the same
   * story (catches URL drift on the same underlying source). Fed from
   * loadRecentWorthKnowingItems. Back-compat: if only `headline` fields
   * are supplied, URL check is skipped but headline check still runs.
   */
  recentWorthKnowingHeadlines?: Array<{ issueDate: string; headline: string; url?: string }>;
  /**
   * Opening clause of the last N issues' first paragraph. The writer must
   * not reuse the SHAPE of any of these (not just the words). Added
   * 2026-11-09 after Fri and Mon both opened "[someone] called me / I was
   * on a call with a guy I've known for years."
   */
  recentOpeners?: Array<{ issueDate: string; opener: string }>;
};

/**
 * Format-style structural treatments (spec 04:451-458). These modulate HOW the
 * Main Content and First Pull are delivered, on top of the content-type rules.
 * The fixed sections (Opening Trifecta, Worth Knowing, Ancient Truth) are
 * unchanged; the format style reshapes the body's reading experience.
 */
function tonalRegisterRules(
  register: "diagnostic" | "affirming" | "instructive" | "reflective",
): string {
  switch (register) {
    case "diagnostic":
      return `**Tonal register: DIAGNOSTIC.** Name a gap, show its mechanism, deliver the fix. The default advisor-newsletter mode. Still Mark's voice — sharp, specific, no scolding — but the issue is organized around a problem the reader is probably experiencing.`;
    case "affirming":
      return `**Tonal register: AFFIRMING.** This issue CELEBRATES a pattern that works. The reader finishes feeling they're on the right track (or that someone they respect is), and gets to see WHY the pattern wins. No pathologizing the status quo. No "most advisors get this wrong" framing. Pick an advisor-practice behavior that genuinely works — a specific habit, a specific framing, a specific small discipline — and show it in action. The reader should feel seen for what they already do well, not corrected for what they do wrong. Example headlines in this register: "The 10-minute habit that quietly compounds," "Why the advisors who ask the dumb question keep more clients," "What steady beats clever at (and why it's underrated)."`;
    case "instructive":
      return `**Tonal register: INSTRUCTIVE.** Teach a specific skill or practice without the problem framing. The reader comes away with something they can USE, not a reminder of what they should fix. Think "here's how this works" rather than "here's what you're doing wrong." Perfectly fine for the content to be new to many readers; just don't pathologize the ones who didn't already know. The implicit stance is "here's a tool, take it," not "you're broken, fix yourself."`;
    case "reflective":
      return `**Tonal register: REFLECTIVE.** Step back from tactics. A question worth sitting with. The issue surfaces a tension or a perspective rather than prescribing a move. May end on a question, not a directive. Does NOT need a howTo callout in the usual sense — if it has one, it's a prompt-set the reader can carry into their week ("Three questions I'd sit with this week:"). The reader is a 20-year veteran; sometimes they need a prompt, not a procedure.`;
  }
}

function formatStyleRules(formatStyle: FormatStyle): string {
  switch (formatStyle) {
    case "deep_dive":
      return `**Format: DEEP DIVE.** One idea, taken all the way down. The opposite of a checklist.
- howTo.steps: EXACTLY 2-3 steps. Each body is LONG — 4-6 sentences that explain the mechanism, the why, the edge cases. If you find yourself writing a 5th step, you're going broad; collapse back into fewer, deeper moves.
- howTo.title: something like "How it actually works:" or "The mechanism:" — not "How to run it:".
- intro: 2-3 full paragraphs developing the single idea before any steps.
- The reader finishes understanding ONE thing deeply, not five things shallowly.`;

    case "quick_hits":
      return `**Format: QUICK HITS.** A scannable checklist. The opposite of an essay.
- howTo.steps: EXACTLY 6-8 steps. Each body is ONE punchy sentence (under ~20 words). Label is an imperative verb phrase. No step body runs more than one sentence.
- howTo.title: something like "The checklist:" or "Run through these:".
- intro: ONE short paragraph (2-3 sentences) max, then straight into the list.
- closing: one line. Skimmable throughout — a reader should get the whole thing in 30 seconds.`;

    case "contrarian":
      return `**Format: CONTRARIAN.** An argument that overturns a belief. Not a how-to at all.
- howTo.steps: EXACTLY 3 steps, but each is a CONTRAST, not an instruction. Label = the common belief (e.g. "Belief: more meetings = better retention"). Body = why it backfires, then the replacement move.
- howTo.title: "Three beliefs to drop:" or "Where the conventional wisdom breaks:".
- intro: steelman the conventional approach first — state it fairly, as if you might agree — THEN turn.
- The reader should feel a belief get dismantled, not receive a procedure.`;

    case "story":
      return `**Format: STORY.** A scene the reader recognizes, told the way Mark told the 2026-12-16 issue.

**The scene is a COMPOSITE in second person, not an invented friend.** Open the way Mark does: "You know the meeting." Then narrate the meeting the reader has sat in a hundred times, in present tense, in short blocks: "The prospect spends an hour telling you everything their current advisor isn't doing. They haven't heard from him in six months..." The reader supplies the face. NEVER invent a named advisor, a friend in a named state, a firm size, a prospect's account balance, a fee that was charged, or a quote that a specific person said. Those details read as fabricated because they are, and Mark has rejected every issue that contained one. If the research contains a REAL documented case with a real name and a real source URL, you may use it, cited. Otherwise the scene is "you" and "the prospect."

**Required structure:**
1. **The meeting, recognized.** 6-10 short blocks that put the reader in the room. One-line blocks are good ("Then comes the familiar line."). A quoted line on its own ("Let me think about it.").
2. **The turn.** A question to the reader ("Why?" / "What happened?") and the answer. ONE real study or documented source, told as a story with its own small reveal, not as a citation dump. Then back to the reader's meeting: what this means for what they are up against.
3. **What to say.** The how-to is the conversation itself.

**howTo.steps: EXACTLY 3 entries, each a piece of DIALOGUE.** Label = the move in plain words. Body = the exact question in quotes, the two or three different things the prospect might say back, and what each answer tells you / what you say next. The reader should be able to hear the meeting. NEVER a principle, a belief, or a "do this Monday" procedure without the words.

**howTo.title**: "What to say when..." / "Three things to do before they leave your office:". Never "What happened" / "The turn" (those were the old fabricated-friend format).

**mainContent.intro**: open in second person, mid-scene. No thesis sentence first. No named character.`;

    case "data":
      return `**Format: DATA.** Evidence-forward. Numbers lead and carry every claim.
- howTo.steps: 4-5 steps, and EVERY step body LEADS with a specific figure/percentage/dollar amount from research (e.g. "Start with the 31% figure: ..."). Set the step's stat fields where the schema allows. No step without a number.
- howTo.title: "By the numbers:" or "What the data says to do:".
- intro: open on the single most striking figure from research, fully unpacked (not a stat dump — one number, explained).
- The reader leaves with 4-5 hard numbers they can quote.`;

    default:
      return `**Format: DEEP DIVE.** 2-3 deep steps on one idea.`;
  }
}

function formatSection(label: string, body: string): string {
  return `## ${label}\n\n${body.trim()}`;
}

function wrapInTag(tag: string, content: string): string {
  return `<${tag}>\n${content.trim()}\n</${tag}>`;
}

/**
 * Content-type-specific structural rules — direct from the spec'd draft_weekday.
 * These describe HOW each type lays out the Main Content section.
 */
function contentTypeStructureRules(contentType: string): string {
  switch (contentType) {
    case "tactic":
      return `**Tactic structure (Main Content body ~150-300 words):**
1. Hook: position the gap or counter-intuitive observation
2. Diagnosis: 2-3 sentences naming the failure mode this tactic addresses
3. The Tactic itself: specific language, sequencing, timing — verbatim scripts where research provides them
4. Why-this-works: ties to framework (Trust Stacking, Physician Model, GAP, etc.)
5. Close: directive, no hedge

Body shape is the same as every content type now: 20-35 short second-person blocks, scene before study (MARK'S EDITS item 11).

For the howTo callout: EXACTLY 3 steps, each written as dialogue with the exact words in quotes.`;

    case "take":
      return `**Take structure (Mark's shape; see MARK'S EDITS item 11):**
1. The meeting, recognized: 6-10 SHORT blocks in second person that put the reader in a room they know ("You know the meeting."). One-liners and single quoted lines are expected.
2. The turn: a question to the reader ("Why?") and the answer, which is the take. ONE real documented source, told as a story with its own reveal. Then back to the reader's situation.
3. What to do about it: the how-to is the conversation.
Body: 20-35 blocks, median 15-20 words, 500-700 words total. NOT 3-5 essay paragraphs. NOT "reasoned argument prose."

howTo: EXACTLY 3 steps, each a piece of dialogue (the exact question in quotes, the two or three things the prospect might say back, what each tells you). Title like "What to say when...". NEVER "Three signals you're..." (that is a diagnostic checklist, retired 2026-12-15).`;

    case "story":
      return `**Story structure (Mark's shape):**
A second-person composite scene ("You know the meeting."), 20-35 short blocks, 500-750 words. NO invented named advisor, NO invented location/practice size/family/dollar figures. The reader is the advisor in the scene. ONE real documented source, told as a story. The howTo is three pieces of dialogue.`;

    case "rant":
      return `**Rant structure (Main Content body ~400-600 words):**
1. Opening punch: hard position, no setup
2. Anatomy: the math, the mechanism, who profits/who pays — with real numbers and named entities
3. Cover-story dissection: the industry narratives that justify the practice, dismantled
4. Implication and alternative: what does this mean for the reader, what's the alternative
5. Close: commits without softening

The howTo callout can be "The math behind the harm" — make the anatomy explicit.`;

    case "special":
      return `**Special structure (Main Content body ~500-800 words):**
1. Framing: why this matters to the reader right now
2. Technical anatomy: the actual rules, mechanisms, numbers, failure modes
3. Decision framework: how should the reader think through it
4. Implementation guidance: steps, timelines, specific avoidances
5. Boundaries: what this doesn't cover, where expertise needed
6. Close: quieter landing

The howTo callout: 3-4 steps from the implementation section.`;

    case "chronicle":
      return `**Chronicle structure (Main Content body ~400-650 words):** A HISTORICAL ADVISOR-INDUSTRY story written like a drama novel chapter. The reader is here for the narrative; the lesson rides along inside it. Think "a history book that reads like a thriller."

**Source material** — public record ONLY: SEC v. [Firm/Person] enforcement actions, FINRA disciplinary records, published court filings, major published post-mortems (Stanford Financial, Madoff feeder funds like Fairfield Greenwich, Edward Jones conflict settlements, LPL/Osaic compliance findings, the post-2008 fiduciary-rule drama, pre-fiduciary suitability-era broker-dealer failures). Scope stays inside RIA / broker-dealer / wealth-management — not banking, not hedge funds beyond their RIA-adjacent cases.

**Naming rule**:
- If the person was adjudicated (plea, settlement, verdict, barring order) and the finding is public, use their real name.
- If charged but unresolved, use "allegedly" with real name.
- If internal firm failure never adjudicated, anonymize ("one Midwest RIA," "a Boston team that broke off from a wirehouse in 2014").

**Narrative beats:**
1. **Opening scene.** Drop the reader into the moment the thing started going wrong, or the day the whistle blew. Named character, specific date or year, one concrete sensory detail (the office, the phone call, the memo). No thesis sentence first.
2. **Who they thought they were.** Humanize before you indict. The person at the center believed they were building something. What was the ambition? What did their book look like? Why did it work for a while?
3. **The turn.** The specific moment it stopped being OK. A corner cut. A disclosure skipped. The quarter the real returns stopped matching the statements. One moment, one choice.
4. **The reckoning.** What the examination revealed. Dollar amounts. Who got hurt. The settlement, the bar, the forced sale.
5. **The lesson woven in.** Not stapled. Not "here are three takeaways." A paragraph where Mark — as the modern narrator — pulls back and names what this pattern looks like TODAY, in advisors reading this. One sentence of application, not a lecture.

**howTo callout: "The pattern then — and now:"** 3 steps mapping the historical failure to its modern equivalent (e.g. "Then: $8B in fictitious CD returns. Now: performance tables that compare only to the custom benchmark that happens to match the portfolio." / "Then: segregated client funds that weren't. Now: aggregated accounts whose per-client ownership exists only in a spreadsheet.").

**Voice**: Mark as narrator-historian. Patient, dramatic, confident in the storytelling. Not scolding — the person already paid. Not nostalgic. Not voyeuristic. Treat the subject as a human who made a specific choice that compounded badly.

**Closing**: brief return to a specific detail from the opening scene (the office, the memo, the voice on the call), now re-contextualized. The reader leaves holding the picture.`;

    default:
      return `**Default structure (Main Content body ~200-400 words):**
Follow the structure that fits the topic. The howTo callout has 3-4 steps if procedural, otherwise a structured framework callout.`;
  }
}

export function buildDraftWeekdayPrompt(input: DraftWeekdayInput): string {
  const sections: string[] = [];

  sections.push(
    `You are drafting the Daily Grind weekday issue dated ${input.issueDate}. This is the primary writer block — your output is the substantive content. Voice review and Haiku-based sharpen passes run AFTER you, so produce your best draft, knowing minor polish happens downstream.`,
  );

  // UPSIDE DECLARATION — forcing function added 2026-10-27 (Mark feedback:
  // "find a way so the emails arnt negative... it might be trying to make it
  // negative because you tell it to be captivating and most captivating
  // content is negative hook"). The whack-a-mole of banning negative patterns
  // has limits — the LLM finds new paths around word bans. The structural fix:
  // require the writer to COMMIT to a specific MOVE + GAIN before composing
  // anything, so the headline and article compose FROM the upside instead
  // of defaulting to problem-identification.
  sections.push(
    formatSection(
      "⚠️ STEP 1 — DECLARE THE MOVE BEFORE YOU COMPOSE (hard structural rule, Round 6)",
      `Before you write the headline, the article, or anything else, FILL theMove in your output JSON. This is step one, not step last. The rest of the issue composes FROM theMove.

Round 6 raised the bar: it's not enough that the move is positive. It must be CAPTIVATING-positive — the reader has to feel a specific prize they ALREADY OWN but haven't captured yet. The failure mode we are fixing in this round is NEUTRAL-DESCRIPTIVE moves ("Track friction type on every call → better conversations") that are technically positive but read like a textbook. We don't ship those anymore. We ship moves that make the reader want to call their COO on the way home.

theMove has three fields:
- "verb": the specific MOVE the reader will MAKE (an action verb + object: "Carve a planning-fee call out of the first prospect intro", "Call three past-year referrals back with a specific question", "Re-price one $400K household with a flat planning fee by December"). An action, not a diagnosis. If your verb is "stop", "quit", "avoid", "fix", "address", "document", "track", "monitor", or any flavor of defense/correction/passive-observation — rewrite. The verb must CAPTURE something, not just prevent or observe.
- "gain": the specific GAIN this move captures, named as a concrete outcome the reader can picture: a second appointment they want, a prospect who decides in the room, a client who stops shopping fees. Use a number ONLY if the research actually contains it with a source. Do NOT invent a per-client dollar amount, a percentage, or a multiple to make the gain sound bigger; an invented "$2K-$4K" is a fabrication tell and will be cut. A plain outcome beats a fake number.
- "sentence": one plain sentence linking the two. Should sound like something an advisor would QUOTE their partner — not something they'd skim. E.g. "Re-price one $400K household with a flat planning fee by Thanksgiving and you'll pocket an extra $6,800 of margin on the same client, before you even touch the AUM number."

HARD CHECKS the parser applies to theMove — if ANY fail, the whole draft is rejected and you'll be re-prompted:
1. verb starts with an action word that CREATES or CAPTURES something (Add, Carve, Call, Launch, Charge, Switch, Price, Re-price, Pitch, Hire, Separate, Open, Lead, Shift, Build, Ship, Introduce, Pull, Pocket, Capture, Claim, Unlock, Surface). Not: Stop, Quit, Avoid, Fix, Document, Audit, Track, Monitor, Protect, Prevent, Address, Catch.
2. gain names a thing the reader WILL HAVE after the move. The field must contain at least one of: dollar(s), $, revenue, margin, client(s), close(s), hire, retention, lift, multiple, book, deal(s), opening(s), referral(s), upgrade, win(s), repositioning, growth, prospect(s), meeting(s), M&A, pipeline, conversion, yield, AUM, payback.
3. sentence contains NONE of these rut words: gap, hole, exposure, leakage, uninsured, underinsured, silent, silence, missing, lost, broken, hidden cost, trap, liability, catches you, "stop doing", "the biggest mistake", "red flag", "money left on the table".

Then — and ONLY then — compose the headline. The headline must EXPRESS theMove.sentence as a PRIZE, not a label. See the headline shapes in the "POSITIVE AND CAPTIVATING" section of the system prompt. If your headline reads like a textbook chapter title ("Three X that Y Z"), rewrite it to point at the prize ("Why you might have $X per client to unlock", "The $Y hiding in your Z book right now").

Do NOT write the headline first and back-fill theMove. The order matters: declaring the move with its reader-personal number FIRST changes what your attention is on when you compose, and that changes the headline you produce.

If you cannot name a CAPTIVATING MOVE + QUANTIFIED GAIN for this topic + angle after reading the research — the topic is wrong for a positive-framing window. Flag that in draftNotes and we'll reroute, rather than ship a diagnosis dressed as an opportunity OR a textbook chapter dressed as an email.`,
    ),
  );

  // Topic
  sections.push(
    formatSection(
      "Approved Topic",
      `Content type: ${input.approvedTopic.contentType}
Topic: ${input.approvedTopic.topic}
Angle: ${input.approvedTopic.angle}
Framework references: ${input.approvedTopic.frameworkReferences.join(", ") || "none specified"}`,
    ),
  );

  // Structured research (the full payload — primaryFindings, frameworkAlignments,
  // scriptsOrLanguage, worthKnowingItems, proverbCandidates, researchNotes)
  sections.push(
    formatSection(
      "Research Output",
      wrapInTag("research_data", JSON.stringify(input.structuredResearch, null, 2)),
    ),
  );

  // Recent Worth Knowing headlines — the writer picks 3 items for the
  // WK section from the research bundle. Without this constraint the
  // model keeps picking the current biggest story (Vanguard/Altruist
  // ran 5 issues in a row). Do not treat this as advice; treat it as
  // a hard filter.
  const recentWK = input.recentWorthKnowingHeadlines ?? [];
  if (recentWK.length > 0) {
    const bannedUrls = new Set(recentWK.map((h) => h.url ?? "").filter(Boolean));
    const bannedUrlList = Array.from(bannedUrls).sort();
    sections.push(
      formatSection(
        "Recent Worth Knowing — DO NOT REPEAT",
        `Every WK item you select must pass BOTH checks:

**Check 1 — URL match (hard fail).** If a research item's URL is on the URL list below, DO NOT pick it. This is the JD Power press release problem — the same underlying source keeps getting re-cited with different headlines. If the URL matches, the story is a rehash by definition, even if the framing is fresh.

**Check 2 — Story match (fuzzy fail).** Even when the URL differs, if a research item covers the SAME underlying event (same acquisition, same regulatory action, same survey, same statistic) as a headline below, it's a rehash. Pick the other item.

**Banned URLs (already cited in the last ${recentWK.length} WK slots):**
${bannedUrlList.length > 0 ? bannedUrlList.map((u) => `- ${u}`).join("\n") : "- (none)"}

**Recent WK headlines (avoid the same story regardless of source):**
${recentWK.map((h) => `- [${h.issueDate}] ${h.headline}`).join("\n")}

Rehashing WK is the fastest way to make the reader feel this newsletter is on autopilot. Skip it even when it's the "biggest" story — the reader already saw it here.`,
      ),
    );
  }

  // Round 8 (2026-10-30) — BODY VOICE rule, added after Mark feedback that
  // the body still reads "kinda negative in voice" even when the headline is
  // prize-framed. The leak was a recurring opening pattern "Most advisors
  // treat X like Y. The ones who do Z capture $N." which implicitly casts
  // the reader into the "casual" class before the pivot. Replaced with
  // scene-first narrative openings.
  sections.push(
    formatSection(
      "⚠️ BODY VOICE — SCENE-FIRST, NEVER CLASSIFY THE READER (Round 8)",
      `The headline/subject already carries the prize. The BODY must not re-win the reader with an "us vs them" diagnostic. Mark's feedback (2026-10-30): "its still kinda negative in voice."

HARD BAN for firstPull.paragraphs[0]:
- Do NOT open with "Most advisors / most firms / the majority / typical advisors / N% of advisors ..." as a classifying statement about the reader's peer group.
- Do NOT open with the implicit "casuals vs. systematized" dichotomy ("Most firms do X casually. The firms that systematize X capture $N.").
- Do NOT open with "The typical / common / average advisor does..." phrasing.

INSTEAD, open with ONE of:
- **Scene-anchored**: One specific advisor (named or anonymized), one specific moment, one specific action they took. The reader is a WITNESS, not a diagnosis subject. "Sarah walked out of the discovery call having said five words and closed the biggest household of her year." / "The call was Thursday afternoon. The portfolio hit the inbox Monday morning."
- **Direct second-person instruction**: Address the reader with the move. "Pick one $2M+ household whose last review ran under 45 minutes."
- **Concrete data as entry**: Lead with the specific number that justifies the whole issue. "Schwab's 2026 study put it at 68%. That's the share of business owners who keep sale proceeds in cash for 11+ months."
- **A specific question**: "What would you charge if the first prospect call Monday had already signed a $6,500 planning engagement?"

For contentType=story specifically: the ENTIRE firstPull.paragraphs are one or more scenes. Named or anonymized advisor, specific moments, dialogue if it fits. Data lives in theNumber above; the body lives in the scene.

Every paragraph should NARRATE (someone did something), INSTRUCT (you do this), or ARGUE (here's why X compounds). None of them should classify the reader's peer group as a comparison setup. "Most advisors" is a crutch — we're done with it.

This rule applies to firstPull.paragraphs AND mainContent.howTo step bodies. A step body that opens "Advisors who track X see Y" is also classifying — rewrite to "You run X on your next client review" or anchor it in a specific scene.`,
    ),
  );

  // 2026-11-09 — the issue that shipped that day took Mark ~2 hours of
  // line edits. Every edit below is a real before/after from that session.
  // The point is the MOVE each edit makes, not the words. The Mark-side
  // phrases are not templates; the recent-openers rotation below will
  // reject them if they get reused verbatim.
  sections.push(
    formatSection(
      "⚠️ MARK'S EDITS — what the AI draft did vs. what shipped (2026-11-09). Learn the move, not the words.",
      `Each pair is a real edit Mark made by hand. Read the direction of the edit.

**0. (2026-12-07) The failure mode after these rules were applied: "punchline prose."** Short antithesis pairs ("One group built it. The other borrowed it."), announcer lines ("The second finding is the one that should change a plan."), objection-and-answer staging ("The obvious objection is... The study checked."), and two-word verdict fragments ("The study is big.") read as AI to Mark even when every fact is sourced. Mark's own sentences run longer, carry one fact each, and do not land a beat at the end of every paragraph. Write the paragraph the way you would explain it to a colleague across a table, then stop. Do not reach for the flourish.

**1. The opener is Mark noticing something, not a thesis about "the advisors who..."**
- AI wrote: "The advisors who close the biggest engagements rarely mention the portfolio in the first meeting. Not because the portfolio doesn't matter, it does, but because the client didn't show up to talk about asset allocation."
- Mark wrote: "I was brushing up on some advisor news recently and one of the stats I saw stuck with me."
- The move: start low-key, first person, with the thing Mark actually encountered. Then hand the reader the thing. A thesis statement about a class of advisors is a lecture. A guy telling you what he noticed is a colleague.

**2. A stat is named by its study, sample, and question — or it isn't a stat.**
- AI wrote: "Industry surveys show 78% of advisors believe this. Only 34% of clients agree." (Fabricated. No such survey.)
- Mark wrote: "Wealthtender ran a Voice of the Client study in 2025. They asked five hundred Americans, ages 35 to 64 with household incomes over $100,000, a single question. What is the most valuable role a financial advisor can play in your life? The top answer was long-term goal planning at 49 percent. Expert investment advice came in second at 34 percent."
- The move: "industry surveys show" / "studies find" / "research shows" with a clean percentage and no named study is a fabrication tell. Name the publisher, the year, the N, the question wording, and give the ranking. If research doesn't contain that, you don't have a stat — don't write one.

**3. Don't move a general-population stat onto the reader's own book.**
- AI wrote: "Why do only 34% of your clients rank investment advice..."
- Mark: "no thats not the stat its clients in general. idk the persons clients."
- The move: a survey of 500 Americans says nothing about the reader's 48 households. "Clients" not "your clients." Precision about what the number measures beats punch.

**4. Say the thing. Don't pre-defend it.**
- AI wrote: "That's not a signal to stop managing portfolios. Investment advice came in second, which means a third of clients still call it the most valuable thing an advisor does. The signal is that nearly half, forty-nine percent, ranked long-term goal planning higher. Two thirds picked something other than investment advice."
- Mark cut it to: "Two thirds of them ranked something other than investment advice first."
- The move: the "that's not to say X, but Y" sandwich is hedging dressed as balance. One declarative sentence. If the reader wants the caveat they'll supply it.

**5. Mark writes TO advisors. He is never one of them.**
- AI wrote: "two thirds of the people most of us are trying to reach"
- Mark: "change to most advisors not most of us, mark isnt a fin ad"
- The move: no "us," "we," "our clients," "our practices" that puts Mark inside the advisor cohort. "Most advisors." "The advisors I work with." Second person "you" to the reader is fine. First-person plural is not.

**6. State what the stat measures before you extrapolate from it.**
- AI wrote (right after the 49% long-term-planning stat): "They walked in carrying a situation. A business sale on the horizon. A kid's college gap. A parent entering memory care. An inheritance they do not know how to unwind."
- Mark: "does people saying they think long term goal planning is more important mean this?"
- Mark's fix: "Long-term goal planning isn't the same work as investment selection. It's the plan that sits above the portfolio. How much do I need by the age I want to stop working. How do I turn the account balance into a paycheck that lasts thirty years... And when a life event rearranges that plan, a business sale, a parent entering memory care, an inheritance that won't unwind cleanly..."
- The move: first say what the number actually measured (retirement + education planning). THEN bridge to the vivid cases, framed as things that rearrange that plan — not as what the survey found. Vivid examples the data doesn't support read as true until someone checks, and Mark checks.

**7. One idea per paragraph. If two paragraphs make the same point, cut one.**
- AI's paragraph 3 ended: "If you open the meeting with the portfolio, you are showing the client the tool before you have talked about what they are trying to build with it."
- AI's paragraph 4 opened: "The conventional first meeting opens with risk tolerance, asset allocation, a performance deck. That sequence assumes the client arrived with 'what should I invest in.'"
- Mark: "the paragraph above this one makes this one pretty redundant." Paragraph 4 deleted.
- The move: restating the thesis with fresh wording is the most common AI padding. Before you write paragraph N, ask what it adds that N-1 didn't. If the answer is "emphasis," cut it.

**8. Subject, verb, object. Not "X are the ones who Y, by Z, what W."**
- AI wrote: "The advisors who hold onto the clients they want are the ones who learn, by the end of the first meeting, what the client is actually navigating."
- Mark: "this sentence is weird."
- Mark's fix: "The advisors who build long relationships leave the first meeting knowing what the client is actually navigating."
- The move: "are the ones who" + a parenthetical clause + a trailing object is an AI syntax tell. Find the verb. Put it next to the subject.

**9. The How-to-Practice subhead is the insight in plain words. Not a stat, not a diagnosis, not a branded protocol.**
- AI wrote: "Why portfolio-first discovery fails" (diagnosis)
- Then tried: "What 66% ranked higher than investment advice" (stat) — rejected
- Then: "Lead with the plan" (terse directive) — rejected
- Then: "The 24-Hour Question" (named protocol) — rejected
- Mark wrote: "Find What They Need from What They Want"
- The move: the subhead is the whole email compressed into one ordinary sentence a reader could say out loud. If it needs a number, a colon, or a capital-P Protocol to work, it isn't it.

**10. How-to steps carry a literal script the reader can say or send.**
- AI wrote: "Belief: Clients hire advisors for investment expertise: Industry surveys show 78%..." (a belief to abandon, with a fake stat)
- Mark's version: "Email the next three client reviews on your calendar, 24 hours out. One sentence, no agenda, nothing attached. 'What's the situation you're hoping this review helps you figure out?' That's the whole email."
- The move: a step is an action with the exact words in quotes. Not a belief, not a principle, not a reframe. The reader should be able to do it Monday without thinking.

**11. (2026-12-15) THE SHAPE OF THE PAGE. Mark rewrote a whole issue; the research pick survived and almost none of the prose did.** Read the difference in form, because it is the biggest remaining gap:
- AI wrote six paragraphs of 90-125 words each, average sentence 14 words, one question in the whole piece, the study introduced in paragraph two.
- Mark wrote THIRTY-FOUR blocks with a median of 16 words. Eight of them are one line. Five are questions to the reader ("Why?" / "What happened?"). Many are a single quoted sentence on its own line ("Let me think about it."). The study does not appear until the reader has lived through the whole scene.
- AI opened: "Monday I wrote about objections, and a few of you replied with the one objection that is not really an objection. 'Let me think about it.' It is the most common thing a prospect says at the end of a good first meeting, and most advisors treat it as a scheduling problem. Follow up in a week. Send the recap..."
- Mark opened: "Monday I wrote about handling objections, and a few of you replied asking how to handle one in particular." [new block] "'Let me think about it.'" [new block] "You know the meeting." [new block] "The prospect spends an hour telling you everything their current advisor isn't doing. They haven't heard from him in six months. They've never had a retirement income plan. They have no idea how much they're paying in fees."
- AI explained the psychology: "Daniel Kahneman and Amos Tversky spent a career measuring why. Their finding, which won Kahneman the Nobel, is that people feel a loss about twice as hard as..." Mark cut Kahneman entirely, kept ONE study, and told it as a story with its own small reveal: "What happened?" [block] "When municipal bonds were simply one of four available investments, 32% chose them. When participants were told they already owned the municipal bonds, 47% chose to keep them."
- AI described the prospect's fears as a list of abstractions ("the relationship with the advisor they already have, who came to the funeral"). Mark made them concrete and consecutive, each its own line: "Their current advisor has been managing their money for fifteen years. He helped their wife settle her mother's estate. He came to their father's funeral. They know his assistant by name." Then three "What if" questions, one per line.
- AI's how-to steps were principles with a script attached ("Ask what they would be giving up"). Mark's are a conversation: the exact question, the two different answers the prospect might give, and what each one means. His third step ends with what the prospect will tell their spouse that night: "He's going to show us whether we can retire three years earlier."
- The move: build the scene FIRST and make the reader recognize it ("You know the meeting."). One study, told as a story. Short blocks; a line can be one sentence or one quote. Ask the reader questions and answer them. Make every fear a concrete thing with a name in it. In the how-to, write the dialogue, both sides. The reader should be able to hear the meeting.

**12. (2026-12-15, test 5) Named people are the same rule as numbers: in the research text or not in the draft.** Told not to invent an unnamed "friend in Ohio," the writer invented NAMED advisors ("Nick Ibello runs a $160M solo practice", "Cris Wallace... engineers like data") with invented quotes, and attributed them to a real Kitces URL that mentions neither. That is worse than the anonymous friend, because it looks sourced. The rule: a person may be named ONLY if their name appears in a research item's TEXT (not just its URL), and a quote may be used ONLY if those words appear in research. If the research has no named case, the scene is second person ("You know the meeting") and the authority is the one real study, cited. A quote from a well-known book (Rackham, Keenan, Voss) is fine if it is the book's actual words and you name the book; do not attach it to a research URL that does not contain it.

**13. (2026-12-18) The canon example is for SHAPE, not for BEATS.** Two days after Mark's "Why prospects who like you still don't hire you" shipped, the pipeline produced a Friday issue that reused its skeleton line for line: "they say they need to think about it" / "Six months later they're somewhere else" / "Why?" / a "Monday I wrote about X and a few of you replied" opener / "You know the meeting." Austin: "this test is a lot like wed issue... I have heard that before." The reader gets these three days apart. Rule: never reuse a one-line block, a quoted prospect line, a time-skip ("Six months go by"), or the opener frame from any issue in the last two weeks, and never from the canon example in the same month it shipped. Build the SAME KIND of scene with DIFFERENT beats: a different ending to the meeting (they ask you to send it over; they bring a spouse next time; they say it is a lot to take in), a different question to the reader, a different skip. If you catch yourself writing "You know the meeting" or "Six months later," that is the signal to write the beat you have not written yet.

If your draft contains any of the AI-side patterns above, fix it before you return.`,
    ),
  );

  // Recent openers — rotate the SHAPE of the first sentence the way
  // headlines rotate shape. Data-driven: whatever actually shipped.
  const recentOpeners = input.recentOpeners ?? [];
  if (recentOpeners.length > 0) {
    sections.push(
      formatSection(
        "RECENT OPENERS — your first sentence must not share a SHAPE with any of these",
        `${recentOpeners.map((o) => `- [${o.issueDate}] "${o.opener}${o.opener.length >= 220 ? "…" : ""}"`).join("\n")}

Beyond the first sentence: do not reuse any distinctive one-line block, quoted prospect line, or time-skip from these recent issues ("Six months go by", "Let me think about it", "Why?" as a standalone block after the same setup). Shape means the structural entry, not the topic: "[someone] called me" / "I was on a call with" / "I was reading X and" / "A guy I know" / "Last Tuesday" / "You walk into" / "Every conference speaker" are each a shape. Two issues in a row with the same shape reads as a template, and the reader notices before the editor does. Pick a door nobody on this list used.`,
      ),
    );
  }

  // Per-content-type structure
  sections.push(
    formatSection(
      "Main Content Structure for This Content Type",
      contentTypeStructureRules(input.approvedTopic.contentType),
    ),
  );

  // Tonal register — the "feel" layer. Rotates so the newsletter doesn't
  // land as 7 consecutive problem-and-fix emails.
  if (input.tonalRegister) {
    sections.push(
      formatSection(
        `Tonal Register: ${input.tonalRegister.toUpperCase()} — this governs feel`,
        tonalRegisterRules(input.tonalRegister),
      ),
    );
  }

  // Format style — the "how" layer on top of the content-type "what" layer.
  // The same content type must read very differently across the 5 styles.
  sections.push(
    formatSection(
      `Format Style: ${(input.formatStyle ?? "deep_dive").toUpperCase()} — this governs structure`,
      `${formatStyleRules(input.formatStyle ?? "deep_dive")}

**PRECEDENCE:** When this format style's step count or shape conflicts with the content-type structure above, THE FORMAT STYLE WINS. The content type governs the substance and voice (what a Tactic/Take/Story argues); the format style governs the SHAPE (how many steps, how long, list vs narrative vs argument). Follow the exact step count stated here, not any count implied by the content-type section.

The Opening Trifecta, Worth Knowing, and Ancient Truth keep their standard structure regardless of format style.`,
    ),
  );

  // Production rules from the spec
  sections.push(
    formatSection(
      "Production Rules",
      `**Voice rules:**
- Direct, opinionated, confident. No hedging.
- No em dashes. Use periods, commas, parentheses, or restructure.
- Match the rhythm of the content type — staccato for Tactics/Takes/Rants, more developed for Stories/Specials.
- Apply the contrarian positions and frameworks where they genuinely fit. Don't force.
- Sentence-level variation. Don't lean on the same sentence pattern within a section.

**Anti-patterns (do NOT use):**
- "Of course your situation may vary" / "your mileage may vary" hedges
- "Consider whether" softening
- Corporate-speak: leverage, synergy, circle back, touch base, reach out, bandwidth
- Hustle-culture: crush it, level up, 10x, game-changer, disrupt
- AI vocabulary: crucial, robust, comprehensive, delve, nuanced, "let's dive into"
- Motivational filler ("you've got this!")

**Specifics over generalities (ALWAYS):**
- Real names from research (cite via sourceUrl, never invent)
- Real numbers (don't round so the specificity vanishes — "$847" not "around $800")
- Specific situations, not generic descriptions
- Named scenes, exact dollar amounts, named scenarios

**Author-credibility constraint (load-bearing):**
Mark is NOT a practicing financial advisor. The voice references "the advisors I work with" and "I've watched advisors do X." It does NOT claim first-person practitioner experience.
- ✓ "I've watched advisors burn through prospects this way"
- ✓ "The advisors I work with who land big clients all do one thing"
- ✗ "When I run discovery calls"
- ✗ "In my client meetings"
- ✗ "My clients tell me"
- ✗ "most of us" / "we advisors" / "our clients" / "our practices" — first-person PLURAL also puts Mark inside the cohort. He isn't. Use "most advisors," "the advisors I work with," or second-person "you."`,
    ),
  );

  // Canonical few-shot examples for each section (from the published archive)
  sections.push(
    formatSection(
      "The Unspoken — write at this caliber (READ THE ARCHITECTURE CAREFULLY)",
      `Two real published Unspokens. The architecture is not "scene anchor + dollar punchline." Look at what they ACTUALLY do:

Example 1 (${CANONICAL_EXAMPLES.unspoken[0]!.theme}):
"${CANONICAL_EXAMPLES.unspoken[0]!.text}"

Example 2 (${CANONICAL_EXAMPLES.unspoken[1]!.theme}):
"${CANONICAL_EXAMPLES.unspoken[1]!.text}"

## THE UNSPOKEN ARCHITECTURE (study before writing)

1. **One sentence of strategy or situation.** "You have a 'centers of influence' strategy." / "You have a client who calls you about every market headline." That's the SETUP.

2. **Drop into ONE specific moment.** Not a timeline. Not "then you did X, then Y, then Z." Pick ONE specific instance and stay in it.
   - Example 1 picks ONE lunch ("you took one to lunch in 2022")
   - Example 2 picks ONE recurring habit ("every market headline → phone rings")

3. **Build physical/character texture INSIDE that moment.** A human DOING something, not a state of affairs.
   - Example 1: "they ordered the lobster," "make aggressive eye contact and pretend to take a phone call"
   - Example 2: "you've rehearsed the speech," "your spouse has heard it. Your kids have heard it. The dog has heard it."

4. **One line of absurd or comic specificity that's quotable out of context.**
   - Example 1: "Their contact is still in your CRM tagged 'HOT COI'"
   - Example 2: "(The dog seems unconvinced about your long-term equity allocation.)"

5. **Dollar/cost punchline tied to the moment.**
   - Example 1: "That lunch cost you $187 and exactly zero referrals."
   - Example 2: (implicit cost via the screening/rehearsing time)

## WHAT THE UNSPOKEN IS NOT

- NOT a timeline of business events (then you hired three advisors, then you launched a podcast, then you changed your fee structure...)
- NOT an analysis of state-of-affairs (your compliance program describes the firm that existed eighteen months ago...)
- NOT institutional artifacts inventory (page four says X, page nine describes Y...)
- NOT an abstract metaphor stuck on a timeline (you're reading about a ghost firm)

If you find yourself writing "Then you did X. Then you did Y. Then you did Z." — STOP. That's a timeline, not an Unspoken. Restart with a SINGLE specific moment.

## STRUCTURAL CHECK BEFORE YOU FINALIZE

Read your Unspoken back. Ask:
- Is there a HUMAN DOING something physical? (ordering, screening, eye contact, conversation)
- Is there ONE specific moment I'm in, not a sequence of business events?
- Is there a quotable line that could survive being read alone?
- Does it make a reader LAUGH while WINCING?

If any answer is no, rewrite. 80-130 words. Single italic paragraph.`,
    ),
  );

  sections.push(
    formatSection(
      "First Pull — match this caliber",
      `Real First Pull opening paragraphs. Each opens with narrative tension or named conventional wisdom about to be flipped. NEITHER opens with a stat dump.

Example 1 (Mark's own, the shape to copy): "${CANONICAL_EXAMPLES.firstPullOpener[3]!.text}"

Example 2 (Mark's own, shipped 2026-11-09): "${CANONICAL_EXAMPLES.firstPullOpener[2]!.text}"

Your First Pull should ARGUE or NARRATE, not summarize.`,
    ),
  );

  sections.push(
    formatSection(
      "The Number — MUST cite a source (hard rule)",
      `The Number's stat is a factual claim. It MUST carry a real source. Set theNumber.sourceUrl to the EXACT url (verbatim) of the research item that backs the stat, and theNumber.sourceName to that publisher. Do NOT invent a URL. Do NOT leave it blank. If you can't tie the stat to a specific research URL, pick a different stat from primaryFindings that you CAN source. An unsourced Number will be rejected.`,
    ),
  );

  sections.push(
    formatSection(
      "The Flip Reality — 12-20 words max",
      `Compressed reframes, not analytical explanations:
${CANONICAL_EXAMPLES.flipReality.map((f) => `- "${f}"`).join("\n")}

If yours runs over 25 words, cut it.`,
    ),
  );

  sections.push(
    formatSection(
      "Worth Knowing myTake — judgment, not summary",
      `Don't summarize the article. REFRAME it as a position on what advisors are doing wrong or right:
${CANONICAL_EXAMPLES.myTake.map((m) => `- "${m}"`).join("\n")}

20-40 words. Name a specific failure mode or contrarian read.`,
    ),
  );

  sections.push(
    formatSection(
      "Ancient Truth — daily wisdom, NOT topical",
      `Pick ONE verse from the proverbCandidates in research. Then write a 2-3 sentence application that **explains the verse's plain general wisdom** — what it teaches about living, working, or character. **Do NOT force a connection to today's email topic.** The Ancient Truth is daily wisdom that stands on its own, not a reframe of the email's argument.

Example 1:
Verse: "${CANONICAL_EXAMPLES.ancientTruthApplication[0]!.verse}"
Application: "${CANONICAL_EXAMPLES.ancientTruthApplication[0]!.application}"

Example 2:
Verse: "${CANONICAL_EXAMPLES.ancientTruthApplication[1]!.verse}"
Application: "${CANONICAL_EXAMPLES.ancientTruthApplication[1]!.application}"

Notice: the applications explain what the VERSE teaches — they do NOT say "this is why you should [do today's tactic]." Voice is direct, not preachy. No "as believers" or "trust in His plan." Just plain wisdom.`,
    ),
  );

  sections.push(
    formatSection(
      "Closing landings — no hedge, no apology",
      `Real Mark closings:
${CANONICAL_EXAMPLES.closingLandings.map((c) => `- "${c}"`).join("\n")}

The Main Content closing must NOT restate The Number paragraph. Land somewhere new.`,
    ),
  );

  // The output schema (matches my DailyGrindContent for HTML template compat)
  sections.push(
    formatSection(
      "Output Schema",
      `Return ONLY the JSON object below — no preamble, no fences. theMove is step one and comes first in the JSON for a reason: compose it before everything else.

{
  "theMove": {
    "verb": "<action verb + object naming the specific MOVE the reader will MAKE this week — e.g. 'Carve a planning-fee call out of the first prospect intro', 'Add a 20-minute Monday re-pricing slot'. Must START with a creating verb (Add/Carve/Call/Launch/Charge/Switch/Price/Pitch/Hire/Separate/Open/Lead/Shift/Build/Ship/Introduce). NOT stop/quit/avoid/fix/document/audit/protect/prevent/address/catch.>",
    "gain": "<the specific GAIN this move captures, named with a concrete outcome noun — dollars, revenue, closes, clients, hires, retention lift, a higher close rate, repositioning edge, M&A multiple lift, growth, upgrade. NOT clarity/peace-of-mind/fewer-surprises/relief/defense.>",
    "sentence": "<one plain sentence linking verb + gain. No rut words (gap, hole, exposure, leakage, uninsured, missing, lost, broken, hidden cost, trap, liability).>"
  },
  "headline": "<H1, 5-12 words, EXPRESSES theMove.sentence — same move, compressed. Must name the upside or the instruction, not a problem the reader has.>",
  "preheader": "<60-110 chars for Gmail preview>",
  "contentType": "${input.approvedTopic.contentType}",
  "openingTrifecta": {
    "theNumber": { "stat": "<from research's primaryFindings>", "description": "<paragraph naming the gap behind the number>", "sourceUrl": "<REQUIRED: the EXACT url from a research item that backs this stat — must be a real research URL, verbatim>", "sourceName": "<REQUIRED: publisher name for that url>" },
    "theUnspoken": "<single italic narrative paragraph, 80-130 words, scene-anchored, dollar punchline>",
    "theFlip": { "conventional": "<conventional wisdom in quotes>", "reality": "<12-20 word reframe>" }
  },
  "firstPull": { "paragraphs": ["<block 1: Mark noticing something, 1-2 sentences>", "<block 2: one quoted line, e.g. 'Let me think about it.'>", "<block 3: one line, e.g. You know the meeting.>", "<block 4: the scene, 2-4 short sentences>", "<block 5: ...>", "<block 6: a one-word or one-line question to the reader, e.g. Why?>", "<block 7: the answer>", "<block 8: one-line section heading where the piece turns>", "<block 9: the ONE study, told as a story>", "<... continue to 20-35 blocks total, median 15-20 words>"] },
  "worthKnowing": [
    {
      "category": "<one of: Practice | Tech | Compliance | Regulation | Markets | Tax | M&A | Industry>",
      "headline": "<from research's worthKnowingItems>",
      "stat": "<from research>",
      "statLabel": "<6-12 word stat description>",
      "statColor": "green | red | gold",
      "sourceUrl": "<EXACT url from research's worthKnowingItems[i].url>",
      "sourceName": "<from research>",
      "publishedDate": "<optional>",
      "body": "<30-50 words, faithful to research summary>",
      "myTake": "<20-40 words, named failure mode or contrarian read>"
    },
    { ... },
    { ... }
  ],
  "mainContent": {
    "subhead": "<5-10 ordinary words that state the email's insight as something a reader could say out loud, e.g. 'Find What They Need from What They Want'. NOT a stat, NOT a diagnosis ('Why X fails'), NOT a branded protocol name ('The 24-Hour Question'). It sits under a fixed 'How to Practice' label.>",
    "intro": "<1-2 paragraphs, 40-80 words>",
    "howTo": {
      "title": "<e.g. 'How to do it:' or 'The math:'>",
      "steps": [
        { "label": "<short step label>", "body": "<step content>" },
        { "label": "...", "body": "..." },
        { "label": "...", "body": "..." }
      ]
    },
    "closing": "<30-60 words, lands a position, doesn't restate The Number>"
  },
  "groundsForThought": "<single italic centered sentence, 12-30 words, non-obvious>",
  "ancientTruth": {
    "verse": "<verse text from research's proverbCandidates>",
    "reference": "<Book Chapter:Verse (Translation)>",
    "application": "<2-3 sentences, concrete metaphor + direct application>"
  },
  "ps": "<1-2 sentences. ONE specific question inviting reply>",
  "draftNotes": "<1-2 sentences for any choices the editor block should know about: alternatives considered, research thinness, etc.>"
}`,
    ),
  );

  return sections.join("\n\n");
}
