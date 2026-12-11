import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractCode } from '../src/email-code.js';
import { redact } from '../src/log.js';
import { cmidFrom, decodeEntities } from '../src/moodle.js';

test('extractCode prefers the number next to "code"', () => {
  assert.equal(extractCode('Hi 2026 student, your verification code is 483920. Valid 10 min.'), '483920');
  assert.equal(extractCode('Use 771122 to sign in'), '771122');
  assert.equal(extractCode('nothing here'), null);
});
test('redact hides secrets', () => {
  assert.deepEqual(redact({ password: 'x', nested: { code: '1', ok: 'sesskey=abc&y=1' } }), { password: '***', nested: { code: '***', ok: 'sesskey=***&y=1' } });
});
test('cmidFrom', () => {
  assert.equal(cmidFrom('https://e-learning.msa.edu.eg/mod/assign/view.php?id=55'), 55);
  assert.equal(cmidFrom('55'), 55);
});
test('decodeEntities handles double encoding', () => {
  assert.equal(decodeEntities('Thesis &amp;amp; Presentation'), 'Thesis & Presentation');
  assert.equal(decodeEntities('A &#39;b&#39; &lt;c&gt;'), "A 'b' <c>");
});
