// Jetbuilt integration: shared HTTP client, project sync source, billing handler.
import { config } from '../../config.js';
import type { ProjectSource } from '../types.js';

export * from './http.js';
export * from './projectItems.js';
export * from './client.js';
export { jetbuiltBilling, createJetbuiltBillingHandler } from './billing.js';

// Placeholder: the "Build Jetbuilt project sync" thread fills this in.
export const jetbuiltProjects: ProjectSource = {
  system: 'jetbuilt',
  enabled: () => !!config.jetbuilt.apiKey,
  async fetchProjects() {
    throw new Error('Jetbuilt project sync not implemented yet');
  },
};
