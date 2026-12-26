import express, { NextFunction, Request, Response } from 'express';
import {
  chromium,
  Browser,
  BrowserContext,
  Route,
  Request as PlaywrightRequest,
  Page,
} from 'patchright';
import dotenv from 'dotenv';
import { getError } from './helpers/get_error';
import { Server } from 'proxy-chain';
import { isInternalHost, ssrfPrepareRequest } from './helpers/ssrf';
import {
  Egress,
  EgressPool,
  parseEgressConfig,
  startHealthChecks,
} from './helpers/egress';
import { HostPacer } from './helpers/pacer';
import { loggableError, loggableUrl } from './helpers/log_safe';
import {
  InvalidScrapeRequestError,
  parseScrapeRequest,
  ScrapeRequest,
} from './helpers/scrape_request';
import { QueueFullError, Semaphore } from './helpers/semaphore';
import {
  cookieDomainOf,
  siteOf,
  targetOnlyHeaderNames,
  withoutHeaders,
} from './helpers/site';

dotenv.config();

const app = express();
const port = process.env.PORT || 3003;

app.disable('x-powered-by');
app.use(express.json());

const BLOCK_MEDIA =
  (process.env.BLOCK_MEDIA || 'False').toUpperCase() === 'TRUE';
const MAX_CONCURRENT_PAGES = Math.max(
  1,
  Number.parseInt(process.env.MAX_CONCURRENT_PAGES ?? '10', 10) || 10,
);
const ALLOW_LOCAL_WEBHOOKS =
  (process.env.ALLOW_LOCAL_WEBHOOKS || 'False').toUpperCase() === 'TRUE';

const envInt = (name: string, fallback: number): number => {
  const v = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(v) && v >= 0 ? v : fallback;
};

// Fingerprint. Headed Chrome (under Xvfb in the image) through patchright:
// no HeadlessChrome brand in the UA or client hints, no navigator.webdriver,
// no CDP Runtime.enable leak, and the UA, client hints and TLS stack all
// come from the same real browser instead of a random UA string pasted on
// top of Chromium.
const HEADLESS = (process.env.HEADLESS || 'False').toUpperCase() === 'TRUE';
const BROWSER_CHANNEL = process.env.BROWSER_CHANNEL || 'chrome';
const WINDOW_WIDTH = envInt('WINDOW_WIDTH', 1920);
const WINDOW_HEIGHT = envInt('WINDOW_HEIGHT', 1080);
// Unset by default: Chrome then derives navigator.languages and
// Accept-Language from LANG ("en-US,en;q=0.9"), like a real install. An
// explicit locale makes Playwright send the bare tag ("en-US"), which no
// real browser does.
const DEFAULT_LOCALE = process.env.DEFAULT_LOCALE || undefined;
const DEFAULT_TIMEZONE = process.env.DEFAULT_TIMEZONE || undefined;

// Egress: PROXY_SERVERS (a JSON list of exits, rotated per scrape) or the
// upstream single PROXY_SERVER. When any exit is configured, scrapes never
// leave directly: with every exit down they fail instead.
const egressPool = new EgressPool(parseEgressConfig(process.env));
const EGRESS_HEALTH_INTERVAL_MS = envInt('EGRESS_HEALTH_INTERVAL_MS', 15000);

// Pacing: minimum gap between navigations to the same host.
const HOST_MAX_WAIT_MS = envInt('HOST_MAX_WAIT_MS', 10000);
const hostPacer = new HostPacer({
  minIntervalMs: envInt('HOST_MIN_INTERVAL_MS', 0),
  jitterMs: envInt('HOST_JITTER_MS', 0),
  maxWaitMs: HOST_MAX_WAIT_MS,
});

const MAX_QUEUED_SCRAPES = envInt('MAX_QUEUED_SCRAPES', 100);
const MAX_SCRAPE_DURATION_MS = envInt('MAX_SCRAPE_DURATION_MS', 0) || 300000;
const CONTENT_READ_GRACE_MS = 5000;
const CONTEXT_CLOSE_LIMIT_MS = 10000;
const BROWSER_SANDBOX =
  (process.env.BROWSER_SANDBOX || 'False').toUpperCase() === 'TRUE';

class NoEgressError extends Error {
  constructor() {
    super('No healthy egress proxy; refusing to connect directly');
    this.name = 'NoEgressError';
  }
}

