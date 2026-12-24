/**
 * Checking a student's worked steps, one line against the line before.
 *
 * A line of LaTeX is read into something that can be EVALUATED -- never
 * `eval`, only a small reader for the LaTeX a student writes in algebra and
 * calculus (`\frac`, `\sqrt`, powers, `\sin`, `|x|`, `\pm`, implicit
 * multiplication) -- and two lines are compared by evaluating them, not by
 * algebra:
 *
 *   EXPRESSIONS   `(x+3)^2` then `x^2+6x+9` (or `= x^2+6x+9`): equal at many
 *                 random values of the variables, and far from zero too
 *                 where an absolute value or a root may turn. When not, the
 *                 value that shows it: "at x = 1: 16, but 10".
 *   EQUATIONS     `2x+3=7` then `2x=4`: the same solutions. First the quick
 *                 test -- one's lhs-rhs a constant multiple of the other's --
 *                 then, failing that, the solutions themselves, found
 *                 numerically along each variable with the others held at
 *                 random values, as far as a million either side of zero. A
 *                 line is said to lack a solution only once putting it in
 *                 has shown it does. A step that LOSES a solution (dividing by
 *                 x) is wrong and says which; one that ADDS one (squaring
 *                 both sides) is a warning -- not equivalent, but a step
 *                 people take on purpose, checking their answers after.
 *   INEQUALITIES  true and false at the same places, the boundary points
 *                 included: `-2x < 6` then `x < -3` is caught at x = 0.
 *
 * It is honest about what it cannot tell: a line it cannot read, or a pair
 * it has no test for, is `unknown` (shown `?`) with the reason -- never a
 * guess. Random values are seeded by the lines themselves, so every client
 * (and the tutor) sees the same verdict for the same text.
 */

// ── reading LaTeX ────────────────────────────────────────────────────────────

type Env = Record<string, number>;
/** An expression, compiled: evaluated against values for its variables. */
export type Expr = { at: (env: Env) => number; vars: Set<string> };

const FUNCTIONS: Record<string, (x: number) => number> = {
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  sec: (x) => 1 / Math.cos(x),
  csc: (x) => 1 / Math.sin(x),
  cot: (x) => 1 / Math.tan(x),
  arcsin: Math.asin,
  arccos: Math.acos,
  arctan: Math.atan,
  sinh: Math.sinh,
  cosh: Math.cosh,
  tanh: Math.tanh,
  ln: Math.log,
  log: Math.log10,
  exp: Math.exp,
};

const GREEK = new Set([
  "alpha", "beta", "gamma", "delta", "epsilon", "varepsilon", "zeta", "eta", "theta", "vartheta", "iota", "kappa",
  "lambda", "mu", "nu", "xi", "rho", "sigma", "tau", "upsilon", "phi", "varphi", "chi", "psi", "omega",
  "Gamma", "Delta", "Theta", "Lambda", "Xi", "Sigma", "Phi", "Psi", "Omega",
]);

/** Commands that are only spacing or decoration: read as nothing. */
const IGNORED_TOKENS = new Set([",", ";", ":", "!", " ", "quad", "qquad", "displaystyle", "textstyle", "left.", "right.", "big", "Big", "bigg", "Bigg"]);

const RELATIONS: Record<string, Relation> = {
  "=": "=", "<": "<", ">": ">", lt: "<", gt: ">", le: "≤", leq: "≤", leqslant: "≤", ge: "≥", geq: "≥", geqslant: "≥",
  "≤": "≤", "≥": "≥",
};
/** How a line's sides compare. `\le`, `\leq`, `<=` and the rest are read as these. */
export type Relation = "=" | "<" | ">" | "≤" | "≥";

type Token =
  | { t: "num"; v: number }
  | { t: "letter"; v: string }
  | { t: "cmd"; v: string }
  | { t: "sym"; v: string }
  | { t: "rel"; v: Relation }
  | { t: "or" };

class Unreadable extends Error {}

const tokenize = (latex: string): Token[] => {
  const out: Token[] = [];
  let at = 0;
  const s = latex;
  while (at < s.length) {
    const c = s[at];
    if (/\s/.test(c) || c === "&") {
      at++;
      continue;
    }
    if (/[0-9.]/.test(c)) {
      const m = /^(\d+\.?\d*|\.\d+)/.exec(s.slice(at));
      if (!m) throw new Unreadable(`a stray "."`);
      out.push({ t: "num", v: Number(m[1]) });
      at += m[1].length;
      continue;
    }
    if (/[a-zA-Z]/.test(c)) {
      // A function written without its backslash, as people type: sin(x), ln x.
      const word = /^[a-zA-Z]+/.exec(s.slice(at))![0];
      if (word === "or") {
        out.push({ t: "or" });
        at += 2;
        continue;
      }
      const name = Object.keys(FUNCTIONS)
        .sort((a, b) => b.length - a.length)
        .find((one) => word.startsWith(one));
      if (name) {
        out.push({ t: "cmd", v: name });
        at += name.length;
        continue;
      }
      out.push({ t: "letter", v: c });
      at++;
      continue;
    }
    if (c === "\\") {
      const rest = s.slice(at + 1);
      const word = /^[a-zA-Z]+/.exec(rest)?.[0];
      if (word) {
        at += 1 + word.length;
        if (word === "text" || word === "mathrm" || word === "textrm" || word === "operatorname") {
          // \text{ or } is a disjunction; other text is a comment, and dropped.
          const body = /^\s*\{([^{}]*)\}/.exec(s.slice(at));
          if (!body) throw new Unreadable(`\\${word} without {…}`);
          at += body[0].length;
          const argument = body[1].trim();
          if (argument === "or") out.push({ t: "or" });
          else if (word === "operatorname" && FUNCTIONS[argument]) out.push({ t: "cmd", v: argument });
          else if (word !== "operatorname" && /^[a-zA-Z]$/.test(argument)) out.push({ t: "letter", v: argument });
          continue;
        }
        if (word === "left" || word === "right") {
          // The delimiter that follows is read as itself; `\left.` is nothing.
          if (s[at] === ".") at++;
          continue;
        }
        if (IGNORED_TOKENS.has(word)) continue;
        if (RELATIONS[word]) out.push({ t: "rel", v: RELATIONS[word] });
        else if (word === "lor" || word === "vee") out.push({ t: "or" });
        else if (word === "Rightarrow" || word === "implies" || word === "therefore" || word === "iff" || word === "Leftrightarrow") {
          // A line that starts "⇒ x = 2" says how it follows; the rest is the line.
          if (out.length > 0) throw new Unreadable(`\\${word} in the middle of a line`);
        } else out.push({ t: "cmd", v: word });
        continue;
      }
      const next = s[at + 1] ?? "";
      at += 2;
      if (next === "{" || next === "}") out.push({ t: "sym", v: next === "{" ? "(" : ")" });
      else if (next === "|") out.push({ t: "sym", v: "|" });
      else if (next === "\\") throw new Unreadable("more than one line");
      else if (IGNORED_TOKENS.has(next)) continue;
      else throw new Unreadable(`\\${next}`);
      continue;
    }
    if (c === "≤" || c === "≥") {
      out.push({ t: "rel", v: c });
      at++;
      continue;
    }
    if (c === "<" || c === ">" || c === "=") {
      if (s[at + 1] === "=" && c !== "=") {
        out.push({ t: "rel", v: c === "<" ? "≤" : "≥" });
        at += 2;
      } else {
        out.push({ t: "rel", v: c });
        at++;
      }
      continue;
    }
    if ("+-*/^_()[]{}|,!'·×÷−".includes(c)) {
      out.push({ t: "sym", v: c === "−" ? "-" : c === "·" ? "*" : c === "×" ? "*" : c === "÷" ? "/" : c });
      at++;
      continue;
    }
    throw new Unreadable(`"${c}"`);
  }
  return out;
};

