/** The unit of a duration passed to `.within`. */
export type TimeUnit = "milliseconds" | "seconds";
/**
 * Whether a cell is part of the state key:
 *
 * - `excluded`: never in the key, but its snapshot is still recorded.
 * - `default`: available to Quest's key selection. Built-in extractors use
 *   this.
 * - `included`: always in the key, because the user asked for it with
 *   `extract`.
 */
export type StateKeyBehavior = "excluded" | "default" | "included";
/** A value that changes with the state being checked. */
export interface Cell<T> {
    get current(): T;
    update(snapshot: T): void;
    /**
     * Creates a new cell by mapping `f` over the value of this cell.
     */
    map<U extends JSON>(f: (value: T) => U): Cell<U>;
    setStateKeyBehavior(behavior: StateKeyBehavior): this;
}
/** A JSON-serializable value. */
export type JSON = string | number | boolean | null | JSON[] | {
    [key: string | number | symbol]: JSON;
} | {
    toJSON(): JSON;
};
/** A cell backed by an extractor. Created by `extract`. */
export declare class ExtractorCell<T extends JSON, S> implements Cell<T> {
    private runtime;
    private extract;
    name: string | null;
    stateKeyBehavior: StateKeyBehavior;
    readonly index: number;
    private snapshot;
    constructor(runtime: Runtime<S>, extract: (state: S) => T);
    update(snapshot: T): void;
    get current(): T;
    named(name: string): this;
    setStateKeyBehavior(behavior: StateKeyBehavior): this;
    /**
     * Creates a new extractor cell by mapping `f` over this cell's value.
     */
    map<U extends JSON>(f: (value: T) => U): ExtractorCell<U, S>;
    /**
     * Runs the extractor and updates its cached value.
     */
    run(state: S): T;
}
/** A custom action's name and handler. Created by `registerCustomAction`. */
export declare class RegisteredCustomAction<Args extends JSON[]> {
    name: string;
    run: (...args: Args) => Promise<void>;
    constructor(name: string, run: (...args: Args) => Promise<void>);
}
type RunExtractorResult = {
    index: number;
    name: string | null;
    value: JSON;
    excluded: boolean;
};
/** Holds a specification's extractors and custom actions. */
export declare class Runtime<S> {
    extractors: ExtractorCell<any, S>[];
    private extractingDepth;
    private tracking;
    private accesses;
    private customActions;
    registerExtractor(cell: ExtractorCell<any, S>): number;
    /**
     * Names `value` if it is one of this runtime's cells and has no name yet.
     * The bundle calls this with every top-level `const` bound to a call, so
     * it finds the cell by identity and reads nothing from any other value.
     */
    nameExtractor<T>(name: string, value: T): T;
    startTracking(): void;
    stopTracking(): number[];
    recordAccess(index: number): void;
    runExtractors(state: S): RunExtractorResult[];
    checkNotExtracting(): void;
    registerCustomAction<Args extends JSON[]>(action: RegisteredCustomAction<Args>): void;
    runCustomAction(name: string, args: unknown[]): Promise<void>;
}
export {};
//# sourceMappingURL=internal.d.ts.map