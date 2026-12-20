import { defineConfig, devices } from "@playwright/test";

/** Smoke test: built app served by `vite preview`, virtual WebAuthn authenticator, Google mocked (see e2e/). */
export default defineConfig({
  testDir: "e2e",
  timeout: 60_000,
  retries: 0,
  use: { baseURL: "http://localhost:4173", trace: "retain-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: "pnpm exec vite build && pnpm exec vite preview",
    url: "http://localhost:4173",
    reuseExistingServer: false,
    timeout: 120_000,
    env: { VITE_GOOGLE_CLIENT_ID: "test-client.apps.googleusercontent.com", VITE_GOOGLE_APP_ID: "123", VITE_GOOGLE_API_KEY: "" },
  },
});
