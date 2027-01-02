import type { CommandWords } from './commandLine.js';

// The danger list: the commands that are asked about every time.

/**
 * Programs whose every use is on the danger list: they delete, change
 * what a computer runs as or whether it runs, end other programs, or send
 * and fetch over the network. What they do cannot be taken back, or
 * reaches beyond this computer.
 */
const DANGEROUS = new Set([
  ...['rm', 'rmdir', 'unlink', 'shred', 'truncate', 'del', 'erase', 'rd'],
  ...['remove-item', 'ri', 'clear-content', 'clc', 'clear-item', 'cli', 'clear-recyclebin'],
  ...['sudo', 'su', 'doas', 'runas', 'pkexec'],
  ...['shutdown', 'reboot', 'halt', 'poweroff', 'stop-computer', 'restart-computer'],
  ...['format', 'format-volume', 'clear-disk', 'diskpart', 'dd', 'mkfs', 'fdisk', 'diskutil'],
  ...['kill', 'killall', 'pkill', 'taskkill', 'stop-process', 'spps'],
  ...['curl', 'wget', 'invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm', 'scp', 'ssh'],
  ...['sftp', 'rsync', 'nc', 'ncat', 'certutil', 'bitsadmin', 'start-bitstransfer', 'robocopy'],
  ...['gh', 'crontab', 'reg', 'schtasks'],
]);

const DANGEROUS_COMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  git: new Set(['push', 'reset', 'clean', 'rebase', 'filter-branch', 'restore', 'rm']),
  npm: new Set(['publish', 'unpublish', 'deprecate']),
  vsce: new Set(['publish', 'unpublish']),
  ovsx: new Set(['publish', 'unpublish']),
  twine: new Set(['upload']),
  poetry: new Set(['publish']),
  uv: new Set(['publish']),
  gem: new Set(['push', 'yank']),
  dotnet: new Set(['push', 'delete']),
  mvn: new Set(['deploy']),
  mvnw: new Set(['deploy']),
  gradle: new Set(['publish']),
  gradlew: new Set(['publish']),
  vercel: new Set(['deploy', '--prod']),
  netlify: new Set(['deploy']),
  firebase: new Set(['deploy']),
  wrangler: new Set(['deploy', 'publish']),
  pnpm: new Set(['publish']),
  yarn: new Set(['publish', 'npm']),
  bun: new Set(['publish']),
  cargo: new Set(['publish', 'yank']),
  docker: new Set(['push', 'rm', 'rmi', 'prune', 'kill', 'down']),
  podman: new Set(['push', 'rm', 'rmi', 'prune', 'kill', 'down']),
};

/** Programs that run a tool of a package, or a script or target of the project, by its name. */
const RUN_BY_NAME = new Set([
  ...['npx', 'pnpx', 'bunx', 'uvx', 'pipx', 'npm', 'pnpm', 'yarn', 'bun', 'deno', 'poetry', 'uv'],
  ...['python', 'python3', 'py', 'make', 'just', 'task'],
]);

/** The usual names of a script that publishes or deploys, such as `deploy:prod`. */
const RELEASING = /^(deploy|release|publish)([:_.-]|$)/i;

/** Options of git that take the next word as their value. */
const GIT_VALUED = new Set([
  ...['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--config-env', '--attr-source'],
  ...['--exec-path', '--super-prefix'],
]);

