// Jetbuilt integration: shared HTTP client, project sync source, billing handler.
import { config } from '../../config.js';
import type { ProjectSource } from '../types.js';
import { getJetbuiltHttp } from './client.js';
import { fetchJetbuiltProjects } from './projects.js';

export * from './http.js';
export * from './projectItems.js';
export * from './client.js';
export { fetchJetbuiltProjects, normalizeProject, parseBillableStages } from './projects.js';
export { jetbuiltBilling, createJetbuiltBillingHandler } from './billing.js';

export const jetbuiltProjects: ProjectSource = {
  system: 'jetbuilt',
  enabled: () => !!config.jetbuilt.apiKey,
  // Shares one JetbuiltHttp (rate limiter + audit sink) with billing.
  fetchProjects: () => fetchJetbuiltProjects(getJetbuiltHttp()),
};
