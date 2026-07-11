/**
 * Convert markdown to Signal-native formatting: plain text plus a list of
 * textStyle ranges ("start:length:STYLE") as accepted by signal-cli's send
 * method. Offsets are UTF-16 code units, which is what both JS string
 * indexing and the Signal protocol's BodyRange use.
 *
 * Supported: **bold**, *italic* or _italic_, `code`, ``` fences, ~~strike~~,
 * # headers (rendered bold), [text](url) (rendered "text (url)"), and
 * bullets (rendered "• "). Nested styles are not supported — the
 * outermost marker wins.
 */

export interface SignalText {
  text: string;
  styles: string[];
}

type Style = "BOLD" | "ITALIC" | "MONOSPACE" | "STRIKETHROUGH";

const INLINE_RE =
  /(`[^`\n]+`)|(\*\*[^*\n][^*\n]*\*\*)|(__[^_\n][^_\n]*__)|(\*[^*\n]+\*)|(\b_[^_\n]+_\b)|(~~[^~\n]+~~)|(\[([^\]\n]+)\]\(([^)\s]+)\))/g;

interface Builder {
  out: string[];
  len: number;
  styles: string[];
}

function append(b: Builder, text: string): void {
  b.out.push(text);
  b.len += text.length;
}

function appendStyled(b: Builder, text: string, style: Style): void {
  if (text.length > 0) {
    b.styles.push(`${b.len}:${text.length}:${style}`);
  }
  append(b, text);
}

function appendInline(b: Builder, line: string): void {
  let last = 0;
  INLINE_RE.lastIndex = 0;
  for (let m = INLINE_RE.exec(line); m !== null; m = INLINE_RE.exec(line)) {
    append(b, line.slice(last, m.index));
    const [full] = m;
    if (m[1]) {
      appendStyled(b, full.slice(1, -1), "MONOSPACE");
    } else if (m[2] || m[3]) {
      appendStyled(b, full.slice(2, -2), "BOLD");
    } else if (m[4] || m[5]) {
      appendStyled(b, full.slice(1, -1), "ITALIC");
    } else if (m[6]) {
      appendStyled(b, full.slice(2, -2), "STRIKETHROUGH");
    } else if (m[7]) {
      const label = m[8];
      const url = m[9];
      // Skip the "(url)" suffix when the label is the url itself
      if (label === url) {
        append(b, url);
      } else {
        append(b, `${label} (${url})`);
      }
    }
    last = m.index + full.length;
  }
  append(b, line.slice(last));
}

export function markdownToSignalText(markdown: string): SignalText {
  const b: Builder = { out: [], len: 0, styles: [] };
  const lines = markdown.split("\n");

  let inFence = false;
  let fenceStart = 0;
  let first = true;

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      if (!inFence) {
        inFence = true;
        if (!first) append(b, "\n");
        fenceStart = b.len;
      } else {
        inFence = false;
        if (b.len > fenceStart) {
          b.styles.push(`${fenceStart}:${b.len - fenceStart}:MONOSPACE`);
        }
      }
      first = false;
      continue;
    }

    if (!first) append(b, "\n");
    first = false;

    if (inFence) {
      append(b, line);
      continue;
    }

    let rest = line;

    const header = rest.match(/^(#{1,6})\s+(.*)$/);
    if (header) {
      const start = b.len;
      appendInline(b, header[2]);
      if (b.len > start) b.styles.push(`${start}:${b.len - start}:BOLD`);
      continue;
    }

    const bullet = rest.match(/^(\s*)[-*]\s+(.*)$/);
    if (bullet) {
      append(b, `${bullet[1]}• `);
      rest = bullet[2];
    }

    appendInline(b, rest);
  }

  // Unterminated fence — close the monospace range at end of text
  if (inFence && b.len > fenceStart) {
    b.styles.push(`${fenceStart}:${b.len - fenceStart}:MONOSPACE`);
  }

  return { text: b.out.join(""), styles: b.styles };
}
