// Edits the project's .env without losing the rest: replaces (or removes) only the requested keys and keeps
// comments and order.

/** `set[k] = valor` writes/replaces; `null` removes. Repeated keys become one (the first position). */
export function updateEnv(content: string, set: Record<string, string | null>): string {
  const lines = content.split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of lines) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    const key = m?.[1];
    if (!key || !(key in set)) {
      out.push(line);
      continue;
    }
    if (seen.has(key)) continue;
    seen.add(key);
    const value = set[key];
    if (value !== null) out.push(`${key}=${value}`);
  }
  for (const [key, value] of Object.entries(set)) {
    if (!seen.has(key) && value !== null) out.push(`${key}=${value}`);
  }
  return out.length ? `${out.join('\n')}\n` : '';
}

/** Value of a .env key (the first occurrence), without quotes. */
export function readEnvValue(content: string, key: string): string | undefined {
  for (const line of content.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    if (m?.[1] === key) return m[2].trim().replace(/^(['"])(.*)\1$/, '$2');
  }
  return undefined;
}

/**
 * Value of a .env key as Docker Compose reads it: the last assignment wins; an unquoted value ends before an inline
 * comment (` #`, a `#` after whitespace) and is trimmed; a single-quoted value is literal and a double-quoted one
 * takes the escapes \\, \" and \n, both keeping a `#` inside the quotes. Use it where the value must be the one the
 * container gets (readEnvValue is the first occurrence, for the files Habblaud writes itself).
 */
export function composeEnvValue(content: string, key: string): string | undefined {
  let value: string | undefined;
  for (const line of content.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*=(.*)$/.exec(line);
    if (m?.[1] === key) value = composeValue(m[2]);
  }
  return value;
}

function composeValue(raw: string): string {
  const v = raw.trimStart();
  if (v.startsWith("'")) {
    const end = v.indexOf("'", 1);
    if (end > 0) return v.slice(1, end);
  } else if (v.startsWith('"')) {
    const m = /^"((?:[^"\\]|\\.)*)"/.exec(v);
    if (m) return m[1].replace(/\\(.)/g, (_, c: string) => (c === 'n' ? '\n' : c === 'r' ? '\r' : c === 't' ? '\t' : c));
  }
  return raw.replace(/\s+#.*$/, '').trim();
}

/** Adds names to a comma-separated list (HABBLAUD_ALLOWED_HOSTS), without repeating. */
export function addToList(current: string | undefined, ...names: string[]): string {
  const list = (current ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const n of names) if (n && !list.includes(n)) list.push(n);
  return list.join(',');
}
