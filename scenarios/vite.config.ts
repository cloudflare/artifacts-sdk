import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { defineConfig } from 'vite-plus';
import type { Plugin } from 'vite-plus';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { SCENARIO_API_BASE, createScenarioHandler } from './server/scenarioServer';

async function toFetchRequest(req: IncomingMessage): Promise<Request> {
  const chunks: Array<Buffer> = [];
  for await (const chunk of req) {
    chunks.push(Buffer.from(chunk as Uint8Array));
  }
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (typeof value === 'string') {
      headers.set(key, value);
    }
  }
  const hasBody = req.method !== 'GET' && req.method !== 'HEAD' && chunks.length > 0;
  return new Request(`http://${req.headers.host ?? 'localhost'}${req.url ?? '/'}`, {
    method: req.method,
    headers,
    body: hasBody ? Buffer.concat(chunks) : undefined,
  });
}

async function writeFetchResponse(res: ServerResponse, response: Response) {
  res.statusCode = response.status;
  response.headers.forEach((value, key) => res.setHeader(key, value));
  res.end(Buffer.from(await response.arrayBuffer()));
}

/** Serves the scenario backend from the Vite dev server, like a Worker route would. */
function artifactsBackend(): Plugin {
  return {
    name: 'scenario-artifacts-backend',
    configureServer(server) {
      let backend = createScenarioHandler();
      server.middlewares.use((req, res, next) => {
        const url = req.url ?? '';
        if (url === '/__scenario/reset') {
          backend = createScenarioHandler();
          res.end('reset');
          return;
        }
        if (url === '/__scenario/requests') {
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify(backend.requestLog));
          return;
        }
        if (!url.startsWith(SCENARIO_API_BASE)) {
          next();
          return;
        }
        void toFetchRequest(req)
          .then((request) => backend.fetch(request))
          .then((response) => writeFetchResponse(res, response))
          .catch(next);
      });
    },
  };
}

const appsDir = resolve(import.meta.dirname, 'apps');
const input = Object.fromEntries(
  readdirSync(appsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => [entry.name, resolve(appsDir, entry.name, 'index.html')])
);

export default defineConfig({
  plugins: [react(), tailwindcss(), artifactsBackend()],
  build: { rolldownOptions: { input } },
  test: { include: ['server/**/*.test.ts'] },
});
