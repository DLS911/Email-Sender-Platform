/**
 * Daily Grind HTML email template.
 *
 * Faithful reproduction of the published Daily Grind structure as seen in
 * mford4444/castorabbott-website/newsletter/grind/ (e.g. 2026-02-25-*).
 * Every visual element from the reference issue is here: opening trifecta,
 * First Pull, Worth Knowing with stat callouts, sponsor block, the tactic
 * with how-to box, Grounds for Thought, Ancient Truth, sign-off, P.S., footer.
 *
 * Styles are inline (email-safe). Table-based layout for client compatibility.
 */

export type DailyGrindContentType = "tactic" | "take" | "story" | "rant" | "special" | "chronicle";

export type WorthKnowingItem = {
  category: string;
  headline: string;
  stat?: string;
  statLabel?: string;
  statColor?: "green" | "red" | "gold";
  sourceUrl: string;
  sourceName?: string;
  publishedDate?: string;
  body: string;
  myTake: string;
};

export type HowToStep = {
  label: string;
  body: string;
};

export type DailyGrindContent = {
  /**
   * UPSIDE DECLARATION — writer must fill this BEFORE composing the headline.
   * Not rendered. Added 2026-10-27 as a structural forcing function against
   * negative-hook drift: by committing to a MOVE + GAIN first, the headline
   * and article compose FROM an upside instead of defaulting to problem-
   * identification. Optional in the type for back-compat with pre-2026-10-27
   * issues that don't have it; required in the writer's output schema (parse
   * triggers regen if missing or problem-shaped).
   */
  theMove?: { verb: string; gain: string; sentence: string };
  headline: string;
  preheader: string;
  contentType: DailyGrindContentType;
  openingTrifecta: {
    theNumber: { stat: string; description: string; sourceUrl: string; sourceName: string };
    theUnspoken: string;
    theFlip: { conventional: string; reality: string };
    /**
     * When set, the renderer shows ONLY this one opening (spec ship-1-of-3 per
     * 04:605-647). The other two are preserved in the JSON for trace/learning.
     * Omitted → renders all three stacked (legacy behaviour).
     */
    selectedType?: "number" | "unspoken" | "flip";
  };
  firstPull: { paragraphs: string[] };
  /**
   * Optional inline image inside the main article. Rendered after the
   * paragraph at index `afterParagraph` (0-based; -1 = above the first
   * paragraph). Added 2026-11-23 for the Thanksgiving issue (Mark: "include
   * a image of lincoln at a rally ... before the proclamation").
   */
  inlineImage?: { url: string; alt: string; caption?: string; afterParagraph: number };
  worthKnowing: WorthKnowingItem[];
  mainContent: {
    subhead: string;
    intro: string;
    howTo: { title: string; steps: HowToStep[] };
    closing: string;
  };
  groundsForThought: string;
  ancientTruth: { verse: string; reference: string; application: string };
  ps: string;
  /**
   * Optional per-issue sponsor block. When absent the template renders the
   * standing Castor Abbott appointments block. Added 2026-11-23 for the
   * Thanksgiving issue's Black Friday announcement (Mark: "have the segment
   * be black to stick out").
   */
  sponsor?: {
    label?: string;
    headline: string;
    body: string;
    /** Omit both (or pass empty strings) to render the block with no link line. */
    ctaLabel?: string;
    ctaUrl?: string;
    theme?: "light" | "dark";
    /** true = render no sponsor block at all (2026-12-11: Treasure pitch folded into the how-to instead). */
    hidden?: boolean;
  };
};

export type RenderInputs = {
  issueDate: string;
  unsubscribeUrl: string;
  webArchiveUrl?: string;
};

const COLOR_MAP: Record<"green" | "red" | "gold", string> = {
  green: "#5a9a6a",
  red: "#c45a4a",
  gold: "#c4a882",
};

