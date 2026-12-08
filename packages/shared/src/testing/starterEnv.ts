// A developer shell can point STARTER_* variables at real state, so tests that read the ambient
// environment would pass or fail by who runs them. Tests that need one of these variables set it
// themselves. Set STARTER_TEST_KEEP_ENV=1 to keep them.
const KEEP_ENV = "STARTER_TEST_KEEP_ENV";

if (process.env[KEEP_ENV] !== "1") {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("STARTER_") && key !== KEEP_ENV) {
      delete process.env[key];
    }
  }
}
