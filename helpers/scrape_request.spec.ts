import { test } from 'node:test';
import assert from 'node:assert/strict';
import { InvalidScrapeRequestError, parseScrapeRequest } from './scrape_request';

const MAX_MS = 60000;
const parse = (body: unknown) => parseScrapeRequest(body, MAX_MS);

test('accepts the body Firecrawl sends', () => {
  assert.deepEqual(
    parse({
      url: 'https://example.com/',
      wait_after_load: 0,
      timeout: 29874.25,
      headers: { Accept: 'text/markdown' },
      skip_tls_verification: true,
    }),
    {
      url: 'https://example.com/',
      waitAfterLoadMs: 0,
      timeoutMs: 29874.25,
      headers: { Accept: 'text/markdown' },
      checkSelector: undefined,
      skipTlsVerification: true,
    },
  );
});

test('fills defaults and ignores unknown fields', () => {
  assert.deepEqual(parse({ url: 'https://example.com/', added_later: 1 }), {
    url: 'https://example.com/',
    waitAfterLoadMs: 0,
    timeoutMs: 15000,
    headers: {},
    checkSelector: undefined,
    skipTlsVerification: false,
  });
});

test('caps waits and turns an unlimited timeout into the maximum', () => {
  const url = 'https://example.com/';
  assert.equal(parse({ url, timeout: 0 }).timeoutMs, MAX_MS);
  assert.equal(parse({ url, timeout: 1e12 }).timeoutMs, MAX_MS);
  assert.equal(parse({ url, wait_after_load: 1e12 }).waitAfterLoadMs, MAX_MS);
});

test('rejects malformed input', () => {
  const url = 'https://example.com/';
  for (const body of [
    undefined,
    null,
    [],
    'text',
    {},
    { url: '' },
    { url: 'not a url' },
    { url: ['https://example.com/'] },
    { url, timeout: '5000' },
    { url, timeout: -1 },
    { url, wait_after_load: {} },
    { url, headers: [] },
    { url, headers: { 'user-agent': 5 } },
    { url, headers: { 'x-a': 'b\r\nx-injected: c' } },
    { url, headers: { 'bad name': 'b' } },
    { url, check_selector: {} },
    { url, skip_tls_verification: 'yes' },
  ]) {
    assert.throws(
      () => parse(body),
      InvalidScrapeRequestError,
      JSON.stringify(body),
    );
  }
});
