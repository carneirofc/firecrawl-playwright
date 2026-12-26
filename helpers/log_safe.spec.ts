import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loggableError, loggableUrl } from './log_safe';

test('loggableUrl drops credentials, query and fragment', () => {
  assert.equal(
    loggableUrl('https://user:hunter@example.com:8443/a?token=abc#frag'),
    'https://example.com:8443/a?…',
  );
  assert.equal(loggableUrl('https://example.com/a\nforged'), 'https://example.com/aforged');
  assert.equal(loggableUrl('nope'), '(invalid URL)');
});

test('loggableError keeps one line and cleans the URLs in it', () => {
  assert.equal(
    loggableError(
      new Error('net::ERR_FAILED at https://example.com/a?token=abc\nCall log:'),
    ),
    'Error: net::ERR_FAILED at https://example.com/a?…',
  );
});
