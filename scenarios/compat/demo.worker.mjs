import { createArtifactsClient } from "@cloudflare/artifacts";
const make = () => createArtifactsClient({ baseUrl: "https://upstream.invalid" });
const shared = make();
export default {
  async fetch(request) {
    const url = new URL(request.url);
    const client = url.searchParams.has("shared") ? shared : make();
    const c = new AbortController();
    const timer = url.searchParams.has("abort") ? setTimeout(() => c.abort(), 200) : undefined;
    try {
      const refs = await client.listRefs("ns", "app", { signal: c.signal });
      return Response.json({ defaultBranch: refs.defaultBranch });
    } catch (e) {
      return Response.json({ error: String(e) }, { status: 400 });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  },
};