class ScrapeDeadlineError extends Error {
  constructor() {
    super('Scrape exceeded its time limit');
    this.name = 'ScrapeDeadlineError';
  }
}

class ClientDisconnectedError extends Error {
  constructor() {
    super('Client disconnected before the scrape finished');
    this.name = 'ClientDisconnectedError';
  }
}

class InsecureConnectionError extends Error {
  constructor(
    public readonly blockedUrl: string,
    reason: string,
  ) {
    super(`Blocked insecure target URL "${blockedUrl}": ${reason}`);
    this.name = 'InsecureConnectionError';
  }
}

const assertSafeTargetUrl = async (urlString: string): Promise<void> => {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(urlString);
  } catch {
    throw new InsecureConnectionError(urlString, 'URL is invalid');
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new InsecureConnectionError(
      urlString,
      `unsupported protocol "${parsedUrl.protocol}"`,
    );
  }
  if (!ALLOW_LOCAL_WEBHOOKS && (await isInternalHost(parsedUrl.hostname))) {
    throw new InsecureConnectionError(
      urlString,
      'resolves to a private/internal address',
    );
  }
};

const startSSRFProxy = async (upstreamProxyUrl?: string): Promise<number> => {
  const server = new Server({
    port: 0,
    host: '127.0.0.1',
    prepareRequestFunction: ssrfPrepareRequest({
      allowLocal: ALLOW_LOCAL_WEBHOOKS,
      upstreamProxyUrl,
    }),
  });
  await server.listen();
  return server.port;
};

// The direct SSRF proxy, used only when no egress is configured.
let directProxyPort: number | null = null;

/** The exit for one scrape; throws NoEgressError when every exit is down. */
const pickEgress = (
  forHealthCheck = false,
): { port: number; egress: Egress | null } => {
  if (egressPool.size === 0) return { port: directProxyPort!, egress: null };
  // The health check opens a context but never navigates, and must not fail
  // (and get Chrome restarted by the liveness probe) just because the VPN is
  // down; the egress state is reported in its body instead.
  if (forHealthCheck) {
    const first = egressPool.exits[0];
    return { port: first.localPort!, egress: first };
  }
  const egress = egressPool.pick();
  if (!egress || egress.localPort === undefined) throw new NoEgressError();
  return { port: egress.localPort, egress };
};

type ContextSecurityState = {
  blockedNavigationRequestUrl: string | null;
};
const pageSemaphore = new Semaphore(MAX_CONCURRENT_PAGES, MAX_QUEUED_SCRAPES);

const AD_SERVING_DOMAINS = [
  'doubleclick.net',
  'adservice.google.com',
  'googlesyndication.com',
  'googletagservices.com',
  'googletagmanager.com',
  'google-analytics.com',
  'adsystem.com',
  'adservice.com',
  'adnxs.com',
  'ads-twitter.com',
  'facebook.net',
  'fbcdn.net',
  'amazon-adsystem.com',
];

let browser: Browser;

const initializeBrowser = async () => {
  // Keep the flag list short: every unusual switch is something a
  // fingerprinting script can notice (--disable-gpu, for one, removes WebGL
  // entirely). BROWSER_SANDBOX is off by default: no user namespaces in the pod. /dev/shm is 64 MiB
  // in a pod, hence --disable-dev-shm-usage. There is no GPU: without
  // --enable-unsafe-swiftshader Chrome refuses software WebGL, and a browser
  // with no WebGL at all stands out more than one rendering it in software.
  browser = await chromium.launch({
    channel: BROWSER_CHANNEL,
    headless: HEADLESS,
    chromiumSandbox: BROWSER_SANDBOX,
    args: [
      '--webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--disable-dev-shm-usage',
      '--no-first-run',
      '--enable-unsafe-swiftshader',
      `--window-size=${WINDOW_WIDTH},${WINDOW_HEIGHT}`,
    ],
  });
};

type ContextRequest = Pick<
  ScrapeRequest,
  'url' | 'headers' | 'skipTlsVerification'
>;

const headerValue = (
  headers: Record<string, string>,
  wanted: string,
): string | undefined =>
  Object.entries(headers).find(([name]) => name.toLowerCase() === wanted)?.[1];

