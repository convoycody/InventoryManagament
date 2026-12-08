// Jetbuilt integration. Placeholder: the "Build Jetbuilt project sync" and
// "Bill checkouts to Jetbuilt project items" threads fill these in.
import { config } from '../../config.js';
import type { BillingHandler, ProjectSource } from '../types.js';

export const jetbuiltProjects: ProjectSource = {
  system: 'jetbuilt',
  enabled: () => !!config.jetbuilt.apiKey,
  async fetchProjects() {
    throw new Error('Jetbuilt project sync not implemented yet');
  },
};

export const jetbuiltBilling: BillingHandler = {
  system: 'jetbuilt',
  enabled: () => false, // flip on once create/update project item is implemented
  async send() {
    throw new Error('Jetbuilt billing not implemented yet');
  },
};
