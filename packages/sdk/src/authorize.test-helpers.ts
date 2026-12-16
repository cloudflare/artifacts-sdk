import type { AuthorizeRule, AuthorizeRules } from './server/index.js';

/** A rule map that gives every route and method the same `rule`. */
export function everyRoute(rule: AuthorizeRule): AuthorizeRules {
  return {
    namespaces: { GET: rule, POST: rule },
    namespace: { GET: rule, DELETE: rule },
    repos: { GET: rule, POST: rule },
    repo: { GET: rule, DELETE: rule },
    tokens: { GET: rule, POST: rule, DELETE: rule },
    fork: { POST: rule },
    import: { POST: rule },
    'from-template': { POST: rule },
    log: { GET: rule },
    refs: { GET: rule },
    paths: { GET: rule },
    commit: { GET: rule },
    tree: { GET: rule },
    blob: { GET: rule },
    file: { GET: rule },
    raw: { GET: rule },
  };
}

export const allowAll = everyRoute(true);
