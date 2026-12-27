// Runs before every test file (see bunfig.toml).
// Keep the real database untouched: tests always use an in-memory sqlite.
process.env.DATABASE_URL = "sqlite://:memory:";
process.env.HAS_MESSAGE_INTENT = "1";
process.env.NO_COLOR = "1";
process.env.DISABLE_SELF_IMPOSED_RATELIMITS = "1";

// Turn Bun.sleep into a regular timer so fake timers can drive it. Handlers
// awaiting it then progress deterministically as virtual time advances.
Bun.sleep = ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))) as typeof Bun.sleep;
