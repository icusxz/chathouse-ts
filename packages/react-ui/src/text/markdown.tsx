import { Fragment, type ReactNode } from "react";

const SAFE_URL_PROTOCOLS = new Set(["https:", "http:", "mailto:"]);
const ESCAPABLE_CHARS = new Set([
  "\\",
  "`",
  "*",
  "_",
  "~",
  "[",
  "]",
  "(",
  ")",
  ">",
]);

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9]/.test(ch);
}

function isSafeHref(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (!SAFE_URL_PROTOCOLS.has(parsed.protocol.toLowerCase())) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * Strips trailing sentence punctuation from a bare URL while keeping balanced
 * parentheses (e.g. Wikipedia links) intact.
 */
function trimBareUrl(raw: string): string {
  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1]!;
    if (ch === "." || ch === "," || ch === ";" || ch === ":" || ch === "!" || ch === "?" || ch === "'" || ch === '"') {
      end--;
      continue;
    }
    if (ch === ")") {
      const slice = raw.slice(0, end);
      let open = 0;
      let close = 0;
      for (let i = 0; i < slice.length; i++) {
        if (slice[i] === "(") open++;
        else if (slice[i] === ")") close++;
      }
      if (close > open) {
        end--;
        continue;
      }
    }
    if (ch === "]") {
      const slice = raw.slice(0, end);
      let open = 0;
      let close = 0;
      for (let i = 0; i < slice.length; i++) {
        if (slice[i] === "[") open++;
        else if (slice[i] === "]") close++;
      }
      if (close > open) {
        end--;
        continue;
      }
    }
    break;
  }
  return raw.slice(0, end);
}

/**
 * Finds the closing index for an inline delimiter (`**`, `~~`, `*`, `_`, `***`)
 * using CommonMark-style flanking checks so math (`2 * 3 * 4`) and snake_case
 * identifiers (`user_id_name`) do not accidentally format.
 */
function findInlineClose(
  text: string,
  from: number,
  delim: string,
  requireWordBoundary: boolean,
): number {
  const len = delim.length;
  if (from >= text.length || /\s/.test(text[from]!)) return -1;

  let pos = from;
  while (pos <= text.length - len) {
    const idx = text.indexOf(delim, pos);
    if (idx === -1) return -1;
    // Skip escaped delimiter
    if (idx > 0 && text[idx - 1] === "\\") {
      pos = idx + 1;
      continue;
    }
    // Must have non-empty, non-trailing-whitespace content
    if (idx > from && !/\s/.test(text[idx - 1]!)) {
      const after = text[idx + len];
      if (!requireWordBoundary || !isWordChar(after)) {
        // Avoid matching the first `*` of `**` when looking for single `*`
        if (len === 1 && after === delim && text[idx - 1] !== delim) {
          pos = idx + 2;
          continue;
        }
        return idx;
      }
    }
    pos = idx + 1;
  }
  return -1;
}

const MAX_INLINE_DEPTH = 4;

