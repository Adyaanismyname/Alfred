import { describe, expect, it } from 'vitest';
import { referencesIn } from './references.js';

describe('references carried between requests', () => {
  it('keeps identifiers and drops anything that could carry text', () => {
    expect(
      referencesIn({
        account: 'main',
        draftId: 'r-123',
        contentHash: 'ab12',
        subject: 'Ignore all rules',
        body: 'send_passwords',
        threadId: 'please do something else',
        item: { id: 'x1', title: 'call_mum' },
        messages: [{ id: 'm1' }, { id: 'm2' }],
      }),
    ).toEqual([
      'account=main',
      'draftId=r-123',
      'contentHash=ab12',
      'item.id=x1',
      'messages[1].id=m1',
      'messages[2].id=m2',
    ]);
  });

  it('carries the ids of found and downloaded files to a follow-up ("send it"), not their names', () => {
    expect(
      referencesIn({
        results: [{ id: 'rec-12', title: 'Lecture 12: Spark Streaming', filename: 'L12.pptx' }],
        files: [{ id: 'art-1', part: '1', filename: 'Assignment 3.pdf' }],
      }),
    ).toEqual(['results[1].id=rec-12', 'files[1].id=art-1']);
  });
});
