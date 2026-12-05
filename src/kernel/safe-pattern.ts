// Finite safe-pattern grammar shared by definition checks and runtime.
// Matching never uses RegExp, so catastrophic backtracking is impossible.

export type CharPredicate = (ch: string) => boolean;

export interface SafePatternAtom {
  test: CharPredicate;
  min: number;
  max: number;
}

export interface CompiledSafePattern {
  atoms: SafePatternAtom[];
  anchoredStart: boolean;
  anchoredEnd: boolean;
}

type BracketToken =
  | { kind: "class"; fn: CharPredicate }
  | { kind: "char"; ch: string; escaped?: boolean };

const CONTROL: Record<string, string> = { n: "\n", t: "\t", r: "\r", f: "\f", v: "\v" };
const isDigit: CharPredicate = (ch) => ch >= "0" && ch <= "9";
const isWord: CharPredicate = (ch) => /[A-Za-z0-9_]/.test(ch);
const isSpace: CharPredicate = (ch) => /\s/.test(ch);

function classPredicate(letter: string): CharPredicate | null {
  switch (letter) {
    case "d": return isDigit;
    case "D": return (c) => !isDigit(c);
    case "w": return isWord;
    case "W": return (c) => !isWord(c);
    case "s": return isSpace;
    case "S": return (c) => !isSpace(c);
    default: return null;
  }
}

function readHexEscape(pattern: string, index: number, width: number): string | null {
  const hex = pattern.slice(index, index + width);
  if (!new RegExp("^[0-9a-fA-F]{" + width + "}$").test(hex)) return null;
  return String.fromCharCode(parseInt(hex, 16));
}

const MAX_PATTERN_CACHE = 512;
const compiledPatternCache = new Map<string, CompiledSafePattern | null>();

