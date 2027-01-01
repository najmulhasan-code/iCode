/** Whether the person asked for less motion, in the system or in VS Code. */
export function wantsStillness(): boolean {
  return (
    matchMedia('(prefers-reduced-motion: reduce)').matches ||
    document.querySelector('.vscode-reduce-motion') !== null
  );
}
