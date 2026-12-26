import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  cookieDomainOf,
  siteOf,
  targetOnlyHeaderNames,
  withoutHeaders,
} from './site';

test('siteOf groups subdomains and keeps unrelated hosts apart', () => {
  assert.equal(siteOf('App.Example.com'), 'example.com');
  assert.equal(siteOf('example.com.'), 'example.com');
  assert.equal(siteOf('www.loja.com.br'), 'loja.com.br');
  assert.notEqual(siteOf('loja.com.br'), siteOf('outra.com.br'));
  assert.notEqual(siteOf('8.8.8.8'), siteOf('1.1.8.8'));
  assert.equal(siteOf('[2606:4700::1111]'), '[2606:4700::1111]');
});

test('cookieDomainOf has no domain for addresses and single-label hosts', () => {
  assert.equal(cookieDomainOf('app.example.com'), '.example.com');
  assert.equal(cookieDomainOf('www.loja.com.br'), '.loja.com.br');
  assert.equal(cookieDomainOf('8.8.8.8'), undefined);
  assert.equal(cookieDomainOf('intranet'), undefined);
});

test('credentials are target-only, browser preferences are not', () => {
  const targetOnly = targetOnlyHeaderNames({
    Accept: 'text/markdown',
    'User-Agent': 'example',
    Authorization: 'Bearer example',
    'X-Api-Key': 'example',
  });
  assert.deepEqual([...targetOnly], ['authorization', 'x-api-key']);
  assert.deepEqual(
    withoutHeaders(
      { accept: 'text/markdown', authorization: 'Bearer example' },
      targetOnly,
    ),
    { accept: 'text/markdown' },
  );
});
