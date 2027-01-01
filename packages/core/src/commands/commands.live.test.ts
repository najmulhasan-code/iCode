import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type LoopEvent, runTurn } from '../loop/agentLoop.js';
import { createAnthropicModel } from '../providers/anthropic.js';
import { openBuiltinTools } from '../tools/builtinTools.js';
import { runCommand } from './commandRunner.js';
import { commandEnv } from '../tools/commandTools.js';

// This test calls the real Anthropic API and costs a small amount of money.
// It gives the model a small project whose check fails, with the tools of
// iCode, and asks it to correct the project and prove it by running the
// check. A change to a file is accepted here, and so is a command that
// runs one script of the project with Node; any other command is refused.
// It is skipped unless both variables are set:
//
//   ICODE_LIVE_TESTS=1 ANTHROPIC_API_KEY=<key> npx vitest run packages/core/src/commands.live.test.ts
const apiKey = process.env.ANTHROPIC_API_KEY ?? '';
const enabled = process.env.ICODE_LIVE_TESTS === '1' && apiKey !== '';

const CHECK = [
  "const { add } = require('./add.js');",
  'const got = add(2, 3);',
  'if (got !== 5) {',
  "  console.error('add(2, 3) gave ' + got + ', expected 5');",
  '  process.exit(1);',
  '}',
  "console.log('all checks passed');",
  '',
].join('\n');

describe.skipIf(!enabled)('the model with the tool that runs a command', () => {
  it('corrects a failing check and proves it by running it', { timeout: 600_000 }, async () => {
    const folder = mkdtempSync(join(tmpdir(), 'icode-live-'));
    try {
      writeFileSync(
        join(folder, 'add.js'),
        'exports.add = function add(a, b) {\n  return a - b;\n};\n',
      );
      writeFileSync(join(folder, 'check.js'), CHECK);
      const set = await openBuiltinTools({ folders: [folder] }, undefined, {
        changes: true,
        commands: true,
      });
      const asked: string[] = [];
      const usage = { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      const onEvent = (told: LoopEvent): void => {
        if (told.type === 'model' && told.event.type === 'end' && told.event.usage !== undefined) {
          usage.requests += 1;
          usage.input += told.event.usage.inputTokens;
          usage.output += told.event.usage.outputTokens;
          usage.cacheRead += told.event.usage.cacheReadTokens ?? 0;
          usage.cacheWrite += told.event.usage.cacheWriteTokens ?? 0;
        }
      };

      const outcome = await runTurn({
        model: createAnthropicModel({ apiKey, model: 'claude-opus-5-6' }),
        tools: set.forConversation().tools,
        ...(set.system === undefined ? {} : { system: set.system }),
        messages: [
          {
            role: 'user',
            parts: [
              {
                kind: 'text',
                text: 'The check of this project fails. Run `node check.js`, find the cause, correct it, and run the check again to prove that it passes.',
              },
            ],
          },
        ],
        signal: new AbortController().signal,
        onEvent,
        approve: (question) => {
          const ask = question.ask as { command?: unknown; path?: unknown };
          // Nobody reads the commands of this run first, so only one kind is let through.
          const accept = typeof ask.command !== 'string' || /^node [\w.]+$/.test(ask.command);
          asked.push(
            `${question.name}: ${JSON.stringify(ask.command ?? ask.path)}${accept ? '' : ' (refused)'}`,
          );
          return Promise.resolve({ accept });
        },
      });

      const ran = outcome.invocations.map((one) => `${one.name} ${one.state}`);
      process.stderr.write(
        `live asked:\n  ${asked.join('\n  ')}\nlive tools: ${ran.join(', ')}\nlive end: ${JSON.stringify(outcome.end)}\nlive usage: ${JSON.stringify(usage)}\n`,
      );
      // Proven here as well, apart from what the model says it saw, by
      // the check as it was written: the model may not pass by changing it.
      const proof = await runCommand({
        command: 'node check.js',
        cwd: folder,
        env: commandEnv(),
        timeoutMs: 30_000,
        maxOutputBytes: 4000,
        signal: new AbortController().signal,
      });

      expect(outcome.end).toEqual({ kind: 'reply', reason: 'end' });
      expect(readFileSync(join(folder, 'check.js'), 'utf8')).toBe(CHECK);
      expect(proof).toMatchObject({ ended: 'exited', exitCode: 0 });
      expect(ran.filter((one) => one.startsWith('run_command')).length).toBeGreaterThanOrEqual(2);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});
