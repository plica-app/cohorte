// Fenced code in a Markdown file: a heading shown in an example is not a heading of the file.

/**
 * Says, line after line, whether the line is inside a fence (its own marks included). As Markdown has it: a fence closes
 * on its own character, at least as many of them, with nothing after — "```" inside a "````" block closes nothing.
 */
export function fenceTracker(): { (line: string): boolean; open: () => boolean } {
  let mark = '';
  const see = (line: string): boolean => {
    const m = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (!m) return !!mark;
    if (!mark) mark = m[1];
    else if (m[1][0] === mark[0] && m[1].length >= mark.length && !m[2].trim()) mark = '';
    return true;
  };
  return Object.assign(see, { open: () => !!mark });
}

/** For each line, whether it is in fenced code. A fence nobody closed is not one: it would hide the rest of the file. */
export function fenced(lines: string[]): boolean[] {
  const out: boolean[] = [];
  for (let from = 0; from < lines.length;) {
    const see = fenceTracker();
    let start = -1;
    for (let i = from; i < lines.length; i++) { const was = see.open(); out[i] = see(lines[i]); if (!was && see.open()) start = i; }
    if (!see.open()) break;
    out[start] = false; from = start + 1;
  }
  return out;
}
