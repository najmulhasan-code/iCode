export declare const LEFT_OUT: Readonly<Record<string, string>>;
export declare function grammarsNamed(text?: string): Map<string, string>;
export declare function grammarProblems(
  modules: readonly string[],
  named?: ReadonlyMap<string, string>,
): string[];
export declare function grammars(): { name: string };
