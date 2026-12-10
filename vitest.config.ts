import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Keep the command log off by default so unrelated tests neither touch the
    // filesystem nor see extra tmux calls; command-log tests enable it explicitly.
    env: { TMUX_MCP_LOG_DIR: "off" },
  },
});
