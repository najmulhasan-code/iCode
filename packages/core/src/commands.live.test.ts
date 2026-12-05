import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { type LoopEvent, runTurn } from './agentLoop.js';
import { createAnthropicModel } from './anthropic.js';
import { openBuiltinTools } from './builtinTools.js';
import { runCommand } from './commandRunner.js';

// This test calls the real Anthropic API and costs a small amount of money.
// It gives the model a small project whose check fails, with the tools of
// iCode, and asks it to correct the project and prove it by running the
// check. Every question a person would be asked is accepted here. It is
// skipped unless both variables are set:
//
//   ICODE_LIVE_TESTS=1 ANTHROPIC_API_KEY=<key> npx vitest run packages/core/src/commands.live.test.ts
const apiKey = process.env.ANTHROPIC_API_KEY ?? '';
const enabled = process.env.ICODE_LIVE_TESTS === '1' && apiKey !== '';

const folder = mkdtempSync(join(tmpdir(), 'icode-live-'));
afterAll(() => {
  rmSync(folder, { recursive: true, force: true });
});

describe.skipIf(!enabled)('the model with the tool that runs a command', () => {
  it('corrects a failing check and proves it by running it', { timeout: 600_000 }, async () => {
    writeFileSync(
      join(folder, 'add.js'),
      'exports.add = function add(a, b) {\n  return a - b;\n};\n',
    );
    writeFileSync(
      join(folder, 'check.js'),
      [
        "const { add } = require('./add.js');",
        'const got = add(2, 3);',
        'if (got !== 5) {',
        "  console.error('add(2, 3) gave ' + got + ', expected 5');",
        '  process.exit(1);',
        '}',
        "console.log('all checks passed');",
        '',
      ].join('\n'),
    );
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
      model: createAnthropicModel({ apiKey }),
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
        asked.push(`${question.name}: ${JSON.stringify(ask.command ?? ask.path)}`);
        return Promise.resolve({ accept: true });
      },
    });

    const ran = outcome.invocations.map((one) => `${one.name} ${one.state}`);
    process.stderr.write(
      `live asked:\n  ${asked.join('\n  ')}\nlive tools: ${ran.join(', ')}\nlive end: ${JSON.stringify(outcome.end)}\nlive usage: ${JSON.stringify(usage)}\n`,
    );
    // Proven here as well, apart from what the model says it saw.
    const proof = await runCommand({
      command: 'node check.js',
      cwd: folder,
      env: process.env,
      timeoutMs: 30_000,
      maxOutputBytes: 4000,
      signal: new AbortController().signal,
    });

    expect(outcome.end).toEqual({ kind: 'reply', reason: 'end' });
    expect(proof).toMatchObject({ ended: 'exited', exitCode: 0 });
    expect(readFileSync(join(folder, 'add.js'), 'utf8')).toContain('a + b');
    expect(ran.filter((one) => one.startsWith('run_command')).length).toBeGreaterThanOrEqual(2);
    expect(ran).toContain('edit_file succeeded');
  });
});
