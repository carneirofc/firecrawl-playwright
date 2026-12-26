export const loggableUrl = (urlString: string): string => {
  if (!URL.canParse(urlString)) return '(invalid URL)';
  const { protocol, host, pathname, search } = new URL(urlString);
  return `${protocol}//${host}${pathname}${search ? '?…' : ''}`;
};

export const loggableError = (error: unknown): string => {
  const [summary] = String(error).split('\n');
  return summary.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"']+/gi, loggableUrl);
};
