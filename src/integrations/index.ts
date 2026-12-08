import { jetbuiltBilling, jetbuiltProjects } from './jetbuilt/index.js';
import { rentalworksBilling, rentalworksProjects } from './rentalworks/index.js';
import type { BillingHandler, ProjectSource } from './types.js';

export const projectSources: ProjectSource[] = [jetbuiltProjects, rentalworksProjects];
export const billingHandlers: BillingHandler[] = [jetbuiltBilling, rentalworksBilling];
