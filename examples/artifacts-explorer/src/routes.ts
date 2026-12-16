// Hash routes, so every page and state has a deep link and back/forward work.
export type RepoRef = { namespace: string; repo: string };

export type Route =
  | { page: 'overview' }
  /** `namespaces` empty or missing: every namespace. In the URL as `?ns=a,b`. */
  | { page: 'repos'; namespaces?: Array<string> }
  | ({ page: 'code'; ref?: string; path?: string } & RepoRef)
  | ({ page: 'commits'; ref?: string } & RepoRef)
  | ({ page: 'history'; ref?: string } & RepoRef)
  | ({ page: 'commit'; hash: string; file?: string } & RepoRef)
  | ({ page: 'compare'; base?: string; head?: string; file?: string } & RepoRef)
  | ({ page: 'settings' } & RepoRef);

export type RepoPage = Exclude<Route, { page: 'overview' } | { page: 'repos' }>;

const DEFAULT_REPO: RepoRef = { namespace: 'acme-agents', repo: 'agent-checkout-app' };

export function parseRoute(hash: string): Route {
  const [rawPath = '', rawQuery = ''] = hash.replace(/^#/, '').split('?');
  const query = new URLSearchParams(rawQuery);
  const parts = rawPath.split('/').filter(Boolean).map(decodeURIComponent);

  // Links from an earlier version of this example.
  switch (rawPath) {
    case 'overview':
      return { page: 'overview' };
    case 'files':
      return { page: 'code', ...DEFAULT_REPO };
    case 'diff':
    case 'commits':
      return { page: 'commits', ...DEFAULT_REPO };
    case 'connect':
      return { page: 'settings', ...DEFAULT_REPO };
  }

  if (parts[0] === 'overview') {return { page: 'overview' };}
  if (parts[0] === 'repos') {
    const namespaces = (query.get('ns') ?? '').split(',').filter(Boolean);
    return namespaces.length > 0 ? { page: 'repos', namespaces } : { page: 'repos' };
  }
  // Links from the redesign preview: #repo/<name>/<code|commits|settings>[/<hash>].
  if (parts[0] === 'repo' && parts[1]) {
    const repo = { namespace: DEFAULT_REPO.namespace, repo: parts[1] };
    if (parts[2] === 'commits') {return parts[3] ? { page: 'commit', ...repo, hash: parts[3] } : { page: 'commits', ...repo };}
    return parts[2] === 'settings' ? { page: 'settings', ...repo } : { page: 'code', ...repo };
  }
  if (parts[0] !== 'r' || !parts[1] || !parts[2]) {return { page: 'repos' };}

  const repo: RepoRef = { namespace: parts[1], repo: parts[2] };
  const opt = (key: string) => query.get(key) ?? undefined;
  switch (parts[3]) {
    case 'commits':
      return { page: 'commits', ...repo, ref: opt('ref') };
    case 'history':
      return { page: 'history', ...repo, ref: opt('ref') };
    case 'commit':
      return parts[4]
        ? { page: 'commit', ...repo, hash: parts[4], file: opt('file') }
        : { page: 'commits', ...repo };
    case 'compare':
      return { page: 'compare', ...repo, base: opt('base'), head: opt('head'), file: opt('file') };
    case 'settings':
      return { page: 'settings', ...repo };
    default:
      return { page: 'code', ...repo, ref: opt('ref'), path: opt('path') };
  }
}

export function href(route: Route): string {
  if (route.page === 'overview') {return '#/overview';}
  if (route.page === 'repos') {
    // Namespace names have no commas (docs/artifacts-api.md), so one readable param holds them all.
    return route.namespaces?.length ? `#/repos?ns=${route.namespaces.map(encodeURIComponent).join(',')}` : '#/repos';
  }
  const base = `#/r/${encodeURIComponent(route.namespace)}/${encodeURIComponent(route.repo)}`;
  const query = new URLSearchParams();
  const set = (key: string, value: string | undefined) => {
    if (value) {query.set(key, value);}
  };
  let path = '/code';
  switch (route.page) {
    case 'code':
      set('ref', route.ref);
      set('path', route.path);
      break;
    case 'commits':
      path = '/commits';
      set('ref', route.ref);
      break;
    case 'history':
      path = '/history';
      set('ref', route.ref);
      break;
    case 'commit':
      path = `/commit/${route.hash}`;
      set('file', route.file);
      break;
    case 'compare':
      path = '/compare';
      set('base', route.base);
      set('head', route.head);
      set('file', route.file);
      break;
    case 'settings':
      path = '/settings';
      break;
  }
  const qs = query.toString();
  return `${base}${path}${qs ? `?${qs}` : ''}`;
}

export function navigate(route: Route, options?: { replace?: boolean }) {
  const next = href(route);
  if (options?.replace) {
    window.history.replaceState(null, '', next);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  } else {
    window.location.hash = next.slice(1);
  }
}
