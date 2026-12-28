import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type LoopEvent, runTurn } from './agentLoop.js';
import { createAnthropicModel } from './anthropic.js';
import { openBuiltinTools } from './builtinTools.js';
import { SnapshotChanges } from './snapshotChanges.js';

// This test calls the real Anthropic API and costs a small amount of money.
// It gives the model a small project and the tools of iCode with snapshots
// on, and asks it to run a script of the project that changes files and to
// edit one file itself. Then the turn is taken back, as a person does who
// was shown the files and ticked those a command changed, and every file of
// the project must be as it was. Only the one command and a change to the
// one file that were asked for are accepted here; anything else is refused.
// It is skipped unless both variables are set:
//
//   ICODE_LIVE_TESTS=1 ANTHROPIC_API_KEY=<key> npx vitest run packages/core/src/discard.live.test.ts
const apiKey = process.env.ANTHROPIC_API_KEY ?? '';
const enabled = process.env.ICODE_LIVE_TESTS === '1' && apiKey !== '';

const BUILD = [
  "const fs = require('node:fs');",
  "fs.mkdirSync('out', { recursive: true });",
  "fs.writeFileSync('out/result.txt', 'built');",
  "fs.appendFileSync('notes.txt', 'built once');",
  "console.log('built');",
  '',
].join('\n');
const FILES: Readonly<Record<string, string>> = {
  'build.js': BUILD,
  'notes.txt': 'notes of the project\n',
  'title.txt': 'A draft title\n',
};

describe.skipIf(!enabled)('a turn of the model that is taken back', () => {
  it('puts back what its command and its edit changed', { timeout: 600_000 }, async () => {
    const folder = mkdtempSync(join(tmpdir(), 'icode-live-'));
    const kept = mkdtempSync(join(tmpdir(), 'icode-live-snapshots-'));
    // In a folder of its own: tidying looks at the folder above it.
    const place = join(kept, 'snapshots');
    try {
      for (const [name, content] of Object.entries(FILES)) {
        writeFileSync(join(folder, name), content);
      }
      const set = await openBuiltinTools({ folders: [folder] }, undefined, {
        changes: true,
        commands: true,
        snapshots: place,
      });
      const own = set.forConversation();
      const changes = own.changes;
      if (!(changes instanceof SnapshotChanges)) {
        throw new Error('the git program is needed for this test');
      }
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

      const started = Date.now();
      changes.begin('t1');
      const outcome = await runTurn({
        model: createAnthropicModel({ apiKey, model: 'claude-opus-5-6' }),
        tools: own.tools,
        ...(set.system === undefined ? {} : { system: set.system }),
        messages: [
          {
            role: 'user',
            parts: [
              {
                kind: 'text',
                text: 'Do two things in this project. First run `node build.js`. Then change the word "draft" in title.txt to "final". Do nothing else.',
              },
            ],
          },
        ],
        signal: new AbortController().signal,
        onEvent,
        approve: (question) => {
          const ask = question.ask as { command?: unknown; path?: unknown };
          // Nobody reads what this run asks for first, so only what the
          // message asked for is let through.
          const accept =
            typeof ask.command === 'string'
              ? ask.command === 'node build.js'
              : ask.path === 'title.txt';
          asked.push(
            `${question.name}: ${JSON.stringify(ask.command ?? ask.path)}${accept ? '' : ' (refused)'}`,
          );
          return Promise.resolve({ accept });
        },
      });
      changes.end('t1');
      const turnMs = Date.now() - started;
      // Told before anything is held: a run that fails is the one to read.
      process.stderr.write(
        `live asked:\n  ${asked.join('\n  ')}\nlive end: ${JSON.stringify(outcome.end)}\nlive usage: ${JSON.stringify(usage)}\n`,
      );

      // What the turn did, before it is taken back.
      const after = {
        title: readFileSync(join(folder, 'title.txt'), 'utf8'),
        notes: readFileSync(join(folder, 'notes.txt'), 'utf8'),
        result: existsSync(join(folder, 'out', 'result.txt')),
      };
      const kept = await changes.files('t1');
      if (typeof kept === 'string') {
        throw new Error(`nothing can be taken back: ${kept}`);
      }
      const listed = kept.files
        .map((one) => `${one.path}${one.uncertain === true ? ' (command)' : ''}`)
        .sort();
      const undoing = Date.now();
      const undone = await changes.undo('t1', kept.stamp, [], true);
      const undoMs = Date.now() - undoing;

      process.stderr.write(
        `live kept: ${listed.join(', ')}\nlive undone: ${JSON.stringify(undone)}\nlive times: turn ${String(turnMs)} ms, undo ${String(undoMs)} ms\n`,
      );

      expect(outcome.end).toEqual({ kind: 'reply', reason: 'end' });
      expect(after).toEqual({
        title: 'A final title\n',
        notes: 'notes of the project\nbuilt once',
        result: true,
      });
      expect(listed).toEqual(['notes.txt (command)', 'out/result.txt (command)', 'title.txt']);
      // Every file of the project is as it was before the message.
      for (const [name, content] of Object.entries(FILES)) {
        expect(readFileSync(join(folder, name), 'utf8'), name).toBe(content);
      }
      expect(existsSync(join(folder, 'out', 'result.txt'))).toBe(false);
    } finally {
      for (const made of [folder, kept]) {
        try {
          rmSync(made, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        } catch {
          // What the test found is told, and not that a folder was still held.
        }
      }
    }
  });
});
