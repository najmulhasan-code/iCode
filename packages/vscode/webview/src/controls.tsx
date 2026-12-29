import type { ReactNode } from 'react';

/** One of VS Code's own icons. */
export function Icon({ name, className = '' }: { name: string; className?: string }): ReactNode {
  return <span aria-hidden="true" className={`codicon codicon-${name} ${className}`} />;
}

export function IconButton({
  label,
  icon,
  onClick,
  disabled,
}: {
  label: string;
  icon: string;
  onClick: () => void;
  disabled?: boolean;
}): ReactNode {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled === true}
      onClick={onClick}
      className="icon-button flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--vscode-icon-foreground)] disabled:cursor-default disabled:opacity-40"
    >
      <Icon name={icon} />
    </button>
  );
}
