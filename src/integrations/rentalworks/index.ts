// RentalWorks integration. Placeholder until the RentalWorks API research lands.
import { config } from '../../config.js';
import type { BillingHandler, ProjectSource } from '../types.js';

export const rentalworksProjects: ProjectSource = {
  system: 'rentalworks',
  enabled: () => !!config.rentalworks.baseUrl && !!config.rentalworks.username,
  async fetchProjects() {
    throw new Error('RentalWorks order sync not implemented yet');
  },
};

export const rentalworksBilling: BillingHandler = {
  system: 'rentalworks',
  enabled: () => false,
  async send() {
    throw new Error('RentalWorks billing not implemented yet');
  },
};
