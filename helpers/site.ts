import net from 'node:net';

const SECOND_LEVEL_REGISTRIES = new Set([
  'ac',
  'co',
  'com',
  'edu',
  'gov',
  'go',
  'mil',
  'ne',
  'net',
  'or',
  'org',
]);

const BROWSER_PREFERENCE_HEADERS = new Set([
  'accept',
  'accept-language',
  'cache-control',
  'dnt',
  'pragma',
  'referer',
  'sec-gpc',
  'upgrade-insecure-requests',
  'user-agent',
]);

export const siteOf = (hostname: string): string => {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (host.startsWith('[') || net.isIP(host)) return host;
  const labels = host.split('.');
  const registry = labels.at(-2) ?? '';
  const countryCode = labels.at(-1) ?? '';
  const hasTwoPartSuffix =
    countryCode.length === 2 && SECOND_LEVEL_REGISTRIES.has(registry);
  return labels.slice(hasTwoPartSuffix ? -3 : -2).join('.');
};

export const cookieDomainOf = (hostname: string): string | undefined => {
  const site = siteOf(hostname);
  return site.includes('.') && !net.isIP(site) ? `.${site}` : undefined;
};

export const targetOnlyHeaderNames = (
  callerHeaders: Record<string, string>,
): Set<string> =>
  new Set(
    Object.keys(callerHeaders)
      .map((name) => name.toLowerCase())
      .filter((name) => !BROWSER_PREFERENCE_HEADERS.has(name)),
  );

export const withoutHeaders = (
  requestHeaders: Record<string, string>,
  removed: Set<string>,
): Record<string, string> =>
  Object.fromEntries(
    Object.entries(requestHeaders).filter(
      ([name]) => !removed.has(name.toLowerCase()),
    ),
  );
