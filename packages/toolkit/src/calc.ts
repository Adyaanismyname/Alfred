/**
 * Exact-as-possible arithmetic for the agent. A hand-written recursive-descent parser: no eval, no Function,
 * no property access, so no expression can do anything but arithmetic.
 *
 *   expr   := term (('+'|'-') term)*
 *   term   := unary (('*'|'/'|'%') unary)*
 *   unary  := ('-'|'+') unary | power
 *   power  := primary ('^' unary)?        (right associative; -2^2 = -4)
 *   primary:= number | '(' expr ')' | name '(' expr (',' expr)* ')' | 'pi'
 */

export class CalcError extends Error {}

const FUNCS: Record<string, { min: number; max: number; fn: (...a: number[]) => number }> = {
  sqrt: { min: 1, max: 1, fn: (a) => Math.sqrt(a) },
  abs: { min: 1, max: 1, fn: (a) => Math.abs(a) },
  floor: { min: 1, max: 1, fn: (a) => Math.floor(a) },
  ceil: { min: 1, max: 1, fn: (a) => Math.ceil(a) },
  min: { min: 1, max: 20, fn: (...a) => Math.min(...a) },
  max: { min: 1, max: 20, fn: (...a) => Math.max(...a) },
  // round(x) or round(x, digits)
  round: {
    min: 1,
    max: 2,
    fn: (a, d = 0) => {
      const f = 10 ** d;
      return Math.round((a + Number.EPSILON) * f) / f;
    },
  },
  avg: { min: 1, max: 50, fn: (...a) => a.reduce((s, x) => s + x, 0) / a.length },
  sum: { min: 1, max: 50, fn: (...a) => a.reduce((s, x) => s + x, 0) },
};

type Tok = { t: 'num'; v: number } | { t: 'id'; v: string } | { t: 'op'; v: string };

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    const num = /^(\d+\.?\d*|\.\d+)(e[+-]?\d+)?/i.exec(src.slice(i));
    if (num) {
      out.push({ t: 'num', v: Number(num[0]) });
      i += num[0].length;
      continue;
    }
    const id = /^[a-z_][a-z0-9_]*/i.exec(src.slice(i));
    if (id) {
      out.push({ t: 'id', v: id[0].toLowerCase() });
      i += id[0].length;
      continue;
    }
    if ('+-*/%^(),'.includes(c)) {
      out.push({ t: 'op', v: c });
      i++;
      continue;
    }
    throw new CalcError(`unexpected character "${c}"`);
  }
  return out;
}

export function calculate(expression: string): number {
  if (expression.length > 300) throw new CalcError('expression too long');
  const toks = tokenize(expression);
  let pos = 0;
  let depth = 0;
  const peek = () => toks[pos];
  const eat = (v?: string) => {
    const t = toks[pos++];
    if (!t || (v !== undefined && !(t.t === 'op' && t.v === v)))
      throw new CalcError(v ? `expected "${v}"` : 'unexpected end');
    return t;
  };
  const isOp = (v: string) => {
    const t = peek();
    return t?.t === 'op' && t.v === v;
  };

  function expr(): number {
    if (++depth > 40) throw new CalcError('expression nested too deeply');
    let v = term();
    while (isOp('+') || isOp('-')) {
      const op = (eat() as { v: string }).v;
      const r = term();
      v = op === '+' ? v + r : v - r;
    }
    depth--;
    return v;
  }
  function term(): number {
    let v = unary();
    while (isOp('*') || isOp('/') || isOp('%')) {
      const op = (eat() as { v: string }).v;
      const r = unary();
      if ((op === '/' || op === '%') && r === 0) throw new CalcError('division by zero');
      v = op === '*' ? v * r : op === '/' ? v / r : v % r;
    }
    return v;
  }
  // '^' binds tighter than unary minus on its left (-2^2 = -4) but allows a signed exponent (2^-1).
  function power(): number {
    const b = primary();
    if (isOp('^')) {
      eat();
      return b ** unary();
    }
    return b;
  }
  function unary(): number {
    if (isOp('-')) {
      eat();
      return -unary();
    }
    if (isOp('+')) {
      eat();
      return unary();
    }
    return power();
  }
  function primary(): number {
    const t = peek();
    if (!t) throw new CalcError('unexpected end');
    if (t.t === 'num') {
      pos++;
      return t.v;
    }
    if (t.t === 'id') {
      pos++;
      if (t.v === 'pi') return Math.PI;
      const f = FUNCS[t.v];
      if (!f) throw new CalcError(`unknown function "${t.v}"`);
      eat('(');
      const args = [expr()];
      while (isOp(',')) {
        eat();
        args.push(expr());
      }
      eat(')');
      if (args.length < f.min || args.length > f.max)
        throw new CalcError(`${t.v} takes ${f.min}-${f.max} arguments`);
      return f.fn(...args);
    }
    eat('(');
    const v = expr();
    eat(')');
    return v;
  }

  const result = expr();
  if (pos !== toks.length) throw new CalcError('unexpected trailing input');
  if (!Number.isFinite(result)) throw new CalcError('result is not a finite number');
  // Remove binary floating-point noise (0.1 + 0.2 -> 0.3) without hiding real precision.
  return Number(result.toPrecision(12));
}
