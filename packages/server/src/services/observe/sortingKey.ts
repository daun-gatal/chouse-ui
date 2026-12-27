/**
 * Reads a table's sorting key as `system.tables.sorting_key` prints it
 * (`toStartOfHour(ts), cityHash64(x), id`) to say where a column sits in it.
 * Position matters more than membership: a filter on the second key column
 * prunes far less than one on the first.
 */

export interface KeyPosition {
  /** 1-based position of the key expression that holds the column; null when the column is not in the key. */
  position: number | null;
  /** True when the column sits inside an expression (`toStartOfHour(ts)`, `(a, b)`), not as a key column itself. */
  wrapped: boolean;
  /** That expression's text when `wrapped`, else null. */
  expression: string | null;
}

const QUOTES = new Set(["'", "`", '"']);

/** Index just past the quoted run that starts at `start`. Handles backslash escapes and doubled quotes. */
function skipQuoted(text: string, start: number): number {
  const quote = text[start];
  let i = start + 1;
  while (i < text.length) {
    if (text[i] === "\\") {
      i += 2;
    } else if (text[i] === quote) {
      if (text[i + 1] !== quote) return i + 1;
      i += 2;
    } else {
      i += 1;
    }
  }
  return text.length;
}

/** The key's expressions, split on top-level commas only. An empty key (`ORDER BY tuple()`) has none. */
export function parseSortingKey(key: string | null | undefined): string[] {
  const text = (key ?? "").trim();
  if (!text) return [];
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (QUOTES.has(ch)) {
      i = skipQuoted(text, i);
      continue;
    }
    if (ch === "(" || ch === "[") depth += 1;
    else if (ch === ")" || ch === "]") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
    i += 1;
  }
  parts.push(text.slice(start));
  return parts.map((p) => p.trim().replace(/\s+(?:ASC|DESC)$/i, "")).filter((p) => p !== "" && p !== "tuple()");
}

function unquote(name: string): string {
  return name.slice(1, -1).replace(/\\(.)/g, "$1").replace(/``/g, "`").replace(/""/g, '"');
}

/** The column a key expression is, when it is nothing but a column name; else null. */
function bareColumn(expression: string): string | null {
  if (/^[A-Za-z_][A-Za-z0-9_.]*$/.test(expression)) return expression;
  const quote = expression[0];
  if ((quote === "`" || quote === '"') && skipQuoted(expression, 0) === expression.length) return unquote(expression);
  return null;
}

/** Every name an expression mentions that could be a column: quoted names, and words that are not function calls. */
function identifiersIn(expression: string): Set<string> {
  const found = new Set<string>();
  let i = 0;
  while (i < expression.length) {
    const ch = expression[i];
    if (ch === "'") {
      i = skipQuoted(expression, i);
    } else if (ch === "`" || ch === '"') {
      const end = skipQuoted(expression, i);
      found.add(unquote(expression.slice(i, end)));
      i = end;
    } else if (/[A-Za-z_]/.test(ch)) {
      let end = i + 1;
      while (end < expression.length && /[A-Za-z0-9_.]/.test(expression[end])) end += 1;
      let after = end;
      while (after < expression.length && expression[after] === " ") after += 1;
      if (expression[after] !== "(") found.add(expression.slice(i, end));
      i = end;
    } else {
      i += 1;
    }
  }
  return found;
}

/**
 * Where `column` sits in the key. A key expression that is the column itself
 * wins over one that only wraps it, wherever each stands.
 */
export function keyPosition(expressions: readonly string[], column: string): KeyPosition {
  const exact = expressions.findIndex((e) => bareColumn(e) === column);
  if (exact >= 0) return { position: exact + 1, wrapped: false, expression: null };
  const inside = expressions.findIndex((e) => bareColumn(e) === null && identifiersIn(e).has(column));
  if (inside >= 0) return { position: inside + 1, wrapped: true, expression: expressions[inside] };
  return { position: null, wrapped: false, expression: null };
}
