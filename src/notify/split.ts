/**
 * Split a long text into Discord-sized chunks (content limit 2000). Prefers
 * paragraph, then line, then word boundaries; a fenced code block cut in two is
 * closed at the end of one chunk and reopened (same info string) in the next.
 */
export const DISCORD_CHUNK = 1900;

export function splitMessage(text: string, max = DISCORD_CHUNK): string[] {
  if (max < 40) throw new Error('chunk size too small');
  const out: string[] = [];
  let rest = text.replace(/\r\n/g, '\n');
  let reopen = '';
  while (rest.length > 0) {
    const room = max - reopen.length - 4; // keep space for a closing fence
    let chunk: string;
    if (reopen.length + rest.length <= max) {
      chunk = reopen + rest;
      rest = '';
    } else {
      const window = rest.slice(0, room);
      let cut = window.lastIndexOf('\n\n');
      if (cut < room * 0.5) cut = window.lastIndexOf('\n');
      if (cut < room * 0.5) cut = window.lastIndexOf(' ');
      if (cut < room * 0.3) cut = room;
      chunk = reopen + rest.slice(0, cut);
      rest = rest.slice(cut).replace(/^\n+/, '');
    }
    reopen = '';
    const fence = openFence(chunk);
    if (fence !== undefined && rest.length > 0) {
      chunk = `${chunk.replace(/\n*$/, '')}\n\`\`\``;
      reopen = `\`\`\`${fence}\n`;
    }
    if (chunk.trim().length > 0) out.push(chunk);
  }
  return out.length > 0 ? out : [''];
}

/** The info string of a code fence left open at the end of `text`, or `undefined`. */
function openFence(text: string): string | undefined {
  let open: string | undefined;
  for (const line of text.split('\n')) {
    const m = /^```(\S*)/.exec(line.trim());
    if (!m) continue;
    open = open === undefined ? (m[1] ?? '') : undefined;
  }
  return open;
}