const CONTENT_TYPE_LABEL: Record<DailyGrindContentType, string> = {
  tactic: "The Tactic",
  take: "The Take",
  story: "The Story",
  rant: "The Rant",
  special: "The Special",
  chronicle: "The Chronicle",
};

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function paragraphs(text: string): string {
  return text
    .split(/\n\n+/)
    .map((p) => `<p style="margin: 0 0 14px 0; color: #4a4540;">${escapeHtml(p.trim())}</p>`)
    .join("\n");
}

function renderTheNumber(theNumber: {
  stat: string;
  description: string;
  sourceUrl: string;
  sourceName: string;
}): string {
  const sourceLine =
    theNumber.sourceUrl && theNumber.sourceName
      ? `<p style="font-size: 12px; color: #8a8178; margin: 8px 0 0 0;">Source: <a href="${escapeHtml(theNumber.sourceUrl)}" style="color: #8a8178; text-decoration: underline;">${escapeHtml(theNumber.sourceName)}</a></p>`
      : "";
  return `<tr>
  <td style="padding: 20px 18px; border-bottom: 1px solid #e8e4de;">
    <p style="font-size: 11px; font-weight: 700; color: #c4a882; text-transform: uppercase; letter-spacing: 1.5px; margin: 0 0 8px 0;">The Number</p>
    <p style="font-family: Georgia, 'Times New Roman', serif; font-size: 32px; font-weight: 700; color: #c4a882; margin: 0 0 8px 0; line-height: 1;">${escapeHtml(theNumber.stat)}</p>
    <p style="font-size: 15px; color: #4a4540; margin: 0;">${escapeHtml(theNumber.description)}</p>
    ${sourceLine}
  </td>
</tr>`;
}

function renderSponsor(sponsor: DailyGrindContent["sponsor"]): string {
  if (sponsor?.hidden) return "";
  const s = sponsor ?? {
    label: "A Word From Our Sponsor",
    headline: "Industry average: $5M. Our clients: $23M.",
    body: "Same effort. Different quality of prospect. We deliver appointments with investors averaging $2.36M in investable assets, looking for a good advisor.",
    ctaLabel: "See if you qualify →",
    ctaUrl: "https://go.oncehub.com/CastorAbbottTeam",
    theme: "light" as const,
  };
  const dark = s.theme === "dark";
  const boxBg = dark ? "#1a1715" : "#faf8f5";
  const boxBorder = dark ? "1px solid #1a1715" : "1px solid #e8e4de";
  const headColor = dark ? "#faf8f5" : "#2d2926";
  const bodyColor = dark ? "#d9d2c7" : "#4a4540";
  const label = s.label ?? "A Word From Our Sponsor";
  const hasCta = Boolean(s.ctaLabel && s.ctaUrl);
  // Body may carry blank-line paragraph breaks (2026-11-27 Black Friday block).
  const bodyParas = s.body.split(/\n\n+/).map((b) => b.trim()).filter(Boolean);
  return `<tr>
            <td class="section-gutter" style="padding: 0 40px;">
              <p style="font-size: 12px; font-weight: 700; color: #c4a882; text-transform: uppercase; letter-spacing: 2px; margin: 0 0 16px 0;">${escapeHtml(label)}</p>
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background-color: ${boxBg}; border: ${boxBorder}; border-radius: 8px;">
                <tr>
                  <td class="callout-inner" style="padding: 24px 20px; background-color: ${boxBg};">
                    <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
                      <tr class="sponsor-row">
                        <td class="sponsor-logo" style="width: 80px; vertical-align: top; padding-right: 20px;">
                          <img src="https://cdn.prod.website-files.com/62e057b9f7203c5b6fdf1a48/62e81abb175ad2b73e18ecdf_Castor-Abbott-Logo-Diamond-Webclip.jpg" alt="Castor Abbott" width="80" style="display: block; width: 80px; height: 80px; border-radius: 8px;">
                        </td>
                        <td class="sponsor-text" style="vertical-align: top;">
                          <p style="font-family: Georgia, 'Times New Roman', serif; font-size: 20px; font-weight: 700; color: ${headColor}; margin: 0 0 12px 0;">${escapeHtml(s.headline)}</p>
                          ${bodyParas.map((b, i) => `<p style="color: ${bodyColor}; font-size: 15px; margin: 0${i < bodyParas.length - 1 ? " 0 12px 0" : hasCta ? " 0 16px 0" : ""};">${escapeHtml(b)}</p>`).join("\n                          ")}
                          ${hasCta ? `<p style="margin: 0;"><a href="${escapeHtml(s.ctaUrl!)}" style="color: #c4a882; text-decoration: none; font-size: 15px; font-weight: 600;">${escapeHtml(s.ctaLabel!)}</a></p>` : ""}
                        </td>
                      </tr>
                    </table>
                  </td>
                </tr>
              </table>
            </td>
          </tr>`;
}

