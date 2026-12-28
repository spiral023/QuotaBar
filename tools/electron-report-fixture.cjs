// On-demand History diagnostics run in the actual worker. Only synthetic ownership and timing records are used.
const path = require('node:path');
const fs = require('node:fs/promises');
const { sessionKey } = require('../dist/portable/eventIdentity');

async function prepare(root, at) {
  if (!path.basename(root).startsWith('quotabar-smoke-') || process.env.USERPROFILE !== root) {
    throw new Error('Expected an isolated profile');
  }
  const session = 'rollout-2026-03-01T10-00-00-fixture-owner';
  const hub = path.join(root, 'timing-home', 'sessions');
  await fs.mkdir(hub, { recursive: true });
  const timestamp = n => new Date(at + n).toISOString();
  const turn = { thread_id: 'fixture-owner', turn_id: 'fixture-turn' };
  const events = [
    { type: 'session_meta', payload: { id: turn.thread_id, cwd: 'C:/hidden/fixture' } },
    { type: 'token_usage_record', timestamp: timestamp(-5000), payload: { ...turn, response_id: 'fixture-response',
      usage: { input_tokens: 1100, output_tokens: 100, cached_input_tokens: 100, reasoning_output_tokens: 5 },
      turn_token_usage: { output_tokens: 100 } } },
    { type: 'event_msg', timestamp: timestamp(-1000), payload: { ...turn, type: 'item_completed',
      item: { type: 'CommandExecution', id: 'tool-1', command: ['private-command'], exit_code: 3, duration: { secs: 3, nanos: 0 } } } },
    { type: 'event_msg', timestamp: timestamp(0), payload: { ...turn, type: 'task_complete',
      duration_ms: 10000, time_to_first_token_ms: 200, last_agent_message: 'private-response' } },
  ];
  await fs.writeFile(path.join(hub, session + '.jsonl'), events.map(v => JSON.stringify(v)).join('\n') + '\n');
  return sessionKey('codex', session);
}

module.exports = prepare;