/** Shells, which run a command of their own when given one as text. */
export const SHELLS = new Set([
  ...['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'pwsh', 'powershell', 'cmd'],
]);

/** Programs that run the command given after them. */
const RUN_ANOTHER = new Set([
  ...['env', 'nohup', 'nice', 'ionice', 'timeout', 'xargs', 'stdbuf', 'watch', 'busybox'],
  ...['setsid', 'chroot', 'flock', 'caffeinate', 'forfiles', 'wsl'],
]);

/**
 * The name of a program as a system finds it: without its folder, without
 * an ending that Windows runs, and in small letters, since Windows and the
 * usual disk of a Mac find a program in any case.
 */
export function programName(word: string): string {
  const name = word.slice(Math.max(word.lastIndexOf('/'), word.lastIndexOf('\\')) + 1);
  return name.toLowerCase().replace(/\.(exe|cmd|bat|com|ps1)$/, '');
}

/** Whether an option, in small letters, hands a shell a command as text. PowerShell takes the start of a name for the whole. */
function givesCommand(shell: string, option: string): boolean {
  if (shell === 'cmd') {
    // Its switches may stand together in one word: `/d/c`.
    return /\/[ck]/.test(option);
  }
  if (shell === 'pwsh' || shell === 'powershell') {
    return (
      option.length > 1 &&
      option.startsWith('-') &&
      ('-command'.startsWith(option) || '-encodedcommand'.startsWith(option) || option === '-ec')
    );
  }
  return /^-[a-z]*c[a-z]*$/.test(option);
}

function alwaysDangerous(name: string): boolean {
  return DANGEROUS.has(name) || name.startsWith('mkfs.');
}

export function dangerousGit(rest: readonly string[]): boolean {
  // A setting given for one run can name another command, or a program, by a name of its own.
  if (rest.some((word) => /^alias\./i.test(word) || word.startsWith('--config-env'))) {
    return true;
  }
  // The command of git is the first word after its own options.
  let at = 0;
  while (at < rest.length && (rest[at] ?? '').startsWith('-')) {
    at += GIT_VALUED.has(rest[at] ?? '') ? 2 : 1;
  }
  const command = (rest[at] ?? '').toLowerCase();
  const after = rest.slice(at + 1);
  const has = (...words: string[]): boolean => after.some((word) => words.includes(word));
  const short = (letter: string): boolean =>
    after.some((word) => /^-[a-zA-Z]+$/.test(word) && word.includes(letter));
  return (
    (DANGEROUS_COMMANDS.git?.has(command) ?? false) ||
    (command === 'branch' &&
      (short('D') || ((short('d') || has('--delete')) && (short('f') || has('--force'))))) ||
    (command === 'stash' && has('drop', 'clear')) ||
    (command === 'checkout' && (short('f') || has('--force', '--', '.'))) ||
    (command === 'switch' && (short('f') || has('--force', '--discard-changes'))) ||
    (command === 'tag' && (short('d') || has('--delete'))) ||
    (command === 'worktree' && has('remove')) ||
    (command === 'update-ref' && (short('d') || has('--delete'))) ||
    (command === 'reflog' && has('expire', 'delete'))
  );
}

/**
 * Such a command is asked about every time: allowed for good once, it would run
 * unasked in every later chat of the folder.
 */
export function dangerous(words: CommandWords, nested = false): boolean {
  const word = words[0] ?? '';
  const name = programName(word);
  // The Windows shell ends the name of its own command at a slash or a comma: `rd/s/q` is `rd`.
  const stuck = /^[^/\\,;=]+(?=[/,;=])/.exec(word)?.[0].toLowerCase();
  if (alwaysDangerous(name) || (stuck !== undefined && alwaysDangerous(stuck))) {
    return true;
  }
  const rest = words.slice(1);
  if (name === 'find') {
    return rest.some((one) => ['-delete', '-exec', '-execdir', '-ok', '-okdir'].includes(one));
  }
  if (name === 'git') {
    return dangerousGit(rest);
  }
  // A shell given a command as text runs what cannot be read here.
  if (SHELLS.has(name)) {
    return rest.some((one) => givesCommand(name, one.toLowerCase()));
  }
  // What runs the command after it is as dangerous as that command, wherever it starts.
  // Each start is looked at once: one that is such a program again is covered by the starts after it.
  if (RUN_ANOTHER.has(name)) {
    return !nested && rest.some((_, at) => dangerous(rest.slice(at), true));
  }
  return (
    hasDangerousCommand(words) ||
    (RUN_BY_NAME.has(name) &&
      rest.some((one, at) => RELEASING.test(one) || hasDangerousCommand(rest.slice(at))))
  );
}

/** A dangerous command of a program anywhere among its words is enough: it asks more often, never less. */
function hasDangerousCommand([word = '', ...rest]: readonly string[]): boolean {
  // A package can be named with its version: `vsce@latest`.
  const name = programName(word).replace(/@.*$/, '');
  const commands = Object.hasOwn(DANGEROUS_COMMANDS, name) ? DANGEROUS_COMMANDS[name] : undefined;
  return commands !== undefined && rest.some((one) => commands.has(one.toLowerCase()));
}