const createContext = async (
  request: ContextRequest | null,
): Promise<{
  context: BrowserContext;
  securityState: ContextSecurityState;
  egress: Egress | null;
}> => {
  const securityState: ContextSecurityState = {
    blockedNavigationRequestUrl: null,
  };
  const { port, egress } = pickEgress(request === null);
  const userAgentOverride = headerValue(request?.headers ?? {}, 'user-agent');
  const targetOnlyHeaders = targetOnlyHeaderNames(request?.headers ?? {});
  const targetSite = request && siteOf(new URL(request.url).hostname);

  const contextOptions: any = {
    // Headed: the page gets the real window size. Headless has no window,
    // so give it the same size explicitly.
    viewport: HEADLESS ? { width: WINDOW_WIDTH, height: WINDOW_HEIGHT } : null,
    // The browser's own UA unless the caller sets one: a made-up UA that
    // disagrees with the client hints and TLS is worse than none.
    ...(userAgentOverride && { userAgent: userAgentOverride }),
    ...((egress?.locale ?? DEFAULT_LOCALE) && {
      locale: egress?.locale ?? DEFAULT_LOCALE,
    }),
    ...((egress?.timezone ?? DEFAULT_TIMEZONE) && {
      timezoneId: egress?.timezone ?? DEFAULT_TIMEZONE,
    }),
    ignoreHTTPSErrors: request?.skipTlsVerification ?? false,
    serviceWorkers: 'block',
  };

  contextOptions.proxy = {
    server: `http://127.0.0.1:${port}`,
  };

  const newContext = await browser.newContext(contextOptions);

  if (BLOCK_MEDIA) {
    await newContext.route(
      '**/*.{png,jpg,jpeg,gif,svg,mp3,mp4,avi,flac,ogg,wav,webm}',
      async (route: Route, request: PlaywrightRequest) => {
        await route.abort();
      },
    );
  }

  // Intercept all requests to avoid loading ads
  await newContext.route(
    '**/*',
    async (route: Route, pageRequest: PlaywrightRequest) => {
      const requestUrlString = pageRequest.url();
      try {
        await assertSafeTargetUrl(requestUrlString);
      } catch (error) {
        if (error instanceof InsecureConnectionError) {
          if (pageRequest.isNavigationRequest()) {
            securityState.blockedNavigationRequestUrl = requestUrlString;
          }
          console.warn(`Blocked request: ${loggableUrl(requestUrlString)}`);
          return route.abort('blockedbyclient');
        }
        throw error;
      }

      const hostname = new URL(requestUrlString).hostname.toLowerCase();

      if (AD_SERVING_DOMAINS.some((domain) => hostname.includes(domain))) {
        console.log(hostname);
        return route.abort();
      }
      if (targetOnlyHeaders.size > 0 && siteOf(hostname) !== targetSite) {
        return route.continue({
          headers: withoutHeaders(pageRequest.headers(), targetOnlyHeaders),
        });
      }
      return route.continue();
    },
  );

  return { context: newContext, securityState, egress };
};

const shutdownBrowser = async () => {
  if (browser) {
    await browser.close();
  }
};

const closeContext = async (context: BrowserContext): Promise<void> => {
  let limit: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      context.close(),
      new Promise((_, reject) => {
        limit = setTimeout(
          () => reject(new Error('Browser context did not close in time')),
          CONTEXT_CLOSE_LIMIT_MS,
        );
      }),
    ]);
  } catch (error) {
    console.error('Failed to close browser context:', loggableError(error));
  } finally {
    clearTimeout(limit);
  }
};

const scrapeDeadlineMs = (request: ScrapeRequest): number =>
  Math.min(
    MAX_SCRAPE_DURATION_MS,
    (hostPacer.enabled ? HOST_MAX_WAIT_MS : 0) +
      request.timeoutMs * (request.checkSelector ? 2 : 1) +
      request.waitAfterLoadMs +
      CONTENT_READ_GRACE_MS,
  );

const untilAbortedOrLate = async <T>(
  work: Promise<T>,
  signal: AbortSignal,
  limitMs: number,
): Promise<T> => {
  let stop = () => {};
  const interruption = new Promise<never>((_, reject) => {
    const onAbort = () => reject(signal.reason);
    const timer = setTimeout(() => reject(new ScrapeDeadlineError()), limitMs);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    stop = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    };
  });
  try {
    return await Promise.race([work, interruption]);
  } finally {
    stop();
  }
};

