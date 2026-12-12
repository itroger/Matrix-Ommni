export function readSessionIdFromUrl(): string | null {
  const encodedId = /^\/sessions\/([^/]+)\/?$/.exec(window.location.pathname)?.[1];
  try {
    return encodedId ? decodeURIComponent(encodedId) : null;
  } catch {
    return null;
  }
}

export function writeSessionUrl(sessionId: string | null, replace = false): void {
  const url = new URL(window.location.href);
  url.pathname = sessionId ? `/sessions/${encodeURIComponent(sessionId)}` : "/";
  if (url.pathname === window.location.pathname) return;
  if (replace) window.history.replaceState(null, "", url);
  else window.history.pushState(null, "", url);
}
