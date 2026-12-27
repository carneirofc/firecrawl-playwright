# firecrawl-playwright

[![Image build](https://github.com/carneirofc/firecrawl-playwright/actions/workflows/image.yml/badge.svg?branch=main)](https://github.com/carneirofc/firecrawl-playwright/actions/workflows/image.yml)
[![ghcr.io: firecrawl-playwright](https://img.shields.io/badge/ghcr.io-firecrawl--playwright-2496ED?logo=docker&logoColor=white)](https://github.com/carneirofc/firecrawl-playwright/pkgs/container/firecrawl-playwright)
[![license: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue)](https://github.com/carneirofc/firecrawl-playwright/blob/main/LICENSE)
![node: 22.13+](https://img.shields.io/badge/node-22.13%2B-5FA04E?logo=nodedotjs&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)

A drop-in replacement for Firecrawl's `playwright-service`
(`ghcr.io/firecrawl/playwright-service`), the headless-browser microservice
the self-hosted Firecrawl API renders pages with (`PLAYWRIGHT_MICROSERVICE_URL`).
Same HTTP contract (`POST /scrape`, `GET /health`), same SSRF guard, but built
so pages see an ordinary Chrome on Linux instead of an automation browser.

Image: `ghcr.io/carneirofc/firecrawl-playwright` (public, `linux/amd64`).
Upstream base: `firecrawl/firecrawl` `apps/playwright-service-ts` at
`e1dc7a43954b1dd61eb7c7230363c62539a652b2`. Licence: AGPL-3.0, as upstream.

## What changes from upstream

| Upstream | Here | Why |
| --- | --- | --- |
| `playwright`, headless Chromium (headless shell) | `patchright`, **headed Google Chrome** under Xvfb | Headless sends `HeadlessChrome` in the client hints; Playwright leaks `navigator.webdriver` and CDP `Runtime.enable` |
| Random UA per context (`user-agents`: iPhone Safari, Firefox, ...) | Chrome's own UA | A random UA contradicts the client hints and the TLS fingerprint, which is worse than no override |
| `--disable-gpu` and friends | `--enable-unsafe-swiftshader`, minimal flags | No WebGL at all is a tell; software WebGL is normal |
| Fixed 1280x800 viewport | Real 1920x1080 window, screen to match | |
| Locale forced per context | From `LANG` (`en-US,en;q=0.9`) unless set | Playwright's `locale` sends the bare tag, which no real browser does |
| One `PROXY_SERVER` | `PROXY_SERVERS`: several exits, round-robin per scrape, health-checked, per-exit timezone | Several VPN exits; the browser clock matches the exit's country |
| Direct connection when the proxy is down | **Kill switch**: 503 when no exit is healthy | Never leak the real egress IP |
| No pacing | Optional minimum gap between navigations to the same host | Bursts against one site are the easiest pattern to flag |

Measured against the pinned upstream image (same machine, same IP):

| Test | Upstream | This image |
| --- | --- | --- |
| deviceandbrowserinfo.com/are_you_a_bot | "You are a bot" (`hasWebdriverTrue`, `isAutomatedWithCDP`, `hasInconsistentTimingResolution`) | "You are human", every check false |
| browserscan.net/bot-detection | Robot (WebDriver) | Normal |
| `Sec-Ch-Ua` | `"HeadlessChrome";v="156"`, platform `"iOS"` with a Safari UA | `"Google Chrome";v="156"`, platform `"Linux"`, matching UA |

The egress IP is still the strongest signal, and nothing in the browser
changes it: that is what `PROXY_SERVERS` is for.

## Configuration

Upstream variables keep their meaning (`PORT`, `MAX_CONCURRENT_PAGES`,
`BLOCK_MEDIA`, `ALLOW_LOCAL_WEBHOOKS`, `PROXY_SERVER`, `PROXY_USERNAME`,
`PROXY_PASSWORD`). New ones:

| Variable | Default | Meaning |
| --- | --- | --- |
| `PROXY_SERVERS` | unset | JSON list of exits: `[{"name":"br","url":"http://vpn-br:8888","timezone":"America/Sao_Paulo","locale":"pt-BR"}]`. `timezone`/`locale` optional. Wins over `PROXY_SERVER`. Malformed JSON is a startup error, never a silent direct connection. |
| `PROXY_TIMEZONE`, `PROXY_LOCALE` | unset | Same, for the single `PROXY_SERVER` |
| `EGRESS_HEALTH_INTERVAL_MS` | `15000` | TCP probe of each exit's proxy port; failing exits leave the rotation |
| `HEADLESS` | `false` | `true` skips Xvfb and runs Chrome's new headless mode (weaker) |
| `BROWSER_CHANNEL` | `chrome` | patchright channel |
| `WINDOW_WIDTH`, `WINDOW_HEIGHT` | `1920`, `1080` | Window and Xvfb screen size |
| `DEFAULT_TIMEZONE` | unset (container TZ, UTC) | Timezone without an exit, or for exits without one. Set it to the direct IP's zone. |
| `DEFAULT_LOCALE` | unset (from `LANG`) | Forces a locale |
| `HOST_MIN_INTERVAL_MS` | `0` (off) | Minimum gap between navigations to one host (`www.` folded) |
| `HOST_JITTER_MS` | `0` | Random extra gap, 0..N ms |
| `HOST_MAX_WAIT_MS` | `10000` | Cap on one pacing wait, so it never eats the scrape timeout |
| `MAX_QUEUED_SCRAPES` | `100` | Scrapes that may wait for a free page; more get 503 |
| `MAX_SCRAPE_DURATION_MS` | `300000` | Upper limit for `timeout`, `wait_after_load` and one whole scrape. `timeout: 0` means this limit |
| `BROWSER_SANDBOX` | `false` | `true` turns on Chrome's own sandbox. Needs a container that allows unprivileged user namespaces, which the default seccomp profile usually blocks; Chrome does not start without them |

`GET /health` reports `headless` and each exit's health. It stays 200 while
the exits are down (the browser is fine; restarting it would not help), and
`/scrape` answers 503 instead.

Runs as uid 1000 with every capability dropped. Chrome runs with `--no-sandbox`
by default (no user namespaces in a pod), as upstream; see `BROWSER_SANDBOX`.

## Security

- **No authentication**, as upstream: Firecrawl's API has no way to send a
  credential. Whoever reaches the port can drive the browser, so publish it
  only to the Firecrawl API.
- **Private addresses are refused** for navigations, redirects, subresources,
  frames, workers and WebSockets: every browser connection goes through a local
  proxy that resolves the host once, checks it and connects to the checked
  address. WebRTC may not use UDP outside the proxy. `ALLOW_LOCAL_WEBHOOKS=true`
  is the opt-in to scrape private hosts, and it opens all of them, including
  cloud metadata addresses.
- **With an exit proxy** the exit resolves the host again, so it must refuse
  private addresses itself. The check here cannot stop DNS rebinding there.
- **Request headers** go to the target's site (its domain and subdomains).
  Other hosts get only preferences such as `Accept` and `User-Agent`. The
  exception is a redirect from the target to another site: the browser repeats
  the headers there.
- **Logs** hold header names but no values, and URLs without credentials or
  query strings.

## Not covered

- **Screenshots.** Firecrawl's API only asks fire-engine for them; the
  `playwright` engine is flagged `screenshot: false` in the API itself, so no
  change here can enable the format.
- **Interactive challenges** (Turnstile, hCaptcha, DataDome sliders). Nothing
  here solves them.
- **IP reputation.** VPN and datacenter ranges are listed by every anti-bot
  vendor. A residential proxy is the only real fix for that.

## Development

```bash
corepack enable && corepack prepare pnpm@11.4.0 --activate
pnpm install && pnpm run build && pnpm test
pnpm run test:service
podman build -t firecrawl-playwright:dev .
podman run --rm -p 127.0.0.1:3000:3000 --cap-drop=all firecrawl-playwright:dev
curl -s localhost:3000/scrape -H 'content-type: application/json' \
  -d '{"url":"https://httpbin.org/headers"}'
```

`pnpm run test:service` starts the service against a fake internet and needs
Google Chrome.

CI (`.github/workflows/image.yml`) runs the comment check (`pnpm lint`: code
carries no comments), type-checks, runs the unit tests, the service tests and
hadolint, then pushes `latest` and `sha-<short>` to GHCR on every push to
`main`. Pin the digest, not the tag.

To rebase on a newer upstream, diff upstream's `apps/playwright-service-ts`
between the recorded commit and the new one and replay it onto `api.ts`
and `helpers/ssrf.ts`. The local changes are confined to `api.ts`,
`helpers/egress.ts`, `helpers/pacer.ts`, the Dockerfile and the entrypoint.
