import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  ContextMeter,
  DETAILS_CLOSED,
  type DetailsEvent,
  describeContext,
  detailsOpen,
  detailsReducer,
} from './meter';

const known = (usedTokens: number, limitTokens?: number) =>
  ({ kind: 'known', usedTokens, ...(limitTokens === undefined ? {} : { limitTokens }) }) as const;

describe('describeContext', () => {
  it.each([
    [0, 0, 'calm'],
    [499_999, 49, 'calm'],
    [799_999, 79, 'calm'],
    [800_000, 80, 'high'],
    [949_999, 94, 'high'],
    [950_000, 95, 'full'],
    [1_000_000, 100, 'full'],
    [1_300_000, 100, 'full'],
  ] as const)('reads %i of a million tokens as %i percent, %s', (used, percent, level) => {
    expect(describeContext(known(used, 1_000_000))).toMatchObject({
      shape: 'disc',
      percent,
      level,
    });
  });

  it('writes the number beside the disc only from 80 percent', () => {
    expect(describeContext(known(620_000, 1_000_000)).short).toBeUndefined();
    expect(describeContext(known(860_000, 1_000_000)).short).toBe('86%');
  });

  it('says everything in one sentence, and that it is an estimate', () => {
    expect(describeContext(known(620_000, 1_000_000)).label).toBe(
      'Context about 62 percent full, 620,000 of 1,000,000 tokens, an estimate',
    );
  });

  it('tells a screen reader what to do when nearly full, as the details show it', () => {
    expect(describeContext(known(860_000, 1_000_000)).label).toBe(
      'Context about 86 percent full, 860,000 of 1,000,000 tokens, an estimate. Shorten the next message or start a new chat if it fills.',
    );
  });

  it('offers what the person can do when nearly full, and promises nothing', () => {
    const text = describeContext(known(860_000, 1_000_000)).detail.join(' ');
    expect(text).toContain('Shorten the next message or start a new chat');
    expect(text).not.toMatch(/compact|summar/i);
  });

  it.each([
    [950, '950'],
    [41_200, '41k'],
    [999_400, '999k'],
    [999_600, '1.0M'],
    [1_240_000, '1.2M'],
  ])('shows only a count for an unknown limit: %i as %s', (used, short) => {
    expect(describeContext(known(used))).toMatchObject({ shape: 'count', short });
    expect(describeContext(known(used))).not.toHaveProperty('percent');
  });

  it('says that the count is an estimate and the limit unknown', () => {
    const view = describeContext(known(41_200));
    expect(view.label).toBe('Context about 41,200 tokens, an estimate, limit unknown');
    expect(view.detail.join(' ')).toContain('An estimate');
  });

  it('says so when there is no estimate, without any number, reason or promise of when', () => {
    const view = describeContext({ kind: 'unavailable' });
    const text = `${view.label} ${view.title} ${view.detail.join(' ')} ${view.short ?? ''}`;
    expect(view.shape).toBe('unavailable');
    expect(view.label).toContain('Context estimate unavailable');
    expect(text).not.toMatch(/\d|not counted|next/);
  });
});

describe('the details of the meter', () => {
  const after = (...events: DetailsEvent[]) =>
    detailsOpen(events.reduce(detailsReducer, DETAILS_CLOSED));

  it('open while the pointer is on the meter and close when it leaves', () => {
    expect(after()).toBe(false);
    expect(after('enter')).toBe(true);
    expect(after('enter', 'leave')).toBe(false);
  });

  it('open with keyboard focus and close when the focus moves on', () => {
    expect(after('focus')).toBe(true);
    expect(after('focus', 'blur')).toBe(false);
  });

  it('stay open with the focus when only the pointer leaves', () => {
    expect(after('focus', 'enter', 'leave')).toBe(true);
  });

  it('close with Escape, also when they were opened by the pointer', () => {
    expect(after('enter', 'escape')).toBe(false);
    expect(after('focus', 'escape')).toBe(false);
  });

  it('stay closed after Escape until the pointer or the focus comes anew', () => {
    expect(after('focus', 'enter', 'escape', 'leave')).toBe(false);
    expect(after('enter', 'escape', 'leave', 'enter')).toBe(true);
    expect(after('focus', 'escape', 'blur', 'focus')).toBe(true);
  });
});

describe('ContextMeter', () => {
  it('draws nothing before a reply has ended', () => {
    expect(renderToStaticMarkup(<ContextMeter context={null} />)).toBe('');
  });

  it('is a meter a keyboard can reach, with its value in words', () => {
    const html = renderToStaticMarkup(<ContextMeter context={known(860_000, 1_000_000)} />);
    expect(html).toContain('role="meter"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('aria-valuenow="86"');
    expect(html).toContain('aria-valuetext="Context about 86 percent full');
    expect(html).toContain('Shorten the next message or start a new chat');
    expect(html).toContain('>86%<');
  });

  it('is a labelled picture, never a meter, without a limit or without an estimate', () => {
    for (const context of [known(41_200), { kind: 'unavailable' } as const]) {
      const html = renderToStaticMarkup(<ContextMeter context={context} />);
      expect(html).toContain('role="img"');
      expect(html).toContain('tabindex="0"');
      expect(html).not.toContain('aria-valuenow');
    }
  });

  it('keeps the details closed until it is pointed at or focused', () => {
    const html = renderToStaticMarkup(<ContextMeter context={known(860_000, 1_000_000)} />);
    expect(html).not.toContain('context-details');
  });
});
