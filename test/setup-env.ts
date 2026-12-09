import os from 'node:os';
import path from 'node:path';
// Tests never touch the operator's real Claude observation file, status-line state or Cezar.
const dir = path.join(os.tmpdir(), `ai-usage-test-${process.pid}`);
process.env.AI_USAGE_CLAUDE_STATE = path.join(dir, 'claude-rate-limits.json');
process.env.AI_USAGE_STATUSLINE_ORIGINAL = path.join(dir, 'statusline-original.json');
process.env.CEZAR_API_URL = 'http://127.0.0.1:9';
