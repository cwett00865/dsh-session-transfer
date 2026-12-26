import test from 'node:test';
import assert from 'node:assert/strict';
import {
  safeRelativePath, validateArchiveRelPath, isInsideDir,
  collectAttachmentRefs, rewriteAttachments, rewriteSessionIds,
  normalizeEventSeqs, isExcludedDirName, mapLimit, safeFileStem,
} from '../lib/core.js';

test('safeRelativePath normalizes safe paths and blocks traversal/absolute paths', () => {
  assert.equal(safeRelativePath('./src/a.txt'), 'src/a.txt');
  assert.equal(safeRelativePath('docs\\sub\\b.md'), 'docs/sub/b.md');
  assert.throws(() => safeRelativePath('../outside.txt'));
  assert.throws(() => safeRelativePath('a/../../outside.txt'));
  assert.throws(() => safeRelativePath('/etc/passwd'));
  assert.throws(() => safeRelativePath('C:\\Windows\\win.ini'));
  assert.throws(() => safeRelativePath('//server/share'));
  assert.throws(() => safeRelativePath(''));
  assert.equal(validateArchiveRelPath('a//b/./c.txt'), 'a/b/c.txt');
  assert.throws(() => validateArchiveRelPath('a/../b'));
  assert.throws(() => validateArchiveRelPath('D:/evil'));
});

test('isInsideDir only accepts candidates within root', () => {
  assert.equal(isInsideDir('C:\\root', 'C:\\root\\a\\b.txt'), true);
  assert.equal(isInsideDir('C:\\root', 'C:\\root'), true);
  assert.equal(isInsideDir('C:\\root', 'C:\\root2\\x'), false);
  assert.equal(isInsideDir('C:\\root', 'C:\\root\\..\\evil'), false);
});

test('collectAttachmentRefs and rewriteAttachments map image & file blocks without touching siblings', () => {
  const img = { attachmentId: 'img-1', mediaType: 'image/png', bytes: 10, width: 1, height: 1 };
  const file = { attachmentId: 'file-1', name: 'a.txt', bytes: 5 };
  const events = [
    { type: 'user/message', data: { content: [
      { type: 'text', text: 'look' },
      { type: 'image', attachment: img, offloaded: true },
      { type: 'file', attachment: file },
    ] } },
  ];
  const refs = collectAttachmentRefs(events);
  assert.equal(refs.size, 2);
  assert.equal(refs.get('img-1').kind, 'image');
  assert.equal(refs.get('file-1').kind, 'file');

  const newImg = { attachmentId: 'img-NEW', mediaType: 'image/png', bytes: 10 };
  const newFile = { attachmentId: 'file-NEW', name: 'a.txt', bytes: 5 };
  const out = rewriteAttachments(events, new Map([['img-1', newImg], ['file-1', newFile]]));
  assert.equal(out[0].data.content[1].attachment.attachmentId, 'img-NEW');
  assert.equal(out[0].data.content[1].offloaded, true, 'sibling offloaded flag preserved');
  assert.equal(out[0].data.content[2].attachment.attachmentId, 'file-NEW');
});

test('rewriteSessionIds replaces exact session id strings only (not substrings)', () => {
  const m = new Map([['sess-123', 'new-456']]);
  const out = rewriteSessionIds({ a: 'sess-123', b: 'prefix sess-123 suffix', c: ['sess-123'] }, m);
  assert.equal(out.a, 'new-456');
  assert.equal(out.b, 'prefix sess-123 suffix');
  assert.equal(out.c[0], 'new-456');
});

test('normalizeEventSeqs remaps non-contiguous seq and surface references', () => {
  const input = [
    { type: 'turn/start', seq: 10, data: {} },
    { type: 'user/message', seq: 20, data: {}, surfaceOp: 'append', sourceEventSeqs: [10] },
  ];
  const out = normalizeEventSeqs(input);
  assert.deepEqual(out.map((e) => e.seq), [0, 1]);
  assert.deepEqual(out[1].sourceEventSeqs, [0]);
});

test('isExcludedDirName excludes vcs/dependencies .git but not .github', () => {
  assert.equal(isExcludedDirName('node_modules'), true);
  assert.equal(isExcludedDirName('.git'), true);
  assert.equal(isExcludedDirName('.github'), false); // CI workflows must be preserved
  assert.equal(isExcludedDirName('src'), false);
  assert.ok(safeFileStem('a/b:c*?').length > 0);
});

test('mapLimit preserves order with bounded concurrency', async () => {
  const items = [1, 2, 3, 4, 5, 6];
  const res = await mapLimit(items, 2, async (x) => {
    await new Promise((r) => setTimeout(r, 10));
    return x * 2;
  });
  assert.deepEqual(res, [2, 4, 6, 8, 10, 12]);
});
