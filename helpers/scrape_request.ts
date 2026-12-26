import { validateHeaderName, validateHeaderValue } from 'node:http';

export type ScrapeRequest = {
  url: string;
  waitAfterLoadMs: number;
  timeoutMs: number;
  headers: Record<string, string>;
  checkSelector?: string;
  skipTlsVerification: boolean;
};

export class InvalidScrapeRequestError extends Error {}

const DEFAULT_TIMEOUT_MS = 15000;

const isAbsent = (value: unknown): value is null | undefined =>
  value === undefined || value === null;

const parseUrl = (value: unknown): string => {
  if (isAbsent(value) || value === '') {
    throw new InvalidScrapeRequestError('URL is required');
  }
  if (typeof value !== 'string' || !URL.canParse(value)) {
    throw new InvalidScrapeRequestError('Invalid URL');
  }
  return value;
};

const parseMilliseconds = (
  name: string,
  value: unknown,
  fallback: number,
  max: number,
): number => {
  if (isAbsent(value)) return Math.min(fallback, max);
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new InvalidScrapeRequestError(`${name} must be a positive number`);
  }
  return Math.min(value, max);
};

const parseHeaders = (value: unknown): Record<string, string> => {
  if (isAbsent(value)) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new InvalidScrapeRequestError('headers must be an object');
  }
  const headers: Record<string, string> = {};
  for (const [name, headerValue] of Object.entries(value)) {
    try {
      if (typeof headerValue !== 'string') throw new TypeError();
      validateHeaderName(name);
      validateHeaderValue(name, headerValue);
    } catch {
      throw new InvalidScrapeRequestError('headers has an invalid entry');
    }
    headers[name] = headerValue;
  }
  return headers;
};

export const parseScrapeRequest = (
  body: unknown,
  maxDurationMs: number,
): ScrapeRequest => {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new InvalidScrapeRequestError('A JSON object body is required');
  }
  const input = body as Record<string, unknown>;
  const { check_selector: checkSelector, skip_tls_verification: skipTls } =
    input;
  if (!isAbsent(checkSelector) && typeof checkSelector !== 'string') {
    throw new InvalidScrapeRequestError('check_selector must be a string');
  }
  if (!isAbsent(skipTls) && typeof skipTls !== 'boolean') {
    throw new InvalidScrapeRequestError(
      'skip_tls_verification must be a boolean',
    );
  }
  return {
    url: parseUrl(input.url),
    waitAfterLoadMs: parseMilliseconds(
      'wait_after_load',
      input.wait_after_load,
      0,
      maxDurationMs,
    ),
    timeoutMs:
      parseMilliseconds(
        'timeout',
        input.timeout,
        DEFAULT_TIMEOUT_MS,
        maxDurationMs,
      ) || maxDurationMs,
    headers: parseHeaders(input.headers),
    checkSelector: checkSelector || undefined,
    skipTlsVerification: skipTls ?? false,
  };
};
