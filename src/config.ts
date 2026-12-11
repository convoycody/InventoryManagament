// All settings come from environment variables (see .env.example).
function num(name: string, fallback: number): number {
  const v = process.env[name];
  return v ? Number(v) : fallback;
}

export const config = {
  port: num('PORT', 3000),
  host: process.env.HOST ?? '0.0.0.0',
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://inventory:inventory@localhost:5432/inventory',
  jetbuilt: {
    baseUrl: process.env.JETBUILT_BASE_URL ?? 'https://app.jetbuilt.com/api',
    apiKey: process.env.JETBUILT_API_KEY ?? '',
    // Billing needs "API write access" enabled in Jetbuilt. Set false to queue postings without sending.
    billingEnabled: (process.env.JETBUILT_BILLING_ENABLED ?? 'true') === 'true',
    // GUESS: empty = Jetbuilt's default (the project's first room / system).
    checkoutRoom: process.env.JETBUILT_CHECKOUT_ROOM || undefined,
    checkoutSystem: process.env.JETBUILT_CHECKOUT_SYSTEM || undefined,
  },
  rentalworks: {
    baseUrl: process.env.RENTALWORKS_BASE_URL ?? '',
    username: process.env.RENTALWORKS_USERNAME ?? '',
    password: process.env.RENTALWORKS_PASSWORD ?? '',
  },
  // GUESS: 5 minute project sync until polling requirements are confirmed.
  projectSyncIntervalMs: num('PROJECT_SYNC_INTERVAL_MS', 5 * 60_000),
  runWorkers: (process.env.RUN_WORKERS ?? 'true') === 'true',
};
