import fastifyStatic from '@fastify/static';
import Fastify from 'fastify';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ZodError } from 'zod';
import { itemRoutes } from './routes/items.js';
import { jetbuiltBillingRoutes } from './routes/jetbuiltBilling.js';
import { locationRoutes } from './routes/locations.js';
import { miscRoutes } from './routes/misc.js';
import { movementRoutes } from './routes/movements.js';
import { projectRoutes } from './routes/projects.js';

export async function buildApp() {
  const app = Fastify({ logger: process.env.NODE_ENV !== 'test' });

  app.setErrorHandler((err: any, _req, reply) => {
    if (err instanceof ZodError) return reply.code(400).send({ error: 'invalid request', issues: err.issues });
    if (err.code === '23505') return reply.code(409).send({ error: 'already exists', detail: err.detail });
    if (err.code === '22P02') return reply.code(400).send({ error: 'invalid id' });
    const status = err.statusCode ?? 500;
    if (status >= 500) app.log.error(err);
    return reply.code(status).send({ error: err.message });
  });

  await app.register(miscRoutes);
  await app.register(itemRoutes);
  await app.register(locationRoutes);
  await app.register(projectRoutes);
  await app.register(movementRoutes);
  await app.register(jetbuiltBillingRoutes);

  // Serve the built web UI (web/dist) when present; SPA fallback to index.html.
  const webDist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../web/dist');
  if (existsSync(webDist)) {
    await app.register(fastifyStatic, { root: webDist });
    app.setNotFoundHandler((req, reply) =>
      req.url.startsWith('/api/') ? reply.code(404).send({ error: 'not found' }) : reply.sendFile('index.html'),
    );
  }
  return app;
}
