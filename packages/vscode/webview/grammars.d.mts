interface Named {
  readonly license: string;
  readonly source: string;
}
export declare const LEFT_OUT: Readonly<Record<string, string>>;
export declare function grammarsNamed(text?: string): Map<string, Named>;
export declare function grammarProblems(
  modules: readonly string[],
  named?: ReadonlyMap<string, Named>,
): string[];
export declare function grammars(): { name: string };