function renderTheUnspoken(text: string): string {
  return `<tr>
  <td style="padding: 20px 18px; border-bottom: 1px solid #e8e4de;">
    <p style="font-size: 11px; font-weight: 700; color: #c4a882; text-transform: uppercase; letter-spacing: 1.5px; margin: 0 0 8px 0;">The Unspoken</p>
    <p style="font-family: Georgia, 'Times New Roman', serif; font-size: 15px; font-style: italic; color: #2d2926; margin: 0; line-height: 1.5;">${escapeHtml(text)}</p>
  </td>
</tr>`;
}

function renderTheFlip(flip: { conventional: string; reality: string }): string {
  return `<tr>
  <td style="padding: 20px 18px;">
    <p style="font-size: 11px; font-weight: 700; color: #c4a882; text-transform: uppercase; letter-spacing: 1.5px; margin: 0 0 8px 0;">The Flip</p>
    <p style="font-size: 14px; color: #6b6560; margin: 0 0 6px 0;"><strong style="color: #9a8b7a;">Conventional:</strong> "${escapeHtml(flip.conventional)}"</p>
    <p style="font-size: 14px; color: #4a4540; margin: 0;"><strong style="color: #2d2926;">Reality:</strong> ${escapeHtml(flip.reality)}</p>
  </td>
</tr>`;
}

function renderWorthKnowingItem(item: WorthKnowingItem, isLast: boolean): string {
  const margin = isLast ? "margin-bottom: 0;" : "margin-bottom: 28px;";
  let statBlock = "";
  if (item.stat && item.statLabel) {
    const color = COLOR_MAP[item.statColor ?? "gold"];
    statBlock = `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin: 0 0 16px 0;">
  <tr>
    <td style="background-color: #faf8f5; border-left: 4px solid ${color}; padding: 16px; text-align: center;">
      <p style="font-family: Georgia, 'Times New Roman', serif; font-size: 36px; font-weight: 700; color: #2d2926; margin: 0 0 4px 0; line-height: 1;">${escapeHtml(item.stat)}</p>
      <p style="font-size: 13px; color: #6b6560; margin: 0; line-height: 1.4;">${escapeHtml(item.statLabel)}</p>
    </td>
  </tr>
</table>`;
  }
  const headlineHtml = item.sourceUrl
    ? `<a href="${escapeHtml(item.sourceUrl)}" style="color: #2d2926; text-decoration: none;">${escapeHtml(item.headline)}</a>`
    : escapeHtml(item.headline);

  const attributionBits: string[] = [];
  if (item.sourceName) attributionBits.push(escapeHtml(item.sourceName));
  if (item.publishedDate) attributionBits.push(escapeHtml(item.publishedDate));
  const sourceLine =
    attributionBits.length > 0 && item.sourceUrl
      ? `<p style="font-size: 12px; color: #9a8b7a; margin: 0 0 10px 0;"><a href="${escapeHtml(item.sourceUrl)}" style="color: #9a8b7a; text-decoration: none;">${attributionBits.join(" &bull; ")} &rarr;</a></p>`
      : "";

  return `<div style="${margin}">
  <p style="font-size: 11px; font-weight: 700; color: #c4a882; text-transform: uppercase; letter-spacing: 1.5px; margin: 0 0 6px 0;">${escapeHtml(item.category)}</p>
  <p style="font-family: Georgia, 'Times New Roman', serif; font-size: 18px; font-weight: 700; color: #2d2926; margin: 0 0 6px 0;">${headlineHtml}</p>
  ${sourceLine}
  ${statBlock}
  <p style="color: #4a4540; font-size: 15px; margin: 0 0 12px 0;">${escapeHtml(item.body)}</p>
  <p style="font-style: italic; color: #6b6560; font-size: 14px; padding-left: 16px; border-left: 2px solid #c4a882; margin: 0;"><strong>My take:</strong> ${escapeHtml(item.myTake)}</p>
</div>`;
}

