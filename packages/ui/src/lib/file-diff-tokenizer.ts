const KEYWORDS = new Set([
  "export", "function", "return", "const", "let", "var", "if", "else", "throw", "new",
  "import", "from", "async", "await", "class", "extends", "typeof", "void", "true",
  "false", "null", "undefined", "for", "while", "switch", "case", "break", "continue",
  "try", "catch", "finally", "this", "super", "static", "type", "interface", "enum", "as", "of", "in",
]);

function isWhitespaceChar(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || /\s/.test(ch);
}

export function isDigitChar(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function isWordChar(ch: string): boolean {
  return (
    (ch >= "a" && ch <= "z") ||
    (ch >= "A" && ch <= "Z") ||
    (ch >= "0" && ch <= "9") ||
    ch === "_"
  );
}

function isIdentStart(ch: string): boolean {
  return (
    (ch >= "a" && ch <= "z") ||
    (ch >= "A" && ch <= "Z") ||
    ch === "_" ||
    ch === "$"
  );
}

/**
 * Linear-time fallback tokenizer for diff lines without a known language highlighter.
 */
export function tokenize(line: string): Array<{ t: string; v: string }> {
  if (line.length > 1000) {
    return [{ t: "txt", v: line }];
  }

  const raw: Array<{ kind: string; v: string }> = [];
  let i = 0;
  const len = line.length;

  while (i < len) {
    const ch = line[i];

    if (isWhitespaceChar(ch)) {
      const start = i;
      i++;
      while (i < len && isWhitespaceChar(line[i])) i++;
      raw.push({ kind: "ws", v: line.slice(start, i) });
      continue;
    }

    if (ch === "/" && i + 1 < len) {
      if (line[i + 1] === "/") {
        raw.push({ kind: "cm", v: line.slice(i) });
        break;
      }
      if (line[i + 1] === "*") {
        const closeIdx = line.indexOf("*/", i + 2);
        if (closeIdx !== -1) {
          raw.push({ kind: "cm", v: line.slice(i, closeIdx + 2) });
          i = closeIdx + 2;
        } else {
          raw.push({ kind: "cm", v: line.slice(i) });
          break;
        }
        continue;
      }
    }

    if (ch === '"' || ch === "'") {
      const start = i;
      let j = i + 1;
      let closed = false;
      while (j < len) {
        if (line[j] === "\\") {
          j += 2;
          continue;
        }
        if (line[j] === ch) {
          j++;
          closed = true;
          break;
        }
        j++;
      }
      raw.push({ kind: "str", v: line.slice(start, closed ? j : len) });
      i = closed ? j : len;
      continue;
    }

    if (isDigitChar(ch) && (i === 0 || !isWordChar(line[i - 1]))) {
      let j = i + 1;
      while (j < len && isDigitChar(line[j])) j++;
      if (j + 1 < len && line[j] === "." && isDigitChar(line[j + 1])) {
        j += 2;
        while (j < len && isDigitChar(line[j])) j++;
      }
      if (j === len || !isWordChar(line[j])) {
        raw.push({ kind: "num", v: line.slice(i, j) });
        i = j;
        continue;
      }
    }

    if (isIdentStart(ch) && (ch === "$" || i === 0 || !isWordChar(line[i - 1]))) {
      let j = i + 1;
      while (j < len && (isWordChar(line[j]) || line[j] === "$")) j++;
      raw.push({ kind: "id", v: line.slice(i, j) });
      i = j;
      continue;
    }

    raw.push({ kind: "txt", v: ch });
    i++;
  }

  const out: Array<{ t: string; v: string }> = [];
  const pushToken = (t: string, v: string) => {
    if (t === "txt" && out.length > 0 && out[out.length - 1].t === "txt") {
      out[out.length - 1].v += v;
    } else {
      out.push({ t, v });
    }
  };

  for (let k = 0; k < raw.length; k++) {
    const cur = raw[k];
    if (cur.kind === "ws") {
      pushToken("txt", cur.v);
      continue;
    }
    if (cur.kind !== "id") {
      pushToken(cur.kind, cur.v);
      continue;
    }
    if (KEYWORDS.has(cur.v)) {
      pushToken("kw", cur.v);
      continue;
    }
    let j = k + 1;
    while (j < raw.length && raw[j].kind === "ws") j++;
    const next = raw[j];
    pushToken(next && next.v.startsWith("(") ? "fn" : "txt", cur.v);
  }
  return out;
}
