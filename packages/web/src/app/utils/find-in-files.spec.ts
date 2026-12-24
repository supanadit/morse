import {
  compilePreviewRegExp,
  findPreviewRanges,
  formatSearchSummary,
  injectMarksIntoHighlightedHtml,
  splitLineSegments,
} from './find-in-files';

describe('find-in-files utils', () => {
  it('splits plain text lines into highlighted and unmatched segments', () => {
    expect(
      splitLineSegments('const foo = foo + 1;', [
        { start: 6, end: 9 },
        { start: 12, end: 15 },
      ]),
    ).toEqual([
      { text: 'const ', hit: false },
      { text: 'foo', hit: true },
      { text: ' = ', hit: false },
      { text: 'foo', hit: true },
      { text: ' + 1;', hit: false },
    ]);
  });

  it('injects mark tags safely across highlight.js span boundaries and entities', () => {
    const html = '<span class="hljs-string">&quot;UTF-8&quot;</span>';
    const out = injectMarksIntoHighlightedHtml(html, [{ start: 2, end: 5 }]);
    expect(out).toBe(
      '<span class="hljs-string">&quot;U<mark class="fif-match">TF-</mark>8&quot;</span>',
    );

    const crossSpan = '<span class="a">fo</span><span class="b">ob</span>ar';
    expect(injectMarksIntoHighlightedHtml(crossSpan, [{ start: 1, end: 3 }])).toBe(
      '<span class="a">f<mark class="fif-match">o</mark></span><span class="b"><mark class="fif-match">o</mark>b</span>ar',
    );
  });

  it('compiles preview matchers honoring case, wholeWord, and regex', () => {
    const whole = compilePreviewRegExp('foo', {
      matchCase: true,
      wholeWord: true,
      regex: false,
    });
    expect(findPreviewRanges('foo foobar FOO foo', whole)).toEqual([
      { start: 0, end: 3 },
      { start: 15, end: 18 },
    ]);

    expect(
      compilePreviewRegExp('[bad', {
        matchCase: false,
        wholeWord: false,
        regex: true,
      }),
    ).toBeUndefined();
  });

  it('formats OpenIDEA-style match summaries', () => {
    expect(
      formatSearchSummary({ totalMatches: 1, matchedFiles: 1, truncated: false }),
    ).toBe('1 match in 1 file');
    expect(
      formatSearchSummary({ totalMatches: 500, matchedFiles: 16, truncated: true }),
    ).toBe('500+ matches in 16+ files');
  });
});
