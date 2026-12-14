/* Exact type assertions for the corpus: `type T = Expect<Equal<typeof x, string>>` compiles only when x is a string,
 * so a file checks what a program observes, not only that it compiles. */
export type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
export type Expect<T extends true> = T;
