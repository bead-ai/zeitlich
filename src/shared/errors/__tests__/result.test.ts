import { describe, expect, expectTypeOf, it } from 'vitest';
import { Err, Ok, type Result } from '../result.ts';

const parse = (text: string): Result<number, { reason: string }> =>
  text === '' ? Err({ reason: 'empty' }) : Ok(Number(text));

describe('Result', () => {
  it('narrows on `err` and on `ok`', () => {
    const result = parse('1');
    if (result.err) {
      expectTypeOf(result.val).toEqualTypeOf<{ reason: string }>();
    } else {
      expectTypeOf(result.val).toEqualTypeOf<number>();
    }
    expect(result).toMatchObject({ ok: true, err: false, val: 1 });
    expect(parse('')).toMatchObject({
      ok: false,
      err: true,
      val: { reason: 'empty' },
    });
  });

  it('keeps the literal types of a returned Err and Ok', () => {
    type Problem =
      | { readonly reason: 'empty' }
      | { readonly reason: 'long'; readonly length: number };
    const check = (text: string): Result<string, Problem> => {
      if (text === '') return Err({ reason: 'empty' });
      return text.length > 3
        ? Err({ reason: 'long', length: text.length })
        : Ok(text);
    };
    expect(check('').val).toEqual({ reason: 'empty' });

    const size = (text: string): Result<'small' | 'big', Problem> =>
      text === '' ? Err({ reason: 'empty' }) : Ok('small');
    expect(size('a').val).toBe('small');
  });

  it('unwraps an Ok', () => {
    expect(parse('1').unwrap()).toBe(1);
    expect(parse('1').expect('a number')).toBe(1);
    expect(parse('1').unwrapOr(0)).toBe(1);
    expect(Ok(1).safeUnwrap()).toBe(1);
  });

  it('throws from an Err with the value in the message and as the cause', () => {
    expect(() => parse('').unwrap()).toThrow(
      'Tried to unwrap an Err: {"reason":"empty"}',
    );
    expect(() => parse('').expect('a number')).toThrow(
      'a number: {"reason":"empty"}',
    );
    const cause = new Error('boom');
    expect(() => Err(cause).unwrap()).toThrow(
      expect.objectContaining({
        message: 'Tried to unwrap an Err: boom',
        cause,
      }),
    );
    expect(parse('').unwrapOr(0)).toBe(0);
    expect(Err('boom').safeUnwrapErr()).toBe('boom');
  });

  it('describes a value that is not JSON', () => {
    expect(() => Err(undefined).unwrap()).toThrow('an Err: undefined');
    expect(() => Err(1n).unwrap()).toThrow('an Err: 1');
  });

  it('maps the side it holds', () => {
    const doubled = parse('2').map((n) => n * 2);
    expectTypeOf(doubled).toEqualTypeOf<Result<number, { reason: string }>>();
    expect(doubled.val).toBe(4);
    expect(parse('').map((n) => n * 2)).toEqual(parse(''));

    expect(parse('').mapErr((e) => e.reason).val).toBe('empty');
    expect(parse('2').mapErr((e) => e.reason).val).toBe(2);
  });

  it('chains operations, stopping at the first Err', () => {
    const chained = (text: string) =>
      parse(text).andThen((n) => (n > 1 ? Ok('big') : Err('small')));
    expect(chained('2').val).toBe('big');
    expect(chained('1').val).toBe('small');
    expect(chained('').val).toEqual({ reason: 'empty' });
  });
});
