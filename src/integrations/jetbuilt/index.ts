// Jetbuilt integration. Placeholder: the "Build Jetbuilt project sync" and
// "Bill checkouts to Jetbuilt project items" threads fill these in.
import { config } from '../../config.js';
import type { BillingHandler, ProjectSource } from '../types.js';
import { JetbuiltHttp } from './http.js';
import { fetchJetbuiltProjects } from './projects.js';

// TODO(merge with billing thread): replace with the shared getJetbuiltHttp()
// singleton so sync and billing share one rate limiter and the audit sink.
let http: JetbuiltHttp | null = null;
function jetbuiltHttp(): JetbuiltHttp {
  http ??= new JetbuiltHttp({ apiKey: config.jetbuilt.apiKey, baseUrl: config.jetbuilt.baseUrl });
  return http;
}

export const jetbuiltProjects: ProjectSource = {
  system: 'jetbuilt',
  enabled: () => !!config.jetbuilt.apiKey,
  fetchProjects: () => fetchJetbuiltProjects(jetbuiltHttp()),
};

export const jetbuiltBilling: BillingHandler = {
  system: 'jetbuilt',
  enabled: () => false, // flip on once create/update project item is implemented
  async send() {
    throw new Error('Jetbuilt billing not implemented yet');
  },
};