function parseInline(
  text: string,
  keyPrefix: string,
  depth = 0,
): ReactNode[] {
  const nodes: ReactNode[] = [];
  let buf = "";
  let i = 0;
  let tokenIdx = 0;

  const flushBuf = () => {
    if (buf) {
      nodes.push(buf);
      buf = "";
    }
  };

  while (i < text.length) {
    const ch = text[i]!;

    // Backslash escape for punctuation
    if (ch === "\\" && i + 1 < text.length && ESCAPABLE_CHARS.has(text[i + 1]!)) {
      buf += text[i + 1]!;
      i += 2;
      continue;
    }

    // Inline code span: `code`
    if (ch === "`") {
      const close = text.indexOf("`", i + 1);
      if (close > i + 1) {
        flushBuf();
        nodes.push(
          <code key={`${keyPrefix}-c${tokenIdx++}`} data-ch-md-code="">
            {text.slice(i + 1, close)}
          </code>,
        );
        i = close + 1;
        continue;
      }
    }

    // Markdown link: [label](url) — strictly allowlist http/https/mailto;
    // ignore image syntax `![alt](url)` so external images are never embedded.
    if (ch === "[" && (i === 0 || text[i - 1] !== "!")) {
      const closeBracket = text.indexOf("]", i + 1);
      if (closeBracket > i + 1 && text[closeBracket + 1] === "(") {
        const closeParen = text.indexOf(")", closeBracket + 2);
        if (closeParen > closeBracket + 2) {
          const rawLabel = text.slice(i + 1, closeBracket);
          const rawUrl = text.slice(closeBracket + 2, closeParen);
          const safeHref = isSafeHref(rawUrl);
          if (safeHref) {
            flushBuf();
            nodes.push(
              <a
                key={`${keyPrefix}-a${tokenIdx++}`}
                data-ch-md-link=""
                href={safeHref}
                target="_blank"
                rel="noopener noreferrer nofollow"
              >
                {depth < MAX_INLINE_DEPTH
                  ? parseInline(rawLabel, `${keyPrefix}-al${tokenIdx}`, depth + 1)
                  : rawLabel}
              </a>,
            );
            i = closeParen + 1;
            continue;
          }
        }
      }
    }

    // Bare http(s):// URL autolink
    if (
      (ch === "h" || ch === "H") &&
      (text.slice(i, i + 8).toLowerCase() === "https://" ||
        text.slice(i, i + 7).toLowerCase() === "http://") &&
      (i === 0 || /[\s([{<>]/.test(text[i - 1]!))
    ) {
      let end = i;
      while (end < text.length && !/[\s<>"]/.test(text[end]!)) {
        end++;
      }
      const candidate = trimBareUrl(text.slice(i, end));
      const safeHref = isSafeHref(candidate);
      if (safeHref) {
        flushBuf();
        nodes.push(
          <a
            key={`${keyPrefix}-u${tokenIdx++}`}
            data-ch-md-link=""
            href={safeHref}
            target="_blank"
            rel="noopener noreferrer nofollow"
          >
            {candidate}
          </a>,
        );
        i += candidate.length;
        continue;
      }
    }

    if (depth < MAX_INLINE_DEPTH) {
      // Bold + italic: ***text***
      if (text.startsWith("***", i)) {
        const close = findInlineClose(text, i + 3, "***", false);
        if (close !== -1) {
          flushBuf();
          const inner = text.slice(i + 3, close);
          nodes.push(
            <strong key={`${keyPrefix}-bi${tokenIdx++}`}>
              <em>{parseInline(inner, `${keyPrefix}-bi${tokenIdx}`, depth + 1)}</em>
            </strong>,
          );
          i = close + 3;
          continue;
        }
      }

      // Bold: **text**
      if (text.startsWith("**", i)) {
        const close = findInlineClose(text, i + 2, "**", false);
        if (close !== -1) {
          flushBuf();
          const inner = text.slice(i + 2, close);
          nodes.push(
            <strong key={`${keyPrefix}-b${tokenIdx++}`}>
              {parseInline(inner, `${keyPrefix}-b${tokenIdx}`, depth + 1)}
            </strong>,
          );
          i = close + 2;
          continue;
        }
      }

      // Strikethrough: ~~text~~
      if (text.startsWith("~~", i)) {
        const close = findInlineClose(text, i + 2, "~~", false);
        if (close !== -1) {
          flushBuf();
          const inner = text.slice(i + 2, close);
          nodes.push(
            <del key={`${keyPrefix}-s${tokenIdx++}`}>
              {parseInline(inner, `${keyPrefix}-s${tokenIdx}`, depth + 1)}
            </del>,
          );
          i = close + 2;
          continue;
        }
      }

      // Italic: *text*
      if (ch === "*") {
        const close = findInlineClose(text, i + 1, "*", false);
        if (close !== -1) {
          flushBuf();
          const inner = text.slice(i + 1, close);
          nodes.push(
            <em key={`${keyPrefix}-i${tokenIdx++}`}>
              {parseInline(inner, `${keyPrefix}-i${tokenIdx}`, depth + 1)}
            </em>,
          );
          i = close + 1;
          continue;
        }
      }

      // Italic: _text_ (respects GFM intra-word rule so snake_case stays untouched)
      if (ch === "_" && !isWordChar(text[i - 1])) {
        const close = findInlineClose(text, i + 1, "_", true);
        if (close !== -1) {
          flushBuf();
          const inner = text.slice(i + 1, close);
          nodes.push(
            <em key={`${keyPrefix}-u${tokenIdx++}`}>
              {parseInline(inner, `${keyPrefix}-u${tokenIdx}`, depth + 1)}
            </em>,
          );
          i = close + 1;
          continue;
        }
      }
    }

    buf += ch;
    i++;
  }

  flushBuf();
  return nodes;
}

function renderLinesWithBreaks(lines: string[], keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (i > 0) out.push(<br key={`${keyPrefix}-br${i}`} />);
    out.push(
      <Fragment key={`${keyPrefix}-ln${i}`}>
        {parseInline(lines[i]!, `${keyPrefix}-l${i}`)}
      </Fragment>,
    );
  }
  return out;
}

const UL_RE = /^\s*[-*]\s+(.*)$/;
const OL_RE = /^\s*\d+\.\s+(.*)$/;
const QUOTE_RE = /^\s*>\s?(.*)$/;
const FENCE_RE = /^\s*```(.*)$/;

function isBlockStart(line: string): boolean {
  return (
    FENCE_RE.test(line) ||
    QUOTE_RE.test(line) ||
    UL_RE.test(line) ||
    OL_RE.test(line)
  );
}

/**
 * Renders a safe, chat-tuned Markdown subset directly to React elements.
 * Supports bold, italic, strikethrough, inline & fenced code, blockquotes,
 * ordered/unordered lists, `[label](url)` links, and bare `http(s)` autolinks.
 * Never uses `dangerouslySetInnerHTML`, never renders raw HTML or external images,
 * and strictly allowlists `http:`, `https:`, and `mailto:` link schemes.
 */
export function MarkdownText({ text }: { text: string }) {
  const normalized = text.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const blocks: ReactNode[] = [];
  let i = 0;
  let blockIdx = 0;

  while (i < lines.length) {
    const line = lines[i]!;

    // Skip blank lines between blocks
    if (line.trim() === "") {
      i++;
      continue;
    }

    // Fenced code block: ```[lang] ... ```
    if (FENCE_RE.test(line)) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !FENCE_RE.test(lines[i]!)) {
        codeLines.push(lines[i]!);
        i++;
      }
      if (i < lines.length && FENCE_RE.test(lines[i]!)) {
        i++;
      }
      blocks.push(
        <pre key={`b${blockIdx++}`} data-ch-md-pre="">
          <code>{codeLines.join("\n")}</code>
        </pre>,
      );
      continue;
    }

    // Blockquote: consecutive `> ...` lines
    if (QUOTE_RE.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length) {
        const m = QUOTE_RE.exec(lines[i]!);
        if (!m) break;
        quoteLines.push(m[1]!);
        i++;
      }
      const key = `b${blockIdx++}`;
      blocks.push(
        <blockquote key={key} data-ch-md-quote="">
          {renderLinesWithBreaks(quoteLines, key)}
        </blockquote>,
      );
      continue;
    }

    // Unordered list: consecutive `- item` or `* item` lines
    if (UL_RE.test(line)) {
      const items: string[] = [];
      while (i < lines.length) {
        const m = UL_RE.exec(lines[i]!);
        if (!m) break;
        items.push(m[1]!);
        i++;
      }
      const key = `b${blockIdx++}`;
      blocks.push(
        <ul key={key} data-ch-md-list="">
          {items.map((item, idx) => (
            <li key={`${key}-li${idx}`}>
              {parseInline(item, `${key}-li${idx}`)}
            </li>
          ))}
        </ul>,
      );
      continue;
    }

    // Ordered list: consecutive `1. item` lines
    if (OL_RE.test(line)) {
      const items: string[] = [];
      while (i < lines.length) {
        const m = OL_RE.exec(lines[i]!);
        if (!m) break;
        items.push(m[1]!);
        i++;
      }
      const key = `b${blockIdx++}`;
      blocks.push(
        <ol key={key} data-ch-md-list="">
          {items.map((item, idx) => (
            <li key={`${key}-li${idx}`}>
              {parseInline(item, `${key}-li${idx}`)}
            </li>
          ))}
        </ol>,
      );
      continue;
    }

    // Paragraph: collect contiguous non-blank, non-block lines
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() !== "" &&
      !isBlockStart(lines[i]!)
    ) {
      paraLines.push(lines[i]!);
      i++;
    }
    const key = `b${blockIdx++}`;
    blocks.push(
      <p key={key} data-ch-md-p="">
        {renderLinesWithBreaks(paraLines, key)}
      </p>,
    );
  }

  return <div data-ch-markdown="">{blocks}</div>;
}
