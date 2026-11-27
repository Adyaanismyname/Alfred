import { describe, expect, it } from 'vitest';
import { calculate, CalcError } from './calc.js';
import { dateMath } from './dates.js';

describe('calculate', () => {
  it.each([
    ['1 + 2 * 3', 7],
    ['(1 + 2) * 3', 9],
    ['2 ^ 3 ^ 2', 512], // right associative
    ['-2 ^ 2', -4],
    ['2 ^ -1', 0.5],
    ['2 * -3', -6],
    ['-(1 + 2) ^ 2', -9],
    ['10 % 4', 2],
    ['0.1 + 0.2', 0.3], // floating-point noise removed
    ['avg(80, 90, 100)', 90],
    ['round(2.675, 2)', 2.68],
    ['sqrt(144) + abs(-3)', 15],
    ['(85*0.3 + 90*0.7)', 88.5],
    ['max(3, 9, 4) - min(3, 9, 4)', 6],
    ['1e3 / 8', 125],
  ])('%s = %s', (e, v) => expect(calculate(e)).toBe(v));

  it('refuses anything that is not arithmetic', () => {
    for (const bad of [
      'process.exit(1)',
      'constructor',
      '1; 2',
      '__proto__',
      'a + 1',
      '1 +',
      '(1',
      'sqrt(1,2)',
      'foo(1)',
      '1/0',
      '5 % 0',
      '`x`',
      '"a"',
    ])
      expect(() => calculate(bad), bad).toThrow(CalcError);
    expect(() => calculate('('.repeat(60) + '1' + ')'.repeat(60))).toThrow(/deeply/);
    expect(() => calculate('1+'.repeat(200) + '1')).toThrow(/too long/);
  });
});

describe('dateMath', () => {
  const tz = 'Asia/Karachi';
  it('adds calendar days across a DST change keeping the wall-clock time', () => {
    const r = dateMath({
      op: 'add',
      from: '2026-03-07T17:00:00Z',
      amount: 2,
      unit: 'days',
      timezone: 'America/New_York',
    }); // 12:00 EST + 2d
    expect(r.utc).toBe('2026-03-09T16:00:00.000Z'); // still 12:00 local, now EDT
  });
  it('adds hours exactly and reports the local weekday', () => {
    const r = dateMath({
      op: 'add',
      from: '2026-12-01T20:00:00Z',
      amount: 6,
      unit: 'hours',
      timezone: tz,
    });
    expect(r.utc).toBe('2026-12-02T02:00:00.000Z');
    expect(r.weekday).toBe('Wednesday'); // 07:00 on 2 Dec 2026 in Karachi
  });
  it('diff reports elapsed time and whole calendar days in the zone', () => {
    const r = dateMath({
      op: 'diff',
      from: '2026-12-01T18:00:00Z',
      to: '2026-12-04T03:00:00Z',
      timezone: tz,
    });
    expect(r).toMatchObject({ hours: 57, minutes: 3420 });
    expect(r.calendarDays).toBe(3); // 1 Dec 23:00 PKT -> 4 Dec 08:00 PKT
  });
  it('rejects bad input', () => {
    expect(() => dateMath({ op: 'weekday', from: 'tomorrow', timezone: tz })).toThrow(/valid ISO/);
    expect(() => dateMath({ op: 'weekday', from: '2026-12-01', timezone: 'Mars/X' })).toThrow(
      /timezone/,
    );
  });
});
