import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { IncomingHttpHeaders } from 'node:http';
import os from 'node:os';
import {
  startFakeInternet,
  startInternalCanary,
  startService,
  TARGET_SITE,
  THIRD_PARTY_SITE,
} from './service_harness';

type SeenRequest = { url: string; headers: IncomingHttpHeaders };

const externalIpv4 = Object.values(os.networkInterfaces())
  .flat()
  .find((address) => address?.family === 'IPv4' && !address.internal)?.address;

let internet: Awaited<ReturnType<typeof startFakeInternet>>;
let canary: Awaited<ReturnType<typeof startInternalCanary>>;
let service: Awaited<ReturnType<typeof startService>>;
let seen: SeenRequest[] = [];

const pages: Record<string, () => string> = {
  '/plain': () => '<p>public page</p>',
  '/subresources': () => `
    <pre id="log"></pre>
    <iframe src="http://127.0.0.1:${canary.port}/"></iframe>
    <img src="http://127.0.0.1:${canary.port}/">
    <script>
      for (const host of ['127.0.0.1', 'localhost', '[::1]'])
        new WebSocket('ws://' + host + ':${canary.port}/');
      const source = "fetch('http://127.0.0.1:${canary.port}/', { mode: 'no-cors' })";
      new Worker(URL.createObjectURL(new Blob([source])));
    </script>`,
  '/webrtc': () => `
    <script>
      const server = '${externalIpv4}:${canary.port}';
      const peer = new RTCPeerConnection({ iceServers: [
        { urls: 'stun:' + server },
        { urls: 'turn:' + server + '?transport=udp', username: 'u', credential: 'c' },
        { urls: 'turn:' + server + '?transport=tcp', username: 'u', credential: 'c' },
      ] });
      peer.createDataChannel('probe');
      peer.createOffer().then((offer) => peer.setLocalDescription(offer));
    </script>`,
  '/third-party': () => `
    <img src="${THIRD_PARTY_SITE}/pixel"><img src="${TARGET_SITE}/own">`,
  '/busy-loop': () =>
    `<script>addEventListener('load', () => setTimeout(() => { for (;;); }, 0));</script>`,
};

const requestsTo = (url: string) => seen.filter((r) => r.url === url);

before(async () => {
  canary = await startInternalCanary();
  internet = await startFakeInternet((req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
    seen.push({ url: url.href, headers: req.headers });
    if (url.pathname === '/redirect-inside') {
      res.writeHead(302, { location: `http://127.0.0.1:${canary.port}/` });
      return res.end();
    }
    res.setHeader('content-type', 'text/html');
    return res.end(pages[url.pathname]?.() ?? 'ok');
  });
  service = await startService({
    PROXY_SERVER: internet.url,
    MAX_CONCURRENT_PAGES: '1',
    MAX_QUEUED_SCRAPES: '1',
  });
});

after(async () => {
  await service?.stop();
  internet?.close();
  canary?.close();
});

test('returns the fields Firecrawl reads', async () => {
  const { httpStatus, body } = await service.scrape({
    url: `${TARGET_SITE}/plain`,
  });
  assert.equal(httpStatus, 200);
  assert.equal(body.pageStatusCode, 200);
  assert.equal(body.contentType, 'text/html');
  assert.equal(body.url, `${TARGET_SITE}/plain`);
  assert.match(String(body.content), /public page/);
});

test('no page can reach an internal address over HTTP or WebSocket', async () => {
  const direct = await service.scrape({
    url: `http://127.0.0.1:${canary.port}/`,
  });
  assert.equal(direct.body.pageStatusCode, 403);
  const redirected = await service.scrape({
    url: `${TARGET_SITE}/redirect-inside`,
  });
  assert.doesNotMatch(redirected.raw, /CANARY/);
  await service.scrape({
    url: `${TARGET_SITE}/subresources`,
    wait_after_load: 1500,
  });
  assert.equal(canary.tcpConnections(), 0);
});

test(
  'WebRTC does not bypass the proxy',
  { skip: externalIpv4 ? false : 'needs a non-loopback interface' },
  async () => {
    await service.scrape({
      url: `${TARGET_SITE}/webrtc`,
      wait_after_load: 3000,
    });
    assert.equal(canary.udpPackets(), 0);
    assert.equal(canary.tcpConnections(), 0);
  },
);

test('caller credentials go to the target site only', async () => {
  seen = [];
  await service.scrape({
    url: `${TARGET_SITE}/third-party`,
    headers: {
      Accept: 'text/markdown',
      Authorization: 'Bearer example',
      Cookie: 'session=example',
      'X-Api-Key': 'example',
    },
  });
  const [own] = requestsTo(`${TARGET_SITE}/own`);
  assert.equal(own.headers.authorization, 'Bearer example');
  assert.equal(own.headers['x-api-key'], 'example');
  assert.equal(own.headers.cookie, 'session=example');
  const [thirdParty] = requestsTo(`${THIRD_PARTY_SITE}/pixel`);
  assert.equal(thirdParty.headers.accept, 'text/markdown');
  assert.equal(thirdParty.headers.authorization, undefined);
  assert.equal(thirdParty.headers['x-api-key'], undefined);
  assert.equal(thirdParty.headers.cookie, undefined);
});

test('logs carry no credentials', async () => {
  await service.scrape({
    url: `${TARGET_SITE}/plain?token=query-secret`,
    headers: { Authorization: 'Bearer header-secret' },
  });
  assert.doesNotMatch(service.logs(), /query-secret|header-secret/);
});

test('malformed bodies get a JSON 400 without internals', async () => {
  for (const body of ['{bad', '[]', '{"url":["http://8.8.8.8"]}']) {
    const { httpStatus, raw } = await service.post(body);
    assert.equal(httpStatus, 400, raw);
    assert.equal(typeof JSON.parse(raw).error, 'string');
    assert.doesNotMatch(raw, /node_modules/);
  }
});

test('a page that blocks its main thread cannot hold a slot', async () => {
  const { httpStatus } = await service.scrape(
    { url: `${TARGET_SITE}/busy-loop`, timeout: 1000, wait_after_load: 500 },
    AbortSignal.timeout(20000),
  );
  assert.equal(httpStatus, 500);
  assert.equal((await service.health()).activePages, 0);
});

test('disconnected clients free their slot and full queues answer 503', async () => {
  const slowScrape = { url: `${TARGET_SITE}/plain`, wait_after_load: 60000 };
  const client = new AbortController();
  const abandoned = [
    service.scrape(slowScrape, client.signal),
    service.scrape(slowScrape, client.signal),
  ].map((request) => request.catch(() => null));
  await waitForLoad({ activePages: 1, queuedScrapes: 1 });
  const refused = await service.scrape({ url: `${TARGET_SITE}/plain` });
  assert.equal(refused.httpStatus, 503);
  client.abort();
  await Promise.all(abandoned);
  await waitForLoad({ activePages: 0, queuedScrapes: 0 });
  const served = await service.scrape({ url: `${TARGET_SITE}/plain` });
  assert.equal(served.httpStatus, 200);
});

const waitForLoad = async (expected: {
  activePages: number;
  queuedScrapes: number;
}) => {
  const deadline = Date.now() + 15000;
  for (;;) {
    const { activePages, queuedScrapes } = await service.health();
    if (
      activePages === expected.activePages &&
      queuedScrapes === expected.queuedScrapes
    ) {
      return;
    }
    if (Date.now() > deadline) {
      assert.fail(`activePages=${activePages} queued=${queuedScrapes}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
};
