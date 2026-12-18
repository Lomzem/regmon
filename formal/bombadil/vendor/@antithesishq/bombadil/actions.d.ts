import type { Cell } from "@antithesishq/bombadil/internal";
/** A weighted tree with values at its leaves. Bombadil picks one leaf. */
export type Tree<T> = {
    value: T;
} | {
    branches: [number, Tree<T>][];
};
/** A tree that holds a single value. */
export declare function leaf<T>(value: T): Tree<T>;
/** A tree of weighted subtrees. Weights are integers from 0 to 65535. */
export declare function branch<T>(branches: [number, Tree<T>][]): Tree<T>;
/**
 * A generator of action templates. Instances of this type
 * is what you need to export from your specification module
 * in order for Bombadil to register your generators.
 */
export declare class ActionGenerator<A> {
    generate: () => Tree<A>;
    constructor(generate: () => Tree<A>);
    /** Transforms every action, keeping weights intact. */
    map<B>(f: (action: A) => B): ActionGenerator<B>;
    /** Keeps only the actions matching the predicate. */
    filter<B extends A>(predicate: (action: A) => action is B): ActionGenerator<B>;
    filter(predicate: (action: A) => boolean): ActionGenerator<A>;
    /** Runs this generator only while the condition holds. */
    when(condition: boolean | Cell<boolean> | (() => boolean)): ActionGenerator<A>;
    /** Replaces every action with an array of actions or a generator. */
    flatMap<R extends readonly unknown[] | ActionGenerator<unknown>>(f: (action: A) => R): ActionGenerator<Flattened<R>>;
}
/** The action type produced by a `flatMap` callback returning `R`. */
export type Flattened<R> = R extends ActionGenerator<infer B> ? B : R extends readonly (infer B)[] ? B : never;
/** The discriminant in `A`, like `"Click"` or `"Back"`. */
export type ActionDiscriminant<A> = A extends string ? A : keyof A;
/** The actions in `A` of discriminant `D`. */
export type ActionOfDiscriminant<A, D> = Extract<A, D> | Extract<A, Record<D & string, unknown>>;
/** Checks whether the action has the given discriminant and narrows the type if so. */
export declare function isAction<A extends string | object, D extends ActionDiscriminant<A>>(action: A, discriminant: D): action is ActionOfDiscriminant<A, D> & A;
/**
 * Creates an action generator from the templates possible in the current state.
 */
export declare function actions<A>(generate: () => Tree<A> | A[]): ActionGenerator<A>;
/** Combines actions and generators, each with a relative weight. */
export declare function weighted<A>(value: [number, A | ActionGenerator<A>][]): ActionGenerator<A>;
/** A number, or an inclusive `[min, max]` range to pick from. */
export type Range = number | [number, number];
/**
 * Generates a random Unicode string within the given length range.
 */
export type TextGenerator = {
    Text: Range;
};
/**
 * Generates a string based on one or more charsets.
 */
export type CharSetStringGenerator = {
    CharSet: CharSet.Entries;
};
/**
 * Generates a string based on a regular expression. Uses
 * Rust [regex](https://docs.rs/regex/latest/regex/) semantics.
 */
export type RegexpStringGenerator = {
    Regexp: string;
};
/** Generates a string to be used as a parameter in an action. */
export type StringGenerator = "Email" | TextGenerator | CharSetStringGenerator | RegexpStringGenerator;
/**
 * Encodes character ranges or literal strings for use in action templates,
 * where Bombadil will generate concrete strings based on the charsets.
 */
export declare namespace CharSet {
    /**
     * A `Range` is an inclusive range of Unicode code points and generates one
     * character. It never generates a surrogate (`0xd800` to `0xdfff`), and a
     * range of only surrogates is an error.
     */
    type Entry = {
        Range: Range;
    } | {
        Literal: string;
    };
    namespace Entry {
        /** Checks whether the entry has the given discriminant. */
        function is<D extends "Range" | "Literal">(entry: Entry, discriminant: D): entry is Extract<Entry, Record<D, unknown>>;
    }
    /** The entries of a charset. */
    type Entries = Entry[];
    /** The characters with code points from `from` to `to`, inclusive. */
    function fromRange(from: number, to: number): CharSet.Entries;
    /** The given strings, each used whole. */
    function fromLiterals(...literals: string[]): CharSet.Entries;
    /** The entries of all the given sets. */
    function union(...sets: CharSet.Entries[]): CharSet.Entries;
    /** Checks whether the string generator is a charset. */
    function is(generator: StringGenerator): generator is CharSetStringGenerator;
}
//# sourceMappingURL=actions.d.ts.map