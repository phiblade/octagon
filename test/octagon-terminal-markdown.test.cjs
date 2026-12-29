const { test } = require('node:test');
const assert = require('node:assert/strict');

const markdown = import('../dist/chat/terminal/markdown.js');
const rowText = (row) => row.map((part) => part.text).join('');
const lines = (view) => view.rows.map(rowText);

test('headings and nested emphasis have color cues as well as terminal font styles', async () => {
  const { renderMarkdown } = await markdown;
  const { defaultTheme } = await import('../dist/chat/terminal/theme.js');
  const doc = renderMarkdown(
    [
      '# Release',
      '## Plan',
      '### Tests',
      '#### Four',
      '##### Five',
      '###### Six',
      '**ready** _review_ ~~outdated~~ ***both*** `x += 2`',
      '',
      'Escaped \\*text\\* &amp; &lt;ok&gt;',
      '',
      '---',
      'end',
    ].join('\n'),
    70,
  );
  const runs = doc.rows.flat();
  const word = (text) => runs.find((r) => r.text === text);
  assert.equal(word('Release').underline, true);
  assert.equal(word('Plan').bold, true);
  assert.equal(word('Tests').italic, true);
  assert.equal(word('ready').bold, true);
  assert.equal(word('review').italic, true);
  assert.equal(word('both').bold && word('both').italic, true);
  assert.equal(word('outdated').strikethrough, true);
  assert.equal(word('x += 2').bg, 'inlineBackground');
  for (const text of [
    'Release',
    'Four',
    'Five',
    'Six',
    'ready',
    'review',
    'outdated',
    'x += 2',
  ]) {
    const color = defaultTheme[word(text).color];
    assert.ok(color);
    assert.notEqual(color, defaultTheme.text);
  }
  assert.ok(lines(doc).includes('Escaped *text* & <ok>'));
  assert.ok(lines(doc).includes('─'.repeat(70)));
});

test('ordered lists keep their start, indentation, tasks, quotes, line breaks and wrapping', async () => {
  const { renderMarkdown } = await markdown;
  const doc = renderMarkdown(
    [
      '3. a long list item that wraps',
      '   - nested',
      '     - [x] done',
      '     - [ ] open',
      '4. **finish**',
      '',
      '> quoted',
      '> > nested',
      '',
      'first',
      'second',
    ].join('\n'),
    22,
  );
  assert.deepEqual(
    lines(doc).map((s) => s.trimEnd()),
    [
      '3. a long list item',
      '   that wraps',
      '   • nested',
      '     ☑ done',
      '     ☐ open',
      '4. finish',
      '',
      '│ quoted',
      '│ │ nested',
      '',
      'first',
      'second',
    ],
  );
});

test('fenced, unknown and indented code stays literal with no clickable URLs or active controls', async () => {
  const { renderMarkdown } = await markdown;
  const doc = renderMarkdown(
    [
      '```ts',
      'const msg = "**literal**";',
      '  // https://example.org/a',
      '```',
      '',
      '~~~unknown',
      '    [code](https://example.org/b)',
      '~~~',
      '',
      '    **indented**',
      '',
      'a\x1b]8;;bad\x07 &#27;[2J &#x202e; [oops](https://example.org/&#x1b;)',
      '![example](https://example.org/pixel)',
      'and <script>never()</script>',
    ].join('\n'),
    90,
  );
  assert.deepEqual(doc.urls, []);
  const printed = lines(doc).join('\n');
  assert.doesNotMatch(printed, /[\x1b\x07\u202e]/);
  assert.match(printed, /const msg = "\*\*literal\*\*"/);
  assert.match(printed, /│     \[code\]\(https:\/\/example.org\/b\)/);
  assert.match(printed, /│ \*\*indented\*\*/);
  assert.match(printed, /<script>never\(\)<\/script>/);
  assert.ok(
    doc.rows
      .flat()
      .some((run) => run.text === 'const' && run.color === 'keyword'),
  );
  assert.ok(doc.rows.flat().some((run) => run.color === 'string'));
});

test('GFM tables keep column alignment, Unicode, escaped pipes, cell styles and reference links', async () => {
  const { renderMarkdown } = await markdown;
  const { width } = await import('../dist/chat/terminal/text.js');
  const source = [
    '| Feature | Who | Count |',
    '| :--- | :---: | ---: |',
    '| **漢字** | [🌿][ref] | 4 |',
    '| a\\|b | Casey | 120 |',
    '| two<br>lines | `code` | 5 |',
    'Prose after the table.',
    '',
    '[ref]: https://example.org/42',
  ].join('\n');
  const view = renderMarkdown(source, 76);
  const rows = lines(view);
  assert.equal(rows[0], 'Feature │  Who  │ Count');
  assert.match(rows[1], /^─+┼─+┼─+$/);
  assert.equal(rows[2], '漢字    │  🌿   │     4');
  assert.equal(rows[3], 'a|b     │ Casey │   120');
  assert.ok(rows.some((s) => s.startsWith('lines ')));
  assert.ok(rows.includes('Prose after the table.'));
  assert.ok(rows.slice(0, 6).every((s) => width(s) === width(rows[0])));
  assert.ok(view.rows.flat().some((r) => r.text === '漢字' && r.bold));
  assert.deepEqual(view.urls, ['https://example.org/42']);
  const extra = renderMarkdown('a|b\n--|--\n1|2|extra', 60);
  assert.ok(lines(extra).join('').includes('extra'));
});

test('wide tables adapt to the pane without dropping links or splitting graphemes', async () => {
  const { renderMarkdown } = await markdown;
  const { lineWidth } = await import('../dist/chat/terminal/rich-text.js');
  const source = [
    'Feature | Owner | Progress | Next step',
    '---|:---:|---:|---',
    '[**engine #238**](https://example.org/238) | Archie | 12 / 16 | Add tests and update the docs.',
    'Docs 🌿 | Luis | 5 / 5 | **Done**',
  ].join('\n');
  const wide = renderMarkdown(source, 100);
  assert.match(lines(wide)[1], /┼/);
  const narrow = renderMarkdown(source, 34);
  assert.match(lines(narrow)[0], /^Feature +│ engine #238/);
  assert.equal(lines(narrow).filter((s) => s.startsWith('Owner')).length, 2);
  for (const size of [34, 41, 48, 60, 100]) {
    const view = renderMarkdown(source, size);
    assert.ok(view.rows.every((row) => lineWidth(row) <= size));
    assert.deepEqual(view.urls, ['https://example.org/238']);
    const linked = view.rows.flat().filter((part) => part.url);
    assert.equal(rowText(linked), 'engine #238');
    assert.ok(linked.every((part) => part.bold && part.underline));
    assert.match(lines(view).join(''), /🌿/);
  }
  assert.deepEqual(renderMarkdown('```md\n' + source + '\n```', 100), wide);
  const sample = '漢字😊🛠️ 𝅘𝅥'.repeat(20);
  const rows = renderMarkdown(sample, 17).rows;
  assert.ok(rows.every((row) => lineWidth(row) <= 17));
  assert.equal(rows.map(rowText).join(''), sample);
});

test('oversized sparse tables fall back to readable source without losing the end of the message', async () => {
  const { renderMarkdown } = await markdown;
  const source = [
    '| Name '.repeat(80) + '|',
    '| --- '.repeat(80) + '|',
    ...Array(240).fill('| entry |'),
    'Final note',
  ].join('\n');
  const rendered = lines(renderMarkdown(source, 60));
  assert.ok(rendered.length < 300);
  assert.equal(rendered.at(-1), 'Final note');
});
