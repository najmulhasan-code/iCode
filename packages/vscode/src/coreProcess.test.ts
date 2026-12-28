import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CoreErrorCode, type InitializeResult } from '@icode/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { CoreProcess } from './coreProcess';

const cores: CoreProcess[] = [];
afterEach(() => {
  for (const core of cores.splice(0)) {
    core.dispose();
  }
});

/** A CoreProcess that runs the built core. */
function createCore(): { core: CoreProcess; logged: string[] } {
  const logged: string[] = [];
  const core = new CoreProcess({
    corePath: require.resolve('@icode/core'),
    clientVersion: '0.0.0',
    log: (text) => logged.push(text),
    onNotification: () => undefined,
  });
  cores.push(core);
  return { core, logged };
}

// These tests start a real core process, which takes about a second by
// itself and several when every other test runs beside it.
describe('CoreProcess', { timeout: 30_000 }, () => {
  it('starts the core and completes the handshake', async () => {
    const { core } = createCore();
    const session = await core.session();

    expect(session.generation).toBe(1);
    // The same running core is handed out again.
    expect(await core.session()).toBe(session);
  });

  it('starts the core without storage when the place for it cannot be said, and names no path', async () => {
    const logged: string[] = [];
    const core = new CoreProcess({
      corePath: require.resolve('@icode/core'),
      clientVersion: '0.0.0',
      log: (text) => logged.push(text),
      onNotification: () => undefined,
      storage: () => Promise.reject(new Error('EACCES: a-private-place')),
    });
    cores.push(core);

    expect((await core.session()).generation).toBe(1);
    expect(logged.join(' ')).toContain('the core is given no storage');
    expect(logged.join(' ')).not.toContain('a-private-place');
  });

  it('hands on what the core says of itself, with the shell that commands run in', async () => {
    const told: InitializeResult[] = [];
    const folder = await mkdtemp(join(tmpdir(), 'icode-shell-'));
    const core = new CoreProcess({
      corePath: require.resolve('@icode/core'),
      clientVersion: '0.0.0',
      log: () => undefined,
      onNotification: () => undefined,
      workspace: () => ({ folders: [folder] }),
      onReady: (result) => told.push(result),
    });
    cores.push(core);
    await core.session();

    expect(told).toHaveLength(1);
    expect(told[0]?.tools).toContain('run_command');
    expect(told[0]?.shell).toMatch(/^(PowerShell|cmd|bash|zsh|sh)$/);
    await core.stop();
    await rm(folder, { recursive: true, force: true });
  });

  it('answers requests through the connection it hands out', async () => {
    const { core } = createCore();
    const { connection } = await core.session();

    // No model has been chosen, so the core refuses in its own words.
    await expect(
      connection.request('chat/send', { conversationId: 'none', text: 'hi' }),
    ).rejects.toMatchObject({ name: 'RpcError', code: CoreErrorCode.ModelNotSet });
  });

  it('stops the running core when asked, and starts a new one at the next request', async () => {
    const { core } = createCore();
    expect((await core.session()).generation).toBe(1);

    await core.stop();
    // A second stop finds nothing running and returns at once.
    await core.stop();

    expect((await core.session()).generation).toBe(2);
  });

  it('closes the core in order: it ends by itself once its input ends', async () => {
    const { core, logged } = createCore();
    await core.session();

    await core.close(20_000);

    // Ended by itself, with code 0: ended by force it would have no code.
    expect(logged).toContain('the core exited with code 0');
    await expect(core.session()).rejects.toThrow('iCode is shutting down');
  });

  it('is not ended by force when disposed while it closes in order, as VS Code does', async () => {
    const { core, logged } = createCore();
    await core.session();

    const closing = core.close(20_000);
    core.dispose();
    await closing;

    expect(logged).toContain('the core exited with code 0');
  });

  it('does not start a core once it has been disposed', async () => {
    const { core, logged } = createCore();
    core.dispose();

    await expect(core.session()).rejects.toThrow('shutting down');
    expect(logged).toEqual([]);
  });

  it('rejects a start that is still in progress when it is disposed', async () => {
    const { core } = createCore();
    const starting = core.session();
    core.dispose();

    await expect(starting).rejects.toThrow('shutting down');
    await expect(core.session()).rejects.toThrow('shutting down');
  });

  it('rejects a request that is waiting when it is disposed', async () => {
    const { core } = createCore();
    const { connection } = await core.session();
    // The core never answers this before it is stopped.
    const waiting = connection.request('model/set', { provider: 'anthropic', apiKey: 'x' });
    core.dispose();

    await expect(
      Promise.race([waiting, connection.request('chat/send', { text: 'hi' })]),
    ).rejects.toThrow();
  });
});