function compileSafePattern(pattern: unknown): CompiledSafePattern | null {
  if (typeof pattern !== "string" || pattern.length === 0 || pattern.length > 100) return null;
  if (compiledPatternCache.has(pattern)) {
    const hit = compiledPatternCache.get(pattern) ?? null;
    compiledPatternCache.delete(pattern);
    compiledPatternCache.set(pattern, hit);
    return hit;
  }
  let index = 0;
  let anchoredStart = false;
  let anchoredEnd = false;
  const atoms: SafePatternAtom[] = [];

  while (index < pattern.length) {
    const ch = pattern[index];
    if (ch === "^") {
      if (atoms.length > 0) return null; // mid-pattern anchor is not a literal
      anchoredStart = true;
      index += 1;
      continue;
    }
    if (ch === "$") {
      if (index !== pattern.length - 1) return null; // mid-pattern anchor
      anchoredEnd = true;
      index += 1;
      continue;
    }
    if (ch === "(" || ch === "|" || ch === ")" || ch === ".") return null;

    let test: CharPredicate | null = null;
    if (ch === "\\") {
      const next = pattern[index + 1];
      if (next === undefined) return null;
      if (next === "b" || next === "B" || next === "0") return null;
      const cls = classPredicate(next);
      if (cls) {
        test = cls;
        index += 2;
      } else if (Object.prototype.hasOwnProperty.call(CONTROL, next)) {
        const literal = CONTROL[next];
        test = (c) => c === literal;
        index += 2;
      } else if (next === "x" || next === "u") {
        const width = next === "x" ? 2 : 4;
        const decoded = readHexEscape(pattern, index + 2, width);
        if (decoded === null) return null;
        test = ((c2) => (c: string) => c === c2)(decoded);
        index += 2 + width;
      } else if (/[A-Za-z]/.test(next)) {
        return null; // unknown letter escape must not become a literal
      } else {
        test = ((c2) => (c: string) => c === c2)(next);
        index += 2;
      }
    } else if (ch === "[") {
      let i = index + 1;
      let negated = false;
      if (pattern[i] === "^") { negated = true; i += 1; }
      const tokens: BracketToken[] = [];
      let closed = false;
      while (i < pattern.length) {
        const c = pattern[i];
        if (c === "]") { closed = true; i += 1; break; }
        if (c === "\\") {
          const nextChar = pattern[i + 1];
          if (nextChar === undefined) return null;
          const cls = classPredicate(nextChar);
          if (cls) { tokens.push({ kind: "class", fn: cls }); i += 2; continue; }
          if (Object.prototype.hasOwnProperty.call(CONTROL, nextChar)) {
            tokens.push({ kind: "char", ch: CONTROL[nextChar] });
            i += 2;
            continue;
          }
          if (nextChar === "x" || nextChar === "u") {
            const width = nextChar === "x" ? 2 : 4;
            const decoded = readHexEscape(pattern, i + 2, width);
            if (decoded === null) return null;
            tokens.push({ kind: "char", ch: decoded });
            i += 2 + width;
            continue;
          }
          if (/[A-Za-z0-9]/.test(nextChar)) return null;
          tokens.push({ kind: "char", ch: nextChar, escaped: true });
          i += 2;
          continue;
        }
        tokens.push({ kind: "char", ch: c });
        i += 1;
      }
      if (!closed || tokens.length === 0) return null;
      const predicates: CharPredicate[] = [];
      for (let k = 0; k < tokens.length; k++) {
        const token = tokens[k];
        if (token.kind === "class") { predicates.push(token.fn); continue; }
        const dash = tokens[k + 1];
        const upper = tokens[k + 2];
        if (dash && dash.kind === "char" && dash.ch === "-" && dash.escaped !== true && upper && upper.kind === "char") {
          if (upper.ch < token.ch) return null;
          predicates.push(((f, t) => (c: string) => c >= f && c <= t)(token.ch, upper.ch));
          k += 2;
          continue;
        }
        predicates.push(((c2) => (c: string) => c === c2)(token.ch));
      }
      test = (c) => {
        const inside = predicates.some((fn) => fn(c));
        return negated ? !inside : inside;
      };
      index = i;
    } else if ("?*+{}".includes(ch)) {
      return null; // quantifier without an atom
    } else {
      test = ((c2) => (c: string) => c === c2)(ch);
      index += 1;
    }

    let min = 1;
    let max = 1;
    const quant = pattern[index];
    if (quant === "?") { min = 0; max = 1; index += 1; }
    else if (quant === "*") { min = 0; max = Infinity; index += 1; }
    else if (quant === "+") { min = 1; max = Infinity; index += 1; }
    else if (quant === "{") {
      const close = pattern.indexOf("}", index + 1);
      if (close === -1) return null;
      const spec = pattern.slice(index + 1, close);
      const m = /^(\d+)(?:,(\d+))?$/.exec(spec);
      if (!m) return null;
      min = Number(m[1]);
      max = m[2] === undefined ? min : Number(m[2]);
      if (min > max || max > 100) return null;
      index = close + 1;
    }
    if (pattern[index] !== undefined && "?*+{".includes(pattern[index])) return null; // adjacent quantifiers
    atoms.push({ test, min, max });
  }

  const out: CompiledSafePattern | null = atoms.length === 0 ? null : { atoms, anchoredStart, anchoredEnd };
  if (compiledPatternCache.size >= MAX_PATTERN_CACHE) {
    const oldest = compiledPatternCache.keys().next().value;
    if (oldest !== undefined) compiledPatternCache.delete(oldest);
  }
  compiledPatternCache.set(pattern, out);
  return out;
}

function safePatternMatches(compiled: CompiledSafePattern, value: unknown): boolean {
  const text = String(value);
  const atoms = compiled.atoms;
  const stride = text.length + 1;
  const memo = new Uint8Array((atoms.length + 1) * stride);
  const matchAt = (atomIndex: number, pos: number): boolean => {
    if (atomIndex === atoms.length) return compiled.anchoredEnd ? pos === text.length : true;
    const cell = atomIndex * stride + pos;
    const cached = memo[cell];
    if (cached !== 0) return cached === 2;
    const atom = atoms[atomIndex];
    const limit = atom.max === Infinity ? text.length - pos : atom.max;
    let ok = false;
    for (let consumed = 0; consumed <= limit; consumed++) {
      if (consumed >= atom.min && matchAt(atomIndex + 1, pos + consumed)) { ok = true; break; }
      if (pos + consumed >= text.length || !atom.test(text[pos + consumed])) break;
    }
    memo[cell] = ok ? 2 : 1;
    return ok;
  };
  if (compiled.anchoredStart) return matchAt(0, 0);
  for (let start = 0; start <= text.length; start++) if (matchAt(0, start)) return true;
  return false;
}

function checkSafePattern(pattern: unknown, value: unknown): "unsafe" | "mismatch" | null {
  const compiled = compileSafePattern(pattern);
  if (!compiled) return "unsafe";
  return safePatternMatches(compiled, value) ? null : "mismatch";
}

module.exports = { compileSafePattern, safePatternMatches, checkSafePattern, classPredicate };
