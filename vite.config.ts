import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { floorPlanMiddleware } from './server/floor-plan.mjs';

const base = '/PlacePlane/';
const basePath = base.slice(0, -1);
const adminPath = base + 'admin/';

export default defineConfig({
  plugins: [react(), {
    name: 'admin-route',
    configureServer(server) {
      server.middlewares.use(redirectAdmin);
    },
    configurePreviewServer(server) {
      server.middlewares.use(redirectAdmin);
    },
  }, {
    name: 'local-floor-plan-import',
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const { url, method } = request as typeof request & { url?: string; method?: string };
        if ((method === 'GET' || method === 'HEAD')
          && (url === basePath || url?.startsWith(`${basePath}?`))) {
          response.writeHead(307, { Location: base + url.slice(basePath.length) });
          response.end();
          return;
        }
        next();
      });
      server.middlewares.use(floorPlanMiddleware());
    },
  }],
  base,
  build: {
    rollupOptions: { input: ['index.html', 'admin/index.html'] },
  },
});

const redirectAdmin: import('vite').Connect.NextHandleFunction = (request, response, next) => {
  const { url = '', method } = request as typeof request & { url?: string; method?: string };
  if (method === 'GET' || method === 'HEAD') {
    const path = url.split('?', 1)[0];
    if (path === '/admin' || path === '/admin/' || path === adminPath.slice(0, -1)) {
      response.writeHead(307, { Location: adminPath + url.slice(path.length) });
      response.end();
      return;
    }
  }
  next();
};
