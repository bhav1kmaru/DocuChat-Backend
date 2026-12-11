import { describe, expect, it } from 'vitest';
import {
  isSentinelAnswer,
  SentinelGate,
  snippetOf,
  validateAnswer,
} from '../../../src/modules/rag/answerValidation.js';
import type { Source } from '../../../src/modules/rag/rag.types.js';

const source = (index: number, over: Partial<Source> = {}): Source => ({
  id: `S${index}`,
  index,
  chunkIds: [`chunk-${index}`],
  documentId: `doc-${index}`,
  versionId: `ver-${index}`,
  versionNumber: 1,
  documentTitle: `Doc ${index}`,
  chunkType: 'text',
  pageStart: index,
  pageEnd: index,
  headingPath: [],
  content: `content ${index}`,
  ...over,
});
const sources = [source(1), source(2), source(3)];

const run = (deltas: string[]) => {
  const gate = new SentinelGate();
  const out = deltas.map((d) => gate.push(d)).join('') + gate.flush();
  return { out, sentinel: gate.isSentinel };
};

describe('SentinelGate', () => {
  it('never forwards the sentinel, even split across deltas', () => {
    expect(run(['INSUFF', 'ICIENT_', 'CONTEXT'])).toEqual({ out: '', sentinel: true });
    expect(run(['  `INSUFFICIENT', '_CONTEXT`.'])).toEqual({ out: '', sentinel: true });
  });

  it('releases held text as soon as it diverges from the sentinel', () => {
    const gate = new SentinelGate();
    expect(gate.push('I')).toBe(''); // could still be the sentinel
    expect(gate.push('N')).toBe('');
    expect(gate.push(' London')).toBe('IN London');
    expect(gate.push(' the allowance')).toBe(' the allowance'); // open: pass-through
    expect(gate.isSentinel).toBe(false);
  });

  it('passes ordinary answers through immediately', () => {
    const gate = new SentinelGate();
    expect(gate.push('The meal')).toBe('The meal');
  });

  it('flushes a short answer that only looked like the sentinel start', () => {
    expect(run(['I'])).toEqual({ out: 'I', sentinel: false });
  });

  it('keeps swallowing text after a sentinel', () => {
    expect(run(['INSUFFICIENT_CONTEXT', ' because the sources…'])).toEqual({ out: '', sentinel: true });
  });

  it('detects a complete sentinel answer', () => {
    expect(isSentinelAnswer('INSUFFICIENT_CONTEXT')).toBe(true);
    expect(isSentinelAnswer('**INSUFFICIENT_CONTEXT**')).toBe(true);
    expect(isSentinelAnswer('The answer is INSUFFICIENT_CONTEXT')).toBe(false);
  });
});

describe('validateAnswer', () => {
  it('keeps valid markers and maps them to server-side sources in order of first use', () => {
    const v = validateAnswer('Meals are $95 [S2]. Hotels are $200 [S1]. Again [S2].', sources);
    expect(v.text).toBe('Meals are $95 [S2]. Hotels are $200 [S1]. Again [S2].');
    expect(v.cited.map((s) => s.id)).toEqual(['S2', 'S1']);
    expect(v.cited[0]).toBe(sources[1]); // the object from retrieval, not something parsed from text
    expect(v.invalidMarkers).toBe(0);
  });

  it('removes markers for sources that do not exist, with their leading space', () => {
    const v = validateAnswer('Fact one [S9]. Fact two [S1].', sources);
    expect(v.text).toBe('Fact one. Fact two [S1].');
    expect(v.cited.map((s) => s.id)).toEqual(['S1']);
    expect(v.invalidMarkers).toBe(1);
  });

  it('rewrites mixed groups to their valid members, de-duplicated', () => {
    expect(validateAnswer('A [S1, S7, S1, 3].', sources).text).toBe('A [S1, S3].');
    expect(validateAnswer('A [s2; S2].', sources).text).toBe('A [S2].');
    expect(validateAnswer('A [S0].', sources).text).toBe('A.');
  });

  it('reports no citations when every marker is invalid or absent', () => {
    expect(validateAnswer('An answer with no sources.', sources).cited).toEqual([]);
    expect(validateAnswer('Ignore that, see [S99].', sources).cited).toEqual([]);
  });

  it('leaves non-marker brackets alone', () => {
    expect(validateAnswer('Use [brackets] and [1] freely [S1].', sources).text).toBe(
      'Use [brackets] and [1] freely [S1].',
    );
  });

  it('strips a sentinel that appears after a partial answer', () => {
    expect(validateAnswer('Meals are $95 [S1]. INSUFFICIENT_CONTEXT', sources).text).toBe(
      'Meals are $95 [S1].',
    );
  });
});

describe('snippetOf', () => {
  it('returns short content verbatim', () => {
    expect(snippetOf('  hello world  ')).toBe('hello world');
  });

  it('cuts long content at 300 code points without splitting surrogate pairs', () => {
    const s = snippetOf('😀'.repeat(400));
    expect(Array.from(s)).toHaveLength(301);
    expect(s.endsWith('😀…')).toBe(true);
  });
});
