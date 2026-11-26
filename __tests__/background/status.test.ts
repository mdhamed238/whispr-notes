import { t } from '../../i18n';
import { busyNotes, noteUrl, sameContent, settledNotes, shownNote, workLine } from '../../services/background/status';

const idle = { phase: 'idle', downloadProgress: 0, partial: '', step: null } as const;

describe('workLine', () => {
  test('transcribing shows the whole percent and a determinate bar', () => {
    expect(workLine({ enhance: { phase: 'transcribing', fraction: 0.42 }, summary: null }, t)).toEqual({
      text: 'Transcribing 42%',
      progress: 0.42,
    });
  });
  test('an engine that cannot report progress gets an indeterminate bar', () => {
    expect(workLine({ enhance: { phase: 'transcribing', fraction: -1 }, summary: null }, t)).toEqual({
      text: 'Transcribing…',
      progress: null,
    });
  });
  test('fetching the speech model says so', () => {
    expect(workLine({ enhance: { phase: 'model', fraction: 0.5 }, summary: null }, t)).toEqual({
      text: 'Downloading the language model… 50%',
      progress: 0.5,
    });
  });
  test('a note whose turn has not come is waiting', () => {
    expect(workLine({ enhance: null, summary: idle }, t)).toEqual({ text: 'Waiting to transcribe…', progress: null });
  });
  test('a job that has just started is not shown as waiting', () => {
    expect(workLine({ running: 'enhance', enhance: null, summary: idle }, t).text).toBe('Transcribing…');
    expect(workLine({ running: 'summarize', enhance: null, summary: idle }, t).text).toBe('Reading your transcript…');
  });
  test('the summary phases reuse the note screen wording, with parts', () => {
    expect(workLine({ enhance: null, summary: { ...idle, phase: 'summarizing', step: { index: 2, total: 4 } } }, t).text).toBe(
      'Reading your transcript… (part 2 of 4)'
    );
    expect(workLine({ enhance: null, summary: { ...idle, phase: 'titling' } }, t).text).toBe('Writing a title…');
    expect(workLine({ enhance: null, summary: { ...idle, phase: 'merging' } }, t).text).toBe('Putting it together…');
    expect(workLine({ enhance: null, summary: { ...idle, phase: 'loading-model', downloadProgress: 0.3 } }, t)).toEqual({
      text: 'Downloading the summary model… 30%',
      progress: 0.3,
    });
    expect(workLine({ enhance: null, summary: { ...idle, phase: 'loading-model' } }, t).text).toBe('Loading the summary model…');
  });
  test('a summary being written wins over stale transcription progress', () => {
    expect(
      workLine({ enhance: { phase: 'transcribing', fraction: 1 }, summary: { ...idle, phase: 'summarizing' } }, t).text
    ).toBe('Reading your transcript…');
  });
  test('a streamed token does not change the line', () => {
    const a = workLine({ enhance: null, summary: { ...idle, phase: 'summarizing', partial: 'The' } }, t);
    const b = workLine({ enhance: null, summary: { ...idle, phase: 'summarizing', partial: 'The meeting' } }, t);
    expect(a).toEqual(b);
  });
});

test('busy notes are the union of queued notes and notes being summarized', () => {
  expect([...busyNotes(['a', 'b'], ['b', 'c'])]).toEqual(['a', 'b', 'c']);
});

test('a note that left the busy set has settled', () => {
  expect(settledNotes(new Set(['a', 'b']), new Set(['b']))).toEqual(['a']);
  expect(settledNotes(new Set(['a']), new Set(['a', 'b']))).toEqual([]);
});

test('the note shown is the running job, else one being summarized, else the first queued', () => {
  expect(shownNote({ current: { noteId: 'b', kind: 'enhance' }, noteIds: ['a', 'b'] }, ['c'])).toBe('b');
  expect(shownNote({ current: null, noteIds: [] }, ['c'])).toBe('c');
  expect(shownNote({ current: null, noteIds: ['a'] }, [])).toBe('a');
  expect(shownNote({ current: null, noteIds: [] }, [])).toBeNull();
});

test('content is the same when only a fraction of a percent moved', () => {
  const base = { title: 'N', text: 'Transcribing 42%', progress: 0.42, url: null, channelName: 'W' };
  expect(sameContent(base, { ...base, progress: 0.424 })).toBe(true);
  expect(sameContent(base, { ...base, text: 'Transcribing 43%', progress: 0.43 })).toBe(false);
  expect(sameContent(base, { ...base, progress: null })).toBe(false);
  expect(sameContent(base, { ...base, title: 'Other' })).toBe(false);
  expect(sameContent(null, base)).toBe(false);
});

test('a note link survives an unusual id', () => {
  expect(noteUrl('1732580000000')).toBe('whisprnotes://note/1732580000000');
  expect(noteUrl('a b/c')).toBe('whisprnotes://note/a%20b%2Fc');
});

describe('summaryStamp', () => {
  const { summaryStamp } = require('../../services/background/status');
  test('is unchanged by streamed text, so tokens need no second look', () => {
    expect(summaryStamp({ ...idle, phase: 'summarizing', partial: 'The' })).toBe(
      summaryStamp({ ...idle, phase: 'summarizing', partial: 'The meeting' })
    );
  });
  test('changes with the phase, the part and the download percent', () => {
    const base = { ...idle, phase: 'summarizing', step: { index: 1, total: 3 } } as const;
    expect(summaryStamp(base)).not.toBe(summaryStamp({ ...base, phase: 'merging' }));
    expect(summaryStamp(base)).not.toBe(summaryStamp({ ...base, step: { index: 2, total: 3 } }));
    expect(summaryStamp({ ...idle, phase: 'loading-model', downloadProgress: 0.1 })).not.toBe(
      summaryStamp({ ...idle, phase: 'loading-model', downloadProgress: 0.11 })
    );
    expect(summaryStamp({ ...idle, phase: 'loading-model', downloadProgress: 0.101 })).toBe(
      summaryStamp({ ...idle, phase: 'loading-model', downloadProgress: 0.104 })
    );
  });
});