const scrapePage = async (
  page: Page,
  url: string,
  waitUntil: 'load' | 'networkidle',
  waitAfterLoad: number,
  timeout: number,
  checkSelector: string | undefined,
  securityState: ContextSecurityState,
) => {
  const waited = await hostPacer.wait(new URL(url).hostname);
  console.log(
    `Navigating to ${loggableUrl(url)} with waitUntil: ${waitUntil} and timeout: ${timeout}ms` +
      (waited > 0 ? ` (paced ${waited}ms)` : ''),
  );
  let response;
  try {
    response = await page.goto(url, { waitUntil, timeout });
  } catch (error) {
    if (securityState.blockedNavigationRequestUrl) {
      throw new InsecureConnectionError(
        securityState.blockedNavigationRequestUrl,
        'navigation to private/internal resource is not allowed',
      );
    }
    throw error;
  }

  if (waitAfterLoad > 0) {
    await page.waitForTimeout(waitAfterLoad);
  }

  if (checkSelector) {
    try {
      await page.waitForSelector(checkSelector, { timeout });
    } catch (error) {
      throw new Error('Required selector not found');
    }
  }

  let headers = null,
    content = await page.content(),
    landedUrl = page.url();
  let ct: string | undefined = undefined;
  if (response) {
    headers = await response.allHeaders();
    ct = Object.entries(headers).find(
      ([key]) => key.toLowerCase() === 'content-type',
    )?.[1];
    if (
      ct &&
      (ct.toLowerCase().includes('application/json') ||
        ct.toLowerCase().includes('text/plain'))
    ) {
      content = (await response.body()).toString('utf8'); // TODO: determine real encoding
      landedUrl = response.url();
    }
  }

  return {
    content,
    // Where the returned content came from: page.url() for rendered HTML
    // (covers HTTP 3xx and client-side redirects), response.url() for raw
    // JSON/text bodies, which come from the page.goto response.
    url: landedUrl,
    status: response ? response.status() : null,
    headers,
    contentType: ct,
  };
};

app.get('/health', async (req: Request, res: Response) => {
  let testContext: BrowserContext | null = null;
  try {
    if (!browser) {
      await initializeBrowser();
    }

    ({ context: testContext } = await createContext(null));
    await testContext.newPage();

    res.status(200).json({
      status: 'healthy',
      maxConcurrentPages: MAX_CONCURRENT_PAGES,
      activePages: MAX_CONCURRENT_PAGES - pageSemaphore.getAvailablePermits(),
      queuedScrapes: pageSemaphore.getQueueLength(),
      headless: HEADLESS,
      egress: egressPool.size === 0 ? 'direct' : egressPool.status(),
    });
  } catch (error) {
    console.error('Health check failed:', error);
    res.status(503).json({
      status: 'unhealthy',
      error: 'Browser is unavailable',
    });
  } finally {
    if (testContext) await closeContext(testContext);
  }
});

const seedCookies = async (
  context: BrowserContext,
  url: string,
  cookieHeader: string,
): Promise<void> => {
  const domain = cookieDomainOf(new URL(url).hostname);
  const scope = domain ? { domain, path: '/' } : { url };
  const cookies = cookieHeader
    .split(';')
    .map((pair) => pair.trim())
    .filter((pair) => pair.includes('='))
    .map((pair) => {
      const separator = pair.indexOf('=');
      return {
        name: pair.slice(0, separator).trim(),
        value: pair.slice(separator + 1).trim(),
        ...scope,
      };
    });
  if (cookies.length === 0) return;
  try {
    await context.addCookies(cookies);
  } catch {
    console.warn('Failed to seed cookies from the Cookie header');
  }
};

const openPage = async (
  context: BrowserContext,
  { url, headers }: ScrapeRequest,
): Promise<Page> => {
  const page = await context.newPage();
  const cookieHeader = headerValue(headers, 'cookie');
  if (cookieHeader) await seedCookies(context, url, cookieHeader);
  const extraHeaders = Object.fromEntries(
    Object.entries(headers).filter(
      ([name]) => !['user-agent', 'cookie'].includes(name.toLowerCase()),
    ),
  );
  if (Object.keys(extraHeaders).length > 0) {
    await page.setExtraHTTPHeaders(extraHeaders);
  }
  return page;
};

