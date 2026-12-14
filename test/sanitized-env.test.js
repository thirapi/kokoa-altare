import { describe, it, expect } from "vitest";
import { sanitizedChildEnv } from "../src/utils/sanitized-env.js";

describe("sanitizedChildEnv", () => {
  it("membuang variabel env sensitif dan mempertahankan variabel biasa", () => {
    const clean = sanitizedChildEnv({
      PATH: "/usr/bin",
      NODE_ENV: "production",
      TELEGRAM_BOT_TOKEN: "123:abc",
      RUNNER_SECRET: "secret",
      GEMINI_API_KEYS: "key1,key2",
      CEREBRAS_API_KEY: "key3",
      DB_PASSWORD: "pw",
      GLOBAL_WORKER_PAT: "ghp_xxx",
      GOOGLE_APPLICATION_CREDENTIALS: "/tmp/creds.json",
      CUSTOM_CREDENTIAL: "cred",
    });
    expect(clean).toEqual({
      PATH: "/usr/bin",
      NODE_ENV: "production",
    });
  });
});