function renderHowToBox(howTo: { title: string; steps: HowToStep[] }): string {
  const stepsHtml = howTo.steps
    .map(
      (s) =>
        `<p style="margin: 0 0 12px 0; color: #4a4540;"><strong>${escapeHtml(s.label)}:</strong> ${escapeHtml(s.body)}</p>`,
    )
    .join("\n");
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background-color: #faf8f5; border: 1px solid #e8e4de; border-left: 4px solid #c4a882; margin: 24px 0;">
  <tr>
    <td style="padding: 24px 18px;">
      <p style="font-family: Georgia, 'Times New Roman', serif; font-size: 18px; font-weight: 700; color: #2d2926; margin: 0 0 16px 0;">${escapeHtml(howTo.title)}</p>
      ${stepsHtml}
    </td>
  </tr>
</table>`;
}

function divider(): string {
  return `<tr><td style="padding: 0 40px;"><div style="border-top: 1px solid #e8e4de; margin: 32px 0;"></div></td></tr>`;
}

export function renderDailyGrindHtml(
  content: DailyGrindContent,
  inputs: RenderInputs,
): { html: string; text: string; subject: string; preheader: string } {
  const sectionLabel = CONTENT_TYPE_LABEL[content.contentType];
  const img = content.inlineImage;
  const inlineImageHtml = img
    ? `<img src="${escapeHtml(img.url)}" alt="${escapeHtml(img.alt)}" width="520" style="display: block; width: 100%; max-width: 520px; height: auto; border-radius: 6px; margin: 6px 0 ${img.caption ? "8" : "20"}px 0;">` +
      (img.caption
        ? `<p style="font-size: 12px; color: #8a8178; margin: 0 0 20px 0; line-height: 1.5;">${escapeHtml(img.caption)}</p>`
        : "")
    : "";
  const firstPullParagraphs = [
    ...(img && img.afterParagraph < 0 ? [inlineImageHtml] : []),
    ...content.firstPull.paragraphs.map(
      (p, i) =>
        `<p style="margin: 0 0 14px 0;">${escapeHtml(p)}</p>` +
        (img && i === img.afterParagraph ? `\n${inlineImageHtml}` : ""),
    ),
  ].join("\n");

  const worthKnowingItems = content.worthKnowing
    .map((item, i) => renderWorthKnowingItem(item, i === content.worthKnowing.length - 1))
    .join("\n");

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>The Daily Grind</title>
  <style>
    @media only screen and (max-width: 600px) {
      /* Stack the sponsor logo above the pitch text on mobile so the
         80px column doesn't crush the copy into a thin ribbon. */
      .sponsor-row { display: block !important; width: 100% !important; }
      .sponsor-logo { display: block !important; width: 100% !important; padding: 0 0 14px 0 !important; text-align: center !important; }
      .sponsor-logo img { margin: 0 auto !important; }
      .sponsor-text { display: block !important; width: 100% !important; padding: 0 !important; }
      /* Tighten the outer 40px gutters on very narrow screens for more copy width. */
      .section-gutter { padding-left: 24px !important; padding-right: 24px !important; }
      .callout-inner { padding-left: 16px !important; padding-right: 16px !important; }
    }
  </style>
</head>
<body style="margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background-color: #faf9f7; color: #2d2926; line-height: 1.7; font-size: 16px;">
  <div style="display: none; max-height: 0; overflow: hidden; mso-hide: all;">${escapeHtml(content.preheader)}</div>
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background-color: #faf9f7;">
    <tr>
      <td align="center" style="padding: 20px 0;">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="600" style="max-width: 600px; background-color: #ffffff;">

          <!-- HEADER -->
          <tr>
            <td style="background-color: #ffffff; padding: 28px 40px; border-bottom: 3px solid #c4a882;">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
                <tr>
                  <td>
                    <span style="font-size: 24px;">☕</span>
                    <span style="font-family: Georgia, 'Times New Roman', serif; font-size: 22px; font-weight: 700; color: #2d2926; vertical-align: middle; margin-left: 10px;">The Daily Grind</span>
                  </td>
                  <td align="right" style="color: #9a8b7a; font-size: 13px; font-weight: 500;">${escapeHtml(inputs.issueDate)}</td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- MAIN ARTICLE — 2026-10-22 Mark feedback round 2: the big
               gold stat above the headline was reading as a disjointed
               header strip ("its splitting it by having a percentage for
               some reason then the main text is there"). Removed. The
               stat can still live inside the body paragraphs when the
               writer chooses to anchor an argument to it. Headline +
               paragraphs now flow continuously. -->
          <tr>
            <td style="padding: 36px 40px 0 40px;">
              <h1 style="font-family: Georgia, 'Times New Roman', serif; font-size: 28px; font-weight: 700; color: #2d2926; line-height: 1.25; margin: 0 0 24px 0;">${escapeHtml(content.headline)}</h1>
              ${firstPullParagraphs}
            </td>
          </tr>

          ${divider()}

          <!-- SPONSOR — standing Castor Abbott block unless content.sponsor overrides it -->
          ${renderSponsor(content.sponsor)}

          ${content.sponsor?.hidden ? "" : divider()}

          <!-- HOW TO PRACTICE — formerly "The Tactic/Take/Story" label +
               mainContent.howTo box. 2026-10-22 template refresh: dropped
               the contentType-specific label (Tactic/Take/etc) in favor of
               a single "How to Practice" label since the whole newsletter
               is now one unified teaching move. The subhead + howToBox
               render inside this section; mainContent.intro and
               mainContent.closing are hidden to keep the section tight.
               2026-11-23: skipped entirely when there are no steps, so a
               special issue (Thanksgiving) can run without a how-to. -->
          ${content.mainContent.howTo.steps.length > 0 ? `<tr>
            <td style="padding: 0 40px;">
              <p style="font-size: 12px; font-weight: 700; color: #c4a882; text-transform: uppercase; letter-spacing: 2px; margin: 0 0 14px 0;">How to Practice</p>
              <h2 style="font-family: Georgia, 'Times New Roman', serif; font-size: 20px; font-weight: 700; color: #2d2926; margin: 0 0 12px 0;">${escapeHtml(content.mainContent.subhead)}</h2>
              ${renderHowToBox(content.mainContent.howTo)}
            </td>
          </tr>

          ${divider()}` : ""}

          <!-- SHOT OF WISDOM — renamed from Ancient Truth 2026-10-22.
               2026-10-26 per Mark: AI application paragraph dropped
               permanently ("no more of that feature"). Only verse +
               reference render. If the writer still produces an
               application string (legacy), it is ignored. -->
          <tr>
            <td style="padding: 0 40px;">
              <p style="font-size: 12px; font-weight: 700; color: #c4a882; text-transform: uppercase; letter-spacing: 2px; margin: 0 0 14px 0;">Shot of Wisdom</p>
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background-color: #faf8f5; border-top: 1px solid #e8e4de; border-bottom: 1px solid #e8e4de;">
                <tr>
                  <td style="padding: 24px 18px; text-align: center;">
                    <p style="font-family: Georgia, 'Times New Roman', serif; font-size: 16px; font-style: italic; color: #2d2926; margin: 0 0 8px 0;">"${escapeHtml(content.ancientTruth.verse)}"</p>
                    <p style="font-size: 13px; color: #9a8b7a; margin: 0;">${escapeHtml(content.ancientTruth.reference)}</p>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- SIGN OFF -->
          <tr>
            <td style="padding: 36px 40px 20px 40px;">
              <p style="margin: 0 0 4px 0; font-size: 16px; line-height: 1.7; color: #4a4540;">Keep grinding,</p>
              <p style="margin: 0; font-family: Georgia, 'Times New Roman', serif; font-size: 18px; font-weight: 700; color: #2d2926;">Mark ☕</p>
            </td>
          </tr>

          <!-- P.S. -->
          <tr>
            <td style="padding: 0 40px 44px 40px;">
              <p style="font-size: 14px; color: #6b6560; margin: 0;"><strong style="color: #4a4540;">P.S.</strong> ${escapeHtml(content.ps)}</p>
            </td>
          </tr>

          <!-- FOOTER -->
          <tr>
            <td style="background-color: #faf8f5; padding: 24px 40px; border-top: 1px solid #e8e4de; text-align: center;">
              <p style="margin: 0 0 12px 0;">
                <a href="${escapeHtml(inputs.webArchiveUrl ?? "https://castorabbott.com/newsletter/grind/")}" style="color: #9a8b7a; text-decoration: none; font-size: 13px; margin: 0 12px;">View in browser</a>
                <a href="${escapeHtml(inputs.unsubscribeUrl)}" style="color: #9a8b7a; text-decoration: none; font-size: 13px; margin: 0 12px;">Unsubscribe</a>
              </p>
              <p style="font-size: 12px; color: #9a8b7a; margin: 0;">The Daily Grind &bull; For advisors who want to grow their practice and live a great life</p>
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  const text = renderText(content, inputs);

  return {
    html,
    text,
    subject: content.headline,
    preheader: content.preheader,
  };
}

function renderText(content: DailyGrindContent, inputs: RenderInputs): string {
  // Updated 2026-10-22: text body mirrors the trimmed HTML — only sections
  // that actually render go in. The Unspoken / Worth Knowing / Grounds
  // for Thought are gone; First Pull paragraphs are the main article body;
  // Ancient Truth renders under its new "Shot of Wisdom" label.
  const lines: string[] = [];
  lines.push("THE DAILY GRIND");
  lines.push(inputs.issueDate);
  lines.push("");
  lines.push(content.headline.toUpperCase());
  lines.push("");
  const imgLine = content.inlineImage
    ? `[Image: ${content.inlineImage.alt}${content.inlineImage.caption ? `. ${content.inlineImage.caption}` : ""}] ${content.inlineImage.url}`
    : null;
  if (imgLine && content.inlineImage!.afterParagraph < 0) {
    lines.push(imgLine);
    lines.push("");
  }
  content.firstPull.paragraphs.forEach((p, i) => {
    lines.push(p);
    lines.push("");
    if (imgLine && i === content.inlineImage!.afterParagraph) {
      lines.push(imgLine);
      lines.push("");
    }
  });
  if (content.sponsor && !content.sponsor.hidden) {
    lines.push(`=== ${(content.sponsor.label ?? "A WORD FROM OUR SPONSOR").toUpperCase()} ===`);
    lines.push("");
    lines.push(content.sponsor.headline);
    lines.push(content.sponsor.body);
    if (content.sponsor.ctaLabel && content.sponsor.ctaUrl) {
      lines.push(`${content.sponsor.ctaLabel}: ${content.sponsor.ctaUrl}`);
    }
    lines.push("");
  }
  if (content.mainContent.howTo.steps.length > 0) {
    lines.push("=== HOW TO PRACTICE ===");
    lines.push("");
    lines.push(content.mainContent.subhead);
    lines.push("");
    lines.push(content.mainContent.howTo.title);
    for (const s of content.mainContent.howTo.steps) {
      lines.push(`  ${s.label}: ${s.body}`);
    }
    lines.push("");
  }
  lines.push("=== SHOT OF WISDOM ===");
  lines.push("");
  lines.push(`"${content.ancientTruth.verse}"`);
  lines.push(content.ancientTruth.reference);
  lines.push("");
  lines.push("Keep grinding,");
  lines.push("Mark");
  lines.push("");
  lines.push(`P.S. ${content.ps}`);
  lines.push("");
  lines.push(`Unsubscribe: ${inputs.unsubscribeUrl}`);
  return lines.join("\n");
}
