import express from 'express';
import cors from 'cors';
import { createProxyMiddleware } from 'http-proxy-middleware';

// The API gateway: the only service the browser talks to. It forwards each
// public route to the service that owns it and never forwards /internal, so
// service-to-service routes stay private.
//
//   POST /api/games/:gameId/review  -> AI service
//   GET  /api/notifications         -> integration service
//   GET  /api/health                -> answered here, after checking every service
//   /api/*  and  /api-docs          -> game service
//
// The save service has no public routes; only the game service calls it.

export function serviceUrls(env = process.env) {
  return {
    game: env.GAME_SERVICE_URL || 'http://localhost:3001',
    ai: env.AI_SERVICE_URL || 'http://localhost:3002',
    integration: env.INTEGRATION_SERVICE_URL || 'http://localhost:3003',
    save: env.SAVE_SERVICE_URL || 'http://localhost:3004',
  };
}

const SERVICE_NAMES = { game: 'game', ai: 'AI', integration: 'integration', save: 'save' };
const REVIEW_ROUTE = /^\/api\/games\/[^/]+\/review\/?$/;

// A service that is down gets the API's usual error format instead of a hang.
function proxyTo(name, target, { pathFilter, timeoutMs }) {
  return createProxyMiddleware({
    target,
    pathFilter,
    changeOrigin: true,
    proxyTimeout: timeoutMs,
    on: {
      error(err, req, res) {
        if (typeof res.writeHead !== 'function' || res.headersSent) return res.destroy?.();
        const status = err.code === 'ECONNRESET' || err.code === 'ETIMEDOUT' ? 504 : 502;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          error: { status, message: `The ${SERVICE_NAMES[name]} service is not responding. Please try again in a moment.` },
        }));
      },
    },
  });
}

async function checkHealth(name, url) {
  try {
    const res = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(2000) });
    return { service: name, ok: res.ok, ...(await res.json()) };
  } catch {
    return { service: name, ok: false, status: 'unreachable' };
  }
}

export function createApp({ urls = serviceUrls() } = {}) {
  const app = express();
  app.use(cors({ origin: process.env.CORS_ORIGIN || 'http://localhost:5173' }));

  // One place to see whether every service is up (handy before a demo).
  app.get('/api/health', async (req, res) => {
    const services = await Promise.all(Object.entries(urls).map(([name, url]) => checkHealth(name, url)));
    const allOk = services.every((s) => s.ok);
    res.status(allOk ? 200 : 503).json({ status: allOk ? 'ok' : 'degraded', service: 'gateway', services });
  });

  // Reviews can take several Claude turns, so allow them more time.
  app.use(proxyTo('ai', urls.ai, {
    pathFilter: (path, req) => req.method === 'POST' && REVIEW_ROUTE.test(path),
    timeoutMs: 70000,
  }));
  app.use(proxyTo('integration', urls.integration, { pathFilter: '/api/notifications', timeoutMs: 10000 }));
  app.use(proxyTo('game', urls.game, { pathFilter: ['/api', '/api-docs'], timeoutMs: 20000 }));

  app.use((req, res) => {
    res.status(404).json({ error: { status: 404, message: `No route for ${req.method} ${req.originalUrl}.` } });
  });
  return app;
}
