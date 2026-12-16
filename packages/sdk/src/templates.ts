import { createArtifactsError } from './errors.js';
import type { AllowTemplateUrlOptions, ArtifactsTemplate } from './types.js';

/**
 * Checks a template and returns it in canonical form. The app (form input,
 * its own list) and the server (`allowTemplateUrl`) share this one rule:
 * an `https:` URL with no credentials and no port, an optional branch name,
 * and a positive whole `depth`. With `hosts`, the host must be one of them.
 *
 * Throws an `ArtifactsError`: 400 for a malformed template, 403 for a host
 * not in `hosts`. Its `message` is fit to show in a form.
 */
export function parseArtifactsTemplate(
  input: unknown,
  options: { hosts?: AllowTemplateUrlOptions['hosts'] } = {}
): ArtifactsTemplate {
  if (typeof input !== 'object' || input === null || !('url' in input) || typeof input.url !== 'string') {
    throw createArtifactsError('A template needs a url', 400);
  }
  let url: URL;
  try {
    url = new URL(input.url);
  } catch {
    throw createArtifactsError('Template URL is not a valid URL', 400);
  }
  if (url.protocol !== 'https:') {
    throw createArtifactsError('Template URL must use https', 400);
  }
  if (url.username || url.password || url.port) {
    throw createArtifactsError('Template URL must not carry credentials or a port', 400);
  }
  const host = url.hostname.toLowerCase();
  if (options.hosts && !options.hosts.some((allowed) => allowed.toLowerCase() === host)) {
    throw createArtifactsError(`Template URLs from ${host} are not allowed`, 403);
  }
  // `href` drops surrounding whitespace, tabs and newlines, and a default `:443`.
  const template: ArtifactsTemplate = { url: url.href };
  if ('branch' in input && input.branch !== undefined) {
    if (typeof input.branch !== 'string' || !input.branch) {
      throw createArtifactsError('Template branch must be a branch name', 400);
    }
    template.branch = input.branch;
  }
  if ('depth' in input && input.depth !== undefined) {
    if (typeof input.depth !== 'number' || !Number.isInteger(input.depth) || input.depth < 1) {
      throw createArtifactsError('Template depth must be a whole number of at least 1', 400);
    }
    template.depth = input.depth;
  }
  return template;
}

/**
 * What is wrong with an `allowTemplateUrl` option, or `null`. It must be
 * `{ hosts }` with at least one host name: `{}`, `{ hosts: undefined }` (an
 * unset variable) or a misspelt `{ host }` would otherwise allow every host.
 */
export function allowTemplateUrlProblem(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return 'must be { hosts: [...] }';
  }
  const extra = Object.keys(value).filter((key) => key !== 'hosts');
  if (extra.length > 0) {
    return `takes only \`hosts\`, not ${extra.map((key) => `\`${key}\``).join(', ')}`;
  }
  const hosts: unknown = 'hosts' in value ? value.hosts : undefined;
  if (!Array.isArray(hosts) || hosts.length === 0 || !hosts.every((host) => typeof host === 'string' && host !== '')) {
    return 'needs `hosts`, a list of at least one host name such as [\'github.com\']; without one every host would be allowed';
  }
  return null;
}