/** The variable `\pm` reads: both signs are tried, as two alternatives. */
const PM = "±";
/** Among an expression's variables when it has an absolute value or a root: it can turn, at any distance from zero. */
const BEND = "|";

const num = (v: number): Expr => ({ at: () => v, vars: new Set() });
const join = (...all: Expr[]) => new Set(all.flatMap((one) => [...one.vars]));
const binary = (a: Expr, b: Expr, op: (x: number, y: number) => number): Expr => ({
  at: (env) => op(a.at(env), b.at(env)),
  vars: join(a, b),
});
const bending = ({ vars }: Expr, at: Expr["at"]): Expr => ({ at, vars: vars.size === 0 ? vars : new Set([...vars, BEND]) });
const power = (x: number, y: number) => {
  // A negative number to a fractional power: real only when the root is odd (x^(1/3)).
  if (x < 0 && !Number.isInteger(y)) {
    const inverse = 1 / y;
    if (Math.abs(inverse - Math.round(inverse)) < 1e-9 && Math.round(inverse) % 2 !== 0) return -Math.pow(-x, y);
    return NaN;
  }
  return Math.pow(x, y);
};

/** Recursive descent over the tokens of one line. */
class Reader {
  #at = 0;
  #bars = 0;
  constructor(readonly tokens: Token[]) {}

