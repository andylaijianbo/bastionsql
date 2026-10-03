module.exports = {
  testDir: "./tests",
  testMatch: "prd.spec.js",
  timeout: 30000,
  workers: 1,
  fullyParallel: false,
  webServer: {
    command: "node tests/helpers/playwright-workspace.js",
    port: 4179,
    reuseExistingServer: false,
    timeout: 30000
  },
  use: {
    browserName: "chromium",
    viewport: { width: 1440, height: 1024 },
    baseURL: "http://127.0.0.1:4179"
  }
};
