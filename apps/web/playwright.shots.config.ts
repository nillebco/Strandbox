import { defineConfig, devices } from "@playwright/test";

/**
 * Screenshots of the main screens for docs/screenshots (not a test suite): `npx playwright test -c playwright.shots.config.ts`.
 * SHOTS_DIR overrides the output directory. Served on its own port so that it can run next to the e2e suite.
 */
export default defineConfig({
  testDir: "shots",
  timeout: 180_000,
  retries: 0,
  use: { baseURL: "http://localhost:4180" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command:
      "pnpm exec vite build --outDir node_modules/.shots-dist && pnpm exec vite preview --outDir node_modules/.shots-dist --port 4180",
    url: "http://localhost:4180",
    reuseExistingServer: false,
    timeout: 120_000,
    env: { VITE_GOOGLE_CLIENT_ID: "test-client.apps.googleusercontent.com", VITE_GOOGLE_APP_ID: "123", VITE_GOOGLE_API_KEY: "" },
  },
});