  get done() {
    return this.#at >= this.tokens.length;
  }
  peek(offset = 0): Token | undefined {
    return this.tokens[this.#at + offset];
  }
  next(): Token {
    const token = this.tokens[this.#at++];
    if (!token) throw new Unreadable("the line ends too soon");
    return token;
  }
  is(t: Token["t"], v?: string) {
    const token = this.peek();
    return token !== undefined && token.t === t && (v === undefined || ("v" in token && token.v === v));
  }
  expect(t: Token["t"], v?: string) {
    if (!this.is(t, v)) throw new Unreadable(`expected ${v ?? t}${this.peek() ? `, found ${describe(this.peek()!)}` : " at the end"}`);
    return this.next();
  }

  expression(): Expr {
    let left: Expr;
    if (this.is("sym", "-") || this.is("sym", "+")) {
      const sign = (this.next() as { v: string }).v;
      const term = this.term();
      left = sign === "-" ? { at: (env) => -term.at(env), vars: term.vars } : term;
    } else if (this.is("cmd", "pm") || this.is("cmd", "mp")) {
      const sign = (this.next() as { v: string }).v === "pm" ? 1 : -1;
      const term = this.term();
      left = { at: (env) => sign * (env[PM] ?? 1) * term.at(env), vars: join(term, { vars: new Set([PM]) } as Expr) };
    } else left = this.term();
    for (;;) {
      if (this.is("sym", "+")) {
        this.next();
        left = binary(left, this.term(), (x, y) => x + y);
      } else if (this.is("sym", "-")) {
        this.next();
        left = binary(left, this.term(), (x, y) => x - y);
      } else if (this.is("cmd", "pm") || this.is("cmd", "mp")) {
        const sign = (this.next() as { v: string }).v === "pm" ? 1 : -1;
        const right = this.term();
        const was = left;
        left = { at: (env) => was.at(env) + sign * (env[PM] ?? 1) * right.at(env), vars: new Set([...join(was, right), PM]) };
      } else return left;
    }
  }

  /** Products and quotients, written or implied (`2x`, `x(x+1)`, `\sin x\cos x`). */
  term(): Expr {
    let left = this.unary();
    for (;;) {
      if (this.is("sym", "*") || this.is("cmd", "cdot") || this.is("cmd", "times")) {
        this.next();
        left = binary(left, this.unary(), (x, y) => x * y);
      } else if (this.is("sym", "/") || this.is("cmd", "div")) {
        this.next();
        left = binary(left, this.unary(), (x, y) => x / y);
      } else if (this.startsFactor()) {
        left = binary(left, this.power(), (x, y) => x * y);
      } else return left;
    }
  }

  unary(): Expr {
    if (this.is("sym", "-")) {
      this.next();
      const inner = this.unary();
      return { at: (env) => -inner.at(env), vars: inner.vars };
    }
    if (this.is("sym", "+")) {
      this.next();
      return this.unary();
    }
    return this.power();
  }

  startsFactor() {
    const token = this.peek();
    if (!token) return false;
    if (token.t === "num" || token.t === "letter") return true;
    if (token.t === "sym") return token.v === "(" || token.v === "[" || token.v === "{" || (token.v === "|" && this.#bars === 0);
    if (token.t === "cmd") return !["cdot", "times", "div", "pm", "mp"].includes(token.v);
    return false;
  }

  power(): Expr {
    const base = this.primary();
    return this.exponent(base);
  }

  exponent(base: Expr): Expr {
    if (!this.is("sym", "^")) return base;
    this.next();
    const exp = this.script();
    const raisedBase = binary(base, exp, power);
    return this.exponent(raisedBase);
  }

  /** What follows `^` or `_`: a braced group, or ONE character (`x^23` is x²·3). */
  script(): Expr {
    if (this.is("sym", "{")) {
      this.next();
      const inner = this.expression();
      this.expect("sym", "}");
      return inner;
    }
    const token = this.next();
    if (token.t === "num") {
      const digits = String(token.v);
      if (digits.length > 1) {
        // Only the first digit is the exponent; the rest is put back as a number of its own.
        this.tokens.splice(this.#at, 0, { t: "num", v: Number(digits.slice(1)) });
        return num(Number(digits[0]));
      }
      return num(token.v);
    }
    if (token.t === "letter") return this.variable(token.v);
    if (token.t === "sym" && token.v === "-") {
      const inner = this.script();
      return { at: (env) => -inner.at(env), vars: inner.vars };
    }
    if (token.t === "cmd") {
      this.#at--;
      return this.primary();
    }
    throw new Unreadable(`a power of ${describe(token)}`);
  }

  variable(name: string): Expr {
    let full = name;
    if (this.is("sym", "_")) {
      this.next();
      if (this.is("sym", "{")) {
        this.next();
        let sub = "";
        while (!this.is("sym", "}")) {
          const token = this.next();
          sub += "v" in token ? String(token.v) : "";
        }
        this.next();
        full += `_${sub}`;
      } else {
        const token = this.next();
        full += `_${"v" in token ? String(token.v) : ""}`;
      }
    }
    if (this.is("sym", "'")) throw new Unreadable(`${full}' (a derivative)`);
    return { at: (env) => env[full], vars: new Set([full]) };
  }

  group(open: string, close: string): Expr {
    this.expect("sym", open);
    const inner = this.expression();
    this.expect("sym", close);
    return inner;
  }

  primary(): Expr {
    const token = this.next();
    if (token.t === "num") return num(token.v);
    if (token.t === "letter") {
      if (token.v === "e" && !this.is("sym", "_")) return num(Math.E);
      return this.variable(token.v);
    }
    if (token.t === "sym") {
      if (token.v === "(" || token.v === "[" || token.v === "{") {
        const close = token.v === "(" ? ")" : token.v === "[" ? "]" : "}";
        const inner = this.expression();
        // `(` may close with `)` or `]` -- an interval's half-open look is not read here, but brackets are.
        if (!this.is("sym", close) && !(close !== "}" && (this.is("sym", ")") || this.is("sym", "]"))))
          throw new Unreadable(`a "${token.v}" that is never closed`);
        this.next();
        return inner;
      }
      if (token.v === "|") {
        this.#bars++;
        const inner = this.expression();
        this.#bars--;
        this.expect("sym", "|");
        return bending(inner, (env) => Math.abs(inner.at(env)));
      }
      throw new Unreadable(describe(token));
    }
    if (token.t === "cmd") {
      const name = token.v;
      if (name === "pi") return num(Math.PI);
      if (GREEK.has(name)) return this.variable(name);
      if (name === "frac" || name === "dfrac" || name === "tfrac") {
        const top = this.bracedGroup();
        const bottom = this.bracedGroup();
        return binary(top, bottom, (x, y) => x / y);
      }
      if (name === "sqrt") {
        let index: Expr = num(2);
        if (this.is("sym", "[")) index = this.group("[", "]");
        const inner = this.bracedGroup();
        const root = binary(inner, index, (x, n) => power(x, 1 / n));
        return bending(root, root.at);
      }
      if (name === "lvert" || name === "vert") {
        const inner = this.expression();
        if (!this.is("cmd", "rvert") && !this.is("cmd", "vert")) throw new Unreadable("an unclosed |");
        this.next();
        return bending(inner, (env) => Math.abs(inner.at(env)));
      }
      const f = FUNCTIONS[name];
      if (f) return this.application(name, f);
      throw new Unreadable(`\\${name}`);
    }
    throw new Unreadable(describe(token));
  }

  /** `{…}` -- or, as LaTeX allows, one character: `\frac12`. */
  bracedGroup(): Expr {
    if (this.is("sym", "{")) return this.group("{", "}");
    const token = this.next();
    if (token.t === "num") {
      const digits = String(token.v);
      if (digits.length > 1) this.tokens.splice(this.#at, 0, { t: "num", v: Number(digits.slice(1)) });
      return num(Number(digits[0]));
    }
    if (token.t === "letter") return this.variable(token.v);
    this.#at--;
    return this.primary();
  }

  /** A function and its argument: `\sin(x)`, `\sin x`, `\sin 2x`, `\sin^2 x`, `\log_2 x`. */
  application(name: string, f: (x: number) => number): Expr {
    let base: Expr | undefined;
    if (name === "log" && this.is("sym", "_")) {
      this.next();
      base = this.script();
    }
    let functionPower: Expr | undefined;
    if (this.is("sym", "^")) {
      this.next();
      functionPower = this.script();
    }
    let argument: Expr;
    if (this.is("sym", "(") || this.is("sym", "[")) argument = this.power();
    else {
      // Without brackets: the factors up to the next operator or function -- `\sin 2x \cos x`.
      argument = this.power();
      while (this.startsFactor() && !(this.peek()!.t === "cmd" && FUNCTIONS[(this.peek() as { v: string }).v])) {
        argument = binary(argument, this.power(), (x, y) => x * y);
      }
    }
    const inner = argument;
    let callExpr: Expr = base
      ? { at: (env) => Math.log(inner.at(env)) / Math.log(base!.at(env)), vars: join(inner, base) }
      : { at: (env) => f(inner.at(env)), vars: inner.vars };
    if (functionPower) {
      // sin^{-1} is arcsin, not 1/sin.
      const r = functionPower;
      const probe = r.vars.size === 0 ? r.at({}) : NaN;
      if (probe === -1 && FUNCTIONS[`arc${name}`]) {
        const g = FUNCTIONS[`arc${name}`];
        callExpr = { at: (env) => g(inner.at(env)), vars: inner.vars };
      } else callExpr = binary(callExpr, r, power);
    }
    return callExpr;
  }
}

const describe = (token: Token) =>
  token.t === "num" ? String(token.v) : token.t === "or" ? "or" : token.t === "cmd" ? `\\${token.v}` : `"${token.v}"`;

/**
 * One line, read: alternatives joined by "or", each a chain of expressions
 * joined by relations (`a = b`, `-2 ≤ x < 5`, or just `x^2 + 1`). A line
 * starting with `=` continues the one before it.
 */
export type Line = {
  continues: boolean;
  alternatives: { parts: Expr[]; relations: Relation[] }[];
};

/** A line of LaTeX, read; or why it could not be (`empty`, `can't read …`). */
export type Read = { ok: true; line: Line } | { ok: false; why: string };

/**
 * Read one line of a worked step. A line starting with `=` continues the
 * one before; `x = 2, x = 3` and `x = 2 or x = 3` are alternatives. See the
 * `readLine` tests below for what is read.
 */
export const readLine = (latex: string): Read => {
  try {
    let tokens = tokenize(latex);
    if (tokens.length === 0) return { ok: false, why: "empty" };
    let continues = false;
    if (tokens[0].t === "rel" && tokens[0].v === "=") {
      continues = true;
      tokens = tokens.slice(1);
    }
    // "x = 2, x = 3" and "x = 2 or x = 3" both list solutions.
    const pieces: Token[][] = [[]];
    for (const token of tokens) {
      if (token.t === "or" || (token.t === "sym" && token.v === ",")) pieces.push([]);
      else pieces.at(-1)!.push(token);
    }
    const alternatives = pieces.map((piece) => {
      const reader = new Reader(piece);
      const parts = [reader.expression()];
      const relations: Relation[] = [];
      while (!reader.done) {
        const token = reader.next();
        if (token.t !== "rel") throw new Unreadable(describe(token));
        relations.push(token.v);
        parts.push(reader.expression());
      }
      return { parts, relations };
    });
    return { ok: true, line: { continues, alternatives } };
  } catch (error) {
    if (error instanceof Unreadable) return { ok: false, why: `can't read ${error.message}` };
    throw error;
  }
};

// ── comparing ────────────────────────────────────────────────────────────────

/** What {@link checkStep} makes of a line, given the one before it. */
export type Verdict = {
  /** ok ✓, wrong ✗, warn ⚠ (follows, but not equivalent), unknown ?, given: a first line, nothing to check it against */
  mark: "ok" | "wrong" | "warn" | "unknown" | "given";
  /** Why, in words a student can read. Empty for a plain ✓. */
  note: string;
};

const hash = (text: string) => {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
};
const seededRandom = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const close = (a: number, b: number, tolerance = 1e-7) => Math.abs(a - b) <= tolerance * Math.max(1, Math.abs(a), Math.abs(b));

/** A number as a person would write it: 2, -0.5, 1/3, 1.414. */
export const formatNumber = (n: number): string => {
  if (Number.isInteger(n)) return String(n);
  for (let d = 2; d <= 12; d++) {
    const top = n * d;
    if (Math.abs(top - Math.round(top)) < 1e-9) return `${Math.round(top)}/${d}`;
  }
  return String(Number(n.toPrecision(4)));
};

const names = (vars: Set<string>) => [...vars].filter((one) => one !== PM && one !== BEND).sort();

/** Small whole numbers first -- a counterexample a student can check by hand -- then random values. */
const NICE = [1, 2, -1, 3, -2, 0, 4, -3];
const sample = (vars: string[], next: () => number, nice?: number): Env => {
  const env: Env = {};
  if (nice !== undefined && nice < NICE.length) {
    vars.forEach((name, i) => (env[name] = NICE[(nice + i * 3) % NICE.length]));
    return env;
  }
  for (const name of vars) {
    const roll = next();
    env[name] = roll < 0.6 ? (next() - 0.5) * 6 : roll < 0.9 ? (next() - 0.5) * 20 : (next() - 0.5) * 2;
  }
  return env;
};

/** Values far from zero, on both sides: where an absolute value or a root may have turned. */
const farSamples = (vars: string[], next: () => number): Env[] =>
  [20, 60, 200, 1200].flatMap((far) =>
    (vars.length === 1 ? [1, -1] : [1, -1, 0, 0]).map((side) =>
      Object.fromEntries(vars.map((name) => [name, (side || (next() < 0.5 ? 1 : -1)) * Math.round(far * (0.8 + next() * 0.4))])),
    ),
  );

const valueAt = (expr: Expr, env: Env) => {
  const v = expr.at(env);
  return Number.isFinite(v) ? v : NaN;
};

const at = (env: Env) =>
  Object.entries(env)
    .filter(([name]) => name !== PM)
    .map(([name, v]) => `${name} = ${formatNumber(Number(v.toPrecision(4)))}`)
    .join(", ");

/** Two expressions equal wherever both are defined -- or the value that shows they are not. */
const sameExpression = (a: Expr, b: Expr, next: () => number): Verdict => {
  const vars = names(join(a, b));
  let attempts = 0;
  let both = 0;
  let onlyOne = 0;
  const compare = (env: Env, tolerance = 1e-6): Verdict | undefined => {
    for (const sign of a.vars.has(PM) || b.vars.has(PM) ? [1, -1] : [1]) {
      env[PM] = sign;
      attempts++;
      const x = valueAt(a, env);
      const y = valueAt(b, env);
      if (Number.isNaN(x) && Number.isNaN(y)) continue;
      if (Number.isNaN(x) || Number.isNaN(y)) {
        onlyOne++;
        continue;
      }
      both++;
      if (!close(x, y, tolerance)) return { mark: "wrong", note: `not equal: at ${at(env)} the line before is ${formatNumber(Number(x.toPrecision(4)))}, this is ${formatNumber(Number(y.toPrecision(4)))}` };
    }
    return undefined;
  };
  for (let n = 0; n < 60 && both < 24; n++) {
    const verdict = compare(sample(vars, next, n));
    if (verdict) return verdict;
  }
  // `|x-15|` and `15-x` part only past 15. Asked only of what can turn, and loosely: far out, rounding alone tells equal expressions apart.
  if (a.vars.has(BEND) || b.vars.has(BEND))
    for (const env of farSamples(vars, next)) {
      const verdict = compare(env, 1e-3);
      if (verdict) return verdict;
    }
  if (both < 5) return { mark: "unknown", note: "couldn't find values where both are defined" };
  if (onlyOne > attempts / 4) return { mark: "warn", note: "equal only where both are defined" };
  return { mark: "ok", note: "" };
};

/** How far from zero solutions are looked for closely, and at all. */
const NEAR = 20;
const FAR = 1e6;

/** Where solutions are looked for: every hundredth near zero, then in steps that grow with the distance. */
const GRID = (() => {
  const out: number[] = [];
  for (let x = NEAR; x < FAR; x *= 1.004) out.push(x);
  out.push(FAR);
  const near = Array.from({ length: 200 * NEAR - 1 }, (_, i) => (i + 1) / 100 - NEAR);
  return [...out.map((x) => -x).reverse(), ...near, ...out];
})();

/**
 * Whether `f` really crosses or touches zero at `r`: on each side where it
 * is defined it keeps one sign and grows. Asked far from zero, where a value
 * too small to write (`e^{-x}` past 745) reads as zero, and rounding makes
 * zeros and signs of its own.
 */
const isTrueRoot = (f: (x: number) => number, r: number) => {
  const reach = Math.abs(r) * 1e-4;
  const sides = [-1, 1].map((side) => Array.from({ length: 8 }, (_, i) => f(r + (side * reach * (i + 1)) / 8)));
  const defined = sides.filter((values) => values.every(Number.isFinite));
  return (
    defined.length > 0 &&
    defined.every((values) => values.every((v) => v !== 0 && Math.sign(v) === Math.sign(values[0])) && Math.abs(values[7]) > Math.abs(values[0]))
  );
};

/** The roots of `f` within `FAR` of zero: sign changes and touching zeros, refined. */
const rootsOf = (f: (x: number) => number): number[] => {
  const roots: number[] = [];
  const add = (r: number) => {
    if (roots.some((one) => Math.abs(one - r) < 1e-6 * Math.max(1, Math.abs(r)))) return;
    if (Math.abs(r) <= NEAR || isTrueRoot(f, r)) roots.push(r);
  };
  let ppx = NaN;
  let px = GRID[0];
  let pv = f(px);
  let ppv = NaN;
  for (let i = 1; i < GRID.length; i++) {
    const x = GRID[i];
    const v = f(x);
    if (v === 0) add(x);
    else if (Number.isFinite(pv) && Number.isFinite(v) && pv !== 0 && Math.sign(pv) !== Math.sign(v)) {
      let a = px;
      let b = x;
      let fa = pv;
      for (let k = 0; k < 80; k++) {
        const m = (a + b) / 2;
        const fm = f(m);
        if (!Number.isFinite(fm)) break;
        if (Math.sign(fm) === Math.sign(fa)) {
          a = m;
          fa = fm;
        } else b = m;
      }
      const r = (a + b) / 2;
      // A pole changes sign too: only a root if the value there is small.
      const scale = Math.max(1, Math.abs(pv), Math.abs(v));
      if (Math.abs(f(r)) < 1e-6 * scale) add(Math.abs(r - Math.round(r)) < 1e-9 ? Math.round(r) : r);
    } else if (Number.isFinite(ppv) && Number.isFinite(pv) && Number.isFinite(v) && Math.abs(pv) < Math.abs(ppv) && Math.abs(pv) <= Math.abs(v) && Math.sign(ppv) === Math.sign(v)) {
      // |f| dips without crossing: a double root, perhaps. Golden-section to the bottom.
      let a = ppx;
      let b = x;
      const g = (t: number) => Math.abs(f(t));
      for (let k = 0; k < 100; k++) {
        const m1 = b - (b - a) / 1.618;
        const m2 = a + (b - a) / 1.618;
        if (g(m1) < g(m2)) b = m2;
        else a = m1;
      }
      const r = (a + b) / 2;
      if (g(r) < 1e-9 * Math.max(1, Math.abs(ppv))) add(Math.abs(r - Math.round(r)) < 1e-5 ? Math.round(r) : r);
    }
    ppv = pv;
    ppx = px;
    px = x;
    pv = v;
  }
  return roots.sort((a, b) => a - b);
};

type Alternative = Line["alternatives"][number];

/** lhs - rhs of each alternative that is a single equation, or undefined if any is not. */
const equations = (line: Line): Expr[] | undefined => {
  const out: Expr[] = [];
  for (const one of line.alternatives) {
    if (one.relations.length !== 1 || one.relations[0] !== "=") return undefined;
    out.push(binary(one.parts[0], one.parts[1], (x, y) => x - y));
  }
  return out;
};

/** The solutions of a line's equations along `v`, the others held at `env`, both signs of ± tried. */
const solutionsAlong = (fs: Expr[], v: string, env: Env) => {
  const all: number[] = [];
  for (const f of fs)
    for (const sign of f.vars.has(PM) ? [1, -1] : [1]) {
      const local = { ...env, [PM]: sign };
      for (const r of rootsOf((x) => valueAt(f, { ...local, [v]: x }))) {
        if (!all.some((one) => Math.abs(one - r) < 1e-6 * Math.max(1, Math.abs(r)))) all.push(r);
      }
    }
  return all.sort((a, b) => a - b);
};

/**
 * Whether `v` = `r` solves any of the equations, by putting it in: what is
 * near zero there next to what is a little way off. The search for roots can
 * miss one -- two close together, far out -- so no line is said to lack a
 * solution on the search's word alone.
 */
const solves = (fs: Expr[], v: string, env: Env, r: number) =>
  fs.some((f) =>
    (f.vars.has(PM) ? [1, -1] : [1]).some((sign) => {
      const f1 = (x: number) => Math.abs(valueAt(f, { ...env, [PM]: sign, [v]: x }));
      const off = 1e-3 * Math.max(1, Math.abs(r));
      const around = [f1(r - off), f1(r + off)].filter(Number.isFinite);
      return around.length > 0 && f1(r) <= 1e-2 * Math.max(...around);
    }),
  );

const sameEquation = (before: Line, now: Line, next: () => number): Verdict => {
  const was = equations(before)!;
  const is = equations(now)!;
  const vars = names(join(...was, ...is));
  if (vars.length === 0) {
    const truth = (fs: Expr[]) => fs.some((f) => Math.abs(valueAt(f, { [PM]: 1 })) < 1e-9 || Math.abs(valueAt(f, { [PM]: -1 })) < 1e-9);
    const [a, b] = [truth(was), truth(is)];
    return a === b ? { mark: "ok", note: "" } : { mark: "wrong", note: b ? "this is true, the line before is not" : "the line before is true, this is not" };
  }
  // The quick test: one equation, each a constant multiple of the other. Every
  // second sample is far from zero: between -10 and 10, `x - 5000` and
  // `x - 5001` are nearly multiples of each other.
  if (was.length === 1 && is.length === 1 && !was[0].vars.has(PM) && !is[0].vars.has(PM)) {
    let ratio: number | undefined;
    let proportional = true;
    let samples = 0;
    let zeroBoth = 0;
    for (let n = 0; n < 40 && proportional && samples < 16; n++) {
      const env = sample(vars, next);
      if (n % 2 === 1) for (const name of vars) env[name] *= 10 ** (next() * 5);
      const x = valueAt(was[0], env);
      const y = valueAt(is[0], env);
      if (Number.isNaN(x) || Number.isNaN(y)) continue;
      if (Math.abs(x) < 1e-12 && Math.abs(y) < 1e-12) {
        zeroBoth++;
        continue;
      }
      if (Math.abs(x) < 1e-12 || Math.abs(y) < 1e-12) {
        proportional = false;
        break;
      }
      const r = y / x;
      samples++;
      if (ratio === undefined) ratio = r;
      else if (Math.abs(r - ratio) > 1e-9 * Math.abs(ratio)) proportional = false;
    }
    if (zeroBoth >= 8 && samples === 0) return { mark: "ok", note: "both are true for every value" };
    if (proportional && samples >= 5) return { mark: "ok", note: "" };
  }
  // The solutions themselves, along each variable in turn.
  let foundAny = false;
  let addedSolutionNote: string | undefined;
  for (let trial = 0; trial < Math.max(2, vars.length * 3); trial++) {
    const v = vars[trial % vars.length];
    const env = sample(vars, next);
    delete env[v];
    const a = solutionsAlong(was, v, env);
    const b = solutionsAlong(is, v, env);
    if (a.length > 0 || b.length > 0) foundAny = true;
    const lostRoots = a.filter((r) => !b.some((s) => close(r, s, 1e-5)) && !solves(is, v, env, r));
    const extra = b.filter((s) => !a.some((r) => close(r, s, 1e-5)) && !solves(was, v, env, s));
    const withNote = vars.length > 1 ? ` (with ${at(env)})` : "";
    if (lostRoots.length > 0 && extra.length === 0)
      return { mark: "wrong", note: `loses a solution: ${v} = ${formatNumber(Number(lostRoots[0].toPrecision(6)))} solves the line before but not this one${withNote}` };
    if (lostRoots.length > 0)
      return {
        mark: "wrong",
        note: `different solutions: the line before gives ${v} = ${formatNumber(Number(lostRoots[0].toPrecision(6)))}, this gives ${v} = ${formatNumber(Number(extra[0].toPrecision(6)))}${withNote}`,
      };
    if (extra.length > 0 && addedSolutionNote === undefined)
      addedSolutionNote = `adds a solution: ${v} = ${formatNumber(Number(extra[0].toPrecision(6)))} solves this but not the line before -- check your answers in the original${withNote}`;
  }
  if (addedSolutionNote) return { mark: "warn", note: addedSolutionNote };
  if (!foundAny) return { mark: "unknown", note: "couldn't find a solution of either line to compare" };
  return { mark: "ok", note: "" };
};

const holds = (relation: Relation, x: number, y: number) => {
  const d = x - y;
  const zero = Math.abs(d) <= 1e-9 * Math.max(1, Math.abs(x), Math.abs(y));
  switch (relation) {
    case "=":
      return zero;
    case "<":
      return !zero && d < 0;
    case ">":
      return !zero && d > 0;
    case "≤":
      return zero || d < 0;
    case "≥":
      return zero || d > 0;
  }
};

/** Whether a line is true at `env`: any alternative whose every relation holds. NaN where undefined. */
const truthAt = (line: Line, env: Env): boolean | undefined => {
  let hasDefinedValue = false;
  for (const signs of [1, -1]) {
    const local = { ...env, [PM]: signs };
    for (const one of line.alternatives) {
      const values = one.parts.map((part) => valueAt(part, local));
      if (values.some(Number.isNaN)) continue;
      hasDefinedValue = true;
      if (one.relations.every((relation, i) => holds(relation, values[i], values[i + 1]))) return true;
    }
  }
  return hasDefinedValue ? false : undefined;
};

/** Where a line's sides meet, along `v`: the boundary of an inequality's solution. */
const boundaries = (line: Line, v: string, env: Env) => {
  const fs: Expr[] = [];
  for (const one of line.alternatives)
    for (let i = 0; i < one.relations.length; i++) fs.push(binary(one.parts[i], one.parts[i + 1], (x, y) => x - y));
  return solutionsAlong(fs, v, env);
};

const sameTruth = (before: Line, now: Line, next: () => number): Verdict => {
  const vars = names(new Set([...before.alternatives, ...now.alternatives].flatMap((one) => one.parts.flatMap((p) => [...p.vars]))));
  if (vars.length === 0) {
    const [a, b] = [truthAt(before, {}), truthAt(now, {})];
    return a === b ? { mark: "ok", note: "" } : { mark: "wrong", note: b ? "this is true, the line before is not" : "the line before is true, this is not" };
  }
  const tell = (env: Env, a: boolean) =>
    ({ mark: "wrong", note: `at ${at(env)}: the line before is ${a ? "true" : "false"}, this is ${a ? "false" : "true"}` }) as Verdict;
  let comparisons = 0;
  for (let trial = 0; trial < Math.max(2, vars.length * 3); trial++) {
    const v = vars[trial % vars.length];
    const env = sample(vars, next);
    delete env[v];
    // The boundary points of both, and points on either side of each, and random ones.
    const edges = [...boundaries(before, v, env), ...boundaries(now, v, env)];
    const whole = [0, 1, -1, 2, -2, 3, -3, 4, -4, 5, -5, 6, -6, 8, -8, 10, -10];
    const points = [...whole, ...edges, ...edges.flatMap((e) => [e - 1e-3, e + 1e-3]), ...Array.from({ length: 60 }, () => (next() - 0.5) * 40)];
    for (const p of points) {
      const here = { ...env, [v]: p };
      const a = truthAt(before, here);
      const b = truthAt(now, here);
      if (a === undefined || b === undefined) continue;
      comparisons++;
      if (a !== b) return tell(here, a);
    }
  }
  if (comparisons < 10) return { mark: "unknown", note: "couldn't find values where both are defined" };
  return { mark: "ok", note: "" };
};

const kindOf = (line: Line) => {
  if (line.alternatives.length === 1 && line.alternatives[0].relations.length === 0) return "expression";
  if (line.alternatives.every((one) => one.relations.length > 0 && one.relations.every((r) => r === "=")))
    return line.alternatives.length === 1 && line.alternatives[0].relations.length > 1 ? "chain" : "equation";
  if (line.alternatives.every((one) => one.relations.length > 0)) return "condition";
  return "mixed";
};

/** A chain `a = b = c` checked inside itself: each part equal to the one before. */
const chainInside = (one: Alternative, next: () => number): Verdict | undefined => {
  for (let i = 1; i < one.parts.length; i++) {
    const verdict = sameExpression(one.parts[i - 1], one.parts[i], next);
    // Said of parts, not lines: both are in this one.
    const note = verdict.note.replace("the line before is", "the part before is").replace(", this is", ", this part is");
    if (verdict.mark === "wrong") return { mark: "wrong", note: `inside this line, part ${i + 1}: ${note}` };
  }
  return undefined;
};

/**
 * THE CHECK: line `now` against line `before` (both LaTeX). Undefined
 * `before` is a first line -- nothing to check it against, but read, so a
 * line that cannot be read says so.
 */
export const checkStep = (before: string | undefined, now: string): Verdict => {
  if (now.trim() === "") return { mark: "unknown", note: "empty" };
  const outcome = readLine(now);
  if (!outcome.ok) return { mark: "unknown", note: outcome.why };
  const next = seededRandom(hash(`${before ?? ""}\u0000${now}`));
  const line = outcome.line;
  const kind = kindOf(line);
  // A chain (`a = b = c`, or `= b = c` going on from the line before) is checked inside itself first.
  const only = line.alternatives[0];
  if (line.alternatives.length === 1 && only.relations.every((r) => r === "=") && (line.continues || only.relations.length > 1)) {
    const inside = chainInside(line.alternatives[0], next);
    if (inside) return inside;
  }
  if (before === undefined || before.trim() === "") return { mark: "given", note: "" };
  const was = readLine(before);
  if (!was.ok) return { mark: "unknown", note: `can't check against the line before (${was.why})` };
  const prior = was.line;
  const priorKind = kindOf(prior);
  const lastPart = (l: Line) => (l.alternatives.length === 1 ? l.alternatives[0].parts.at(-1) : undefined);
  const firstPart = (l: Line) => (l.alternatives.length === 1 ? l.alternatives[0].parts[0] : undefined);

  // "= x^2 + 6x + 9" goes on from the last side of the line before.
  if (line.continues || (kind === "expression" && (priorKind === "expression" || priorKind === "chain"))) {
    const from = lastPart(prior);
    const to = firstPart(line);
    if (!from || !to) return { mark: "unknown", note: "nothing to go on from" };
    return sameExpression(from, to, next);
  }
  if (kind === "chain" && (priorKind === "expression" || priorKind === "chain")) {
    const from = lastPart(prior)!;
    return sameExpression(from, firstPart(line)!, next);
  }
  if (kind === "equation" && priorKind === "equation") return sameEquation(prior, line, next);
  if ((kind === "condition" || kind === "equation") && (priorKind === "condition" || priorKind === "equation"))
    return sameTruth(prior, line, next);
  if (kind === "equation" && priorKind === "chain") return sameEquation({ continues: false, alternatives: [{ parts: [prior.alternatives[0].parts[0], prior.alternatives[0].parts.at(-1)!], relations: ["="] }] }, line, next);
  return { mark: "unknown", note: `no check from ${priorKind === "condition" ? "an inequality" : `an ${priorKind}`} to ${kind === "condition" ? "an inequality" : `an ${kind}`}` };
};

/** Every line checked against the one before it (empty lines skipped). */
export const checkSteps = (lines: string[]): (Verdict | undefined)[] => {
  let before: string | undefined;
  return lines.map((line) => {
    if (line.trim() === "") return undefined;
    const verdict = checkStep(before, line);
    before = line;
    return verdict;
  });
};

/** Each verdict's mark, as a step shows it. */
export const MARK = { ok: "✓", wrong: "✗", warn: "⚠", unknown: "?", given: "" } as const;

// ── tests ────────────────────────────────────────────────────────────────────
import type { Expect, Invoke, Table } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { marks, step, values } from "./mathcheck.harness";

declare namespace readLine {
  /** the LaTeX students write, read and evaluated at x = 2 (and y = 3) */
  export type Values = Table<
    typeof values,
    [
      [args: ["2x+3"], expected: 7],
      [args: ["x^2"], expected: 4],
      [args: ["x^23"], expected: 12],
      [args: ["\\frac{x}{4}"], expected: 0.5],
      [args: ["\\frac12 x"], expected: 1],
      [args: ["\\sqrt{2x}"], expected: 2],
      [args: ["\\sqrt[3]{4x}"], expected: 2],
      [args: ["x(x+1)"], expected: 6],
      [args: ["\\left(x+1\\right)^2"], expected: 9],
      [args: ["2\\cdot x \\times 3"], expected: 12],
      [args: ["|1-x|"], expected: 1],
      [args: ["-x^2"], expected: -4],
      [args: ["xy"], expected: 6],
      [args: ["\\ln(e^x)"], expected: 2],
      [args: ["\\log_2 (4x)"], expected: 3],
      [args: ["\\sin^2 x + \\cos^2 x"], expected: 1],
      [args: ["2^{x+1}"], expected: 8],
      [args: ["x_1 + y"], expected: 8],
      [args: ["\\int x dx"], expected: "can't read \\int"],
      [args: ["(x+1"], expected: "can't read a \"(\" that is never closed"],
    ]
  >;
}

declare namespace checkStep {
  /** one step against the line before: ✓, ✗ (and why), ⚠, or ? when it cannot tell */
  export type Steps = Table<
    typeof step,
    [
      /** expanding, right and wrong */
      [args: ["(x+3)^2", "x^2+6x+9"], expected: "ok"],
      [args: ["(x+3)^2", "x^2+9"], expected: "wrong: not equal"],
      [args: ["(x+3)^2", "= x^2 + 6x + 9"], expected: "ok"],
      /** solving a linear equation */
      [args: ["2x+3=7", "2x=4"], expected: "ok"],
      [args: ["2x=4", "x=2"], expected: "ok"],
      [args: ["2x+3=7", "2x=10"], expected: "wrong: different solutions"],
      /** dividing by x loses x = 0 */
      [args: ["x^2=3x", "x=3"], expected: "wrong: loses a solution"],
      /** squaring both sides adds one */
      [args: ["\\sqrt{x}=x-2", "x=(x-2)^2"], expected: "warn: adds a solution"],
      /** factoring, then the solutions listed */
      [args: ["x^2-5x+6=0", "(x-2)(x-3)=0"], expected: "ok"],
      [args: ["(x-2)(x-3)=0", "x=2 \\text{ or } x=3"], expected: "ok"],
      [args: ["(x-2)(x-3)=0", "x=2"], expected: "wrong: loses a solution"],
      [args: ["x^2=4", "x=\\pm 2"], expected: "ok"],
      /** a solution far from zero is a solution like any other */
      [args: ["x(x-30)=0", "x=0"], expected: "wrong: loses a solution"],
      [args: ["(x-30)(x-2)=0", "x=2 \\text{ or } x=31"], expected: "wrong: different solutions"],
      [args: ["(x-30)(x-2)=0", "x=2 \\text{ or } x=30"], expected: "ok"],
      [args: ["x-50=0", "x=60"], expected: "wrong: different solutions"],
      [args: ["x^2=900", "x=30"], expected: "wrong: loses a solution"],
      [args: ["x^2=900", "x=\\pm 30"], expected: "ok"],
      [args: ["0.05x=600", "x=12000"], expected: "ok"],
      [args: ["\\log(x)=5", "x=100000"], expected: "ok"],
      [args: ["x<30", "x<40"], expected: "wrong: at x = 30"],
      /** two far apart from zero and close together: neither line is said to lack one it has */
      [args: ["(x-5000)(x-5001)=0", "x=5000 \\text{ or } x=5001"], expected: "ok"],
      /** nearly multiples of each other close to zero, and still different */
      [args: ["8x-10968=0", "x=\\frac{10969}{8}"], expected: "wrong: different solutions"],
      [args: ["(x+10968)(x+8811)=0", "x=-10968"], expected: "wrong: loses a solution"],
      [args: ["x^2+1=0", "2x^2=-2"], expected: "ok"],
      /** what only looks like a solution far out: a value too small, or lost in rounding */
      [args: ["(x-2)e^{-x}=0", "x=2"], expected: "ok"],
      [args: ["(x-2)(x^6+1-x^6)=0", "x=2"], expected: "ok"],
      [args: ["\\sin x=0", "\\sin(2x)=0"], expected: "warn: adds a solution"],
      [args: ["\\sin x=0", "2\\sin x\\cos x=0"], expected: "warn: adds a solution"],
      [args: ["\\sin(2x)=0", "2\\sin x\\cos x=0"], expected: "ok"],
      /** the quadratic formula, for every a, b, c */
      [args: ["ax^2+bx+c=0", "x=\\frac{-b\\pm\\sqrt{b^2-4ac}}{2a}"], expected: "ok"],
      /** rearranging with several letters */
      [args: ["y=mx+b", "x=\\frac{y-b}{m}"], expected: "ok"],
      [args: ["y=mx+b", "x=\\frac{y+b}{m}"], expected: "wrong: different solutions"],
      /** inequalities: flipping the sign when dividing by a negative */
      [args: ["-2x<6", "x>-3"], expected: "ok"],
      [args: ["-2x<6", "x<-3"], expected: "wrong: at x = 0"],
      [args: ["x<3", "x\\le 3"], expected: "wrong: at x = 3"],
      [args: ["-3 \\le 2x+1 < 5", "-2 \\le x < 2"], expected: "ok"],
      /** a chain checked inside itself */
      [args: ["(a+b)^2", "= a^2+2ab+b^2 = a^2+b^2"], expected: "wrong: inside this line"],
      /** honest about what it cannot read */
      [args: ["2x+3=7", "\\int_0^1 x\\,dx"], expected: "unknown: can't read \\int"],
      [args: ["x^2+1", "x>2"], expected: "unknown: no check from an expression to an inequality"],
      /** an identity, after simplifying */
      [args: ["\\sin^2 x + \\cos^2 x", "1"], expected: "ok"],
      [args: ["\\frac{x^2-1}{x-1}", "x+1"], expected: "ok"],
      [args: ["\\sqrt{x^2}", "x"], expected: "wrong: not equal"],
      /** ...and where the two part far from zero */
      [args: ["|x-15|", "15-x"], expected: "wrong: not equal"],
      [args: ["|x+12|", "x+12"], expected: "wrong: not equal"],
      [args: ["\\sqrt{(x-400)^2}", "400-x"], expected: "wrong: not equal"],
      [args: ["\\sqrt{(x-400)^2}", "|x-400|"], expected: "ok"],
      [args: ["|x-15||y+40|", "|(x-15)(y+40)|"], expected: "ok"],
      [args: ["\\sqrt{x+1}-\\sqrt{x}", "\\frac{1}{\\sqrt{x+1}+\\sqrt{x}}"], expected: "ok"],
      [args: ["\\sqrt{x^8+x^4}-x^4", "\\frac{x^4}{\\sqrt{x^8+x^4}+x^4}"], expected: "ok"],
    ]
  >;

  /**
   * a whole derivation, each line against the one before: only the step
   * that broke is marked -- the last line follows from the wrong one
   */
  export type Derivation = Expect<
    Invoke<typeof marks, [["3(x-1)+2=11", "3x-3+2=11", "3x-1=11", "3x=10", "x=\\frac{10}{3}"]]>,
    "=",
    ["given", "ok", "ok", "wrong", "ok"]
  >;
}