const scrape = async (request: ScrapeRequest, signal: AbortSignal) => {
  const { context, securityState, egress } = await createContext(request);
  if (egress) console.log(`Egress: ${egress.name}`);
  try {
    return await untilAbortedOrLate(
      openPage(context, request).then((page) =>
        scrapePage(
          page,
          request.url,
          'load',
          request.waitAfterLoadMs,
          request.timeoutMs,
          request.checkSelector,
          securityState,
        ),
      ),
      signal,
      scrapeDeadlineMs(request),
    );
  } finally {
    await closeContext(context);
  }
};

const logScrapeRequest = (request: ScrapeRequest) => {
  const headerNames = Object.keys(request.headers).join(', ') || 'None';
  console.log(
    `Scrape request: ${loggableUrl(request.url)} ` +
      `wait_after_load=${request.waitAfterLoadMs} ` +
      `timeout=${request.timeoutMs} headers=[${headerNames}] ` +
      `check_selector=${JSON.stringify(request.checkSelector ?? null)} ` +
      `skip_tls_verification=${request.skipTlsVerification}`,
  );
};

const sendScrapeError = (res: Response, error: unknown) => {
  if (error instanceof InsecureConnectionError) {
    return res.json({
      content: '',
      pageStatusCode: 403,
      pageError: error.message,
    });
  }
  console.error('Scrape error:', loggableError(error));
  if (error instanceof ClientDisconnectedError) return;
  if (error instanceof NoEgressError || error instanceof QueueFullError) {
    return res.status(503).json({ error: error.message });
  }
  return res
    .status(500)
    .json({ error: 'An error occurred while fetching the page.' });
};

app.post('/scrape', async (req: Request, res: Response) => {
  const disconnection = new AbortController();
  res.once('close', () => {
    if (!res.writableFinished) {
      disconnection.abort(new ClientDisconnectedError());
    }
  });

  let request: ScrapeRequest;
  try {
    request = parseScrapeRequest(req.body, MAX_SCRAPE_DURATION_MS);
  } catch (error) {
    if (!(error instanceof InvalidScrapeRequestError)) throw error;
    return res.status(400).json({ error: error.message });
  }
  logScrapeRequest(request);

  try {
    await assertSafeTargetUrl(request.url);
    if (!browser) await initializeBrowser();
    await pageSemaphore.acquire(disconnection.signal);
  } catch (error) {
    return sendScrapeError(res, error);
  }

  try {
    const result = await scrape(request, disconnection.signal);
    const pageError =
      result.status !== 200 ? getError(result.status) : undefined;

    if (!pageError) {
      console.log(`✅ Scrape successful!`);
    } else {
      console.log(
        `🚨 Scrape failed with status code: ${result.status} ${pageError}`,
      );
    }

    res.json({
      content: result.content,
      pageStatusCode: result.status,
      contentType: result.contentType,
      url: result.url,
      ...(pageError && { pageError }),
    });
  } catch (error) {
    sendScrapeError(res, error);
  } finally {
    pageSemaphore.release();
  }
});

const isClientError = (error: unknown): error is { status: number } => {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' && status >= 400 && status < 500;
};

app.use(
  (error: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(error);
    if (isClientError(error)) {
      return res.status(error.status).json({ error: 'Invalid request body' });
    }
    console.error('Unhandled error:', loggableError(error));
    return res.status(500).json({ error: 'Internal server error' });
  },
);

const start = async () => {
  if (egressPool.size === 0) {
    directProxyPort = await startSSRFProxy();
    console.warn(
      '⚠️ WARNING: No proxy server provided. Your IP address may be blocked.',
    );
  } else {
    for (const exit of egressPool.exits) {
      exit.localPort = await startSSRFProxy(exit.url);
    }
    startHealthChecks(egressPool, EGRESS_HEALTH_INTERVAL_MS);
    console.log(
      `Egress rotation over ${egressPool.size} exit(s): ` +
        egressPool.exits.map((e) => e.name).join(', '),
    );
  }
  console.log(
    `Browser: channel=${BROWSER_CHANNEL} headless=${HEADLESS} ` +
      `window=${WINDOW_WIDTH}x${WINDOW_HEIGHT}; host pacing ` +
      (hostPacer.enabled ? 'on' : 'off'),
  );
  await initializeBrowser();
  app.listen(port, () => {
    console.log(`Server is running on port ${port}`);
  });
};
start().catch((error) => {
  console.error('Failed to start server:', error);
  process.exit(1);
});

if (require.main === module) {
  process.on('SIGINT', () => {
    shutdownBrowser().then(() => {
      console.log('Browser closed');
      process.exit(0);
    });
  });
}
