import { ExtractorCell, type JSON, type TimeUnit } from "@antithesishq/bombadil/internal";
import { type Tree, type ActionGenerator } from "@antithesishq/bombadil/actions";
export { type Cell, type JSON, type StateKeyBehavior, type TimeUnit, } from "@antithesishq/bombadil/internal";
export { ActionGenerator, type Tree } from "@antithesishq/bombadil/actions";
/**
 * Creates a cell whose value is extracted from each captured state. Prefer the
 * driver module's export.
 */
export declare function extract<S, T extends JSON>(query: (state: S) => T): ExtractorCell<T, S>;
/**
 * Creates an action generator from the templates possible in the current state.
 * Prefer the driver module's export.
 */
export declare function actions<A>(generate: () => Tree<A> | A[]): ActionGenerator<A>;
/**
 * Identifies a custom action and provides it with its arguments.
 * This base action might not be supported by all drivers.
 */
export type CustomAction<Args> = {
    Custom: {
        name: string;
        args: Args;
    };
};
/**
 * Register a new custom action, returning a function used to create
 * action templates in generators. Name must be unique. Prefer using
 * the export from the driver module, which has more a specific type.
 */
export declare function registerCustomAction<Args extends JSON[]>(name: string, handler: (...args: Args) => Promise<void>): (...args: Args) => CustomAction<Args>;
/**
 * Combines actions and generators, each with a relative weight. Prefer the
 * driver module's export.
 */
export declare function weighted<A>(value: [number, A | ActionGenerator<A>][]): ActionGenerator<A>;
/**
 * A temporal logic formula. Bombadil checks exported formulas as properties.
 */
export declare class Formula {
    /** Negates this formula. */
    not(): Formula;
    /** Holds when both this formula and `that` hold. */
    and(that: IntoFormula): Formula;
    /** Holds when this formula or `that` holds. */
    or(that: IntoFormula): Formula;
    /** Holds when this formula does not hold, or `that` holds. */
    implies(that: IntoFormula): Formula;
}
/** The result of a condition in one state. Created by `now`. */
export declare class Pure extends Formula {
    private pretty;
    value: boolean;
    constructor(pretty: string, value: boolean);
    toString(): string;
}
/** The conjunction of two formulas. Created by `Formula.and`. */
export declare class And extends Formula {
    left: Formula;
    right: Formula;
    constructor(left: Formula, right: Formula);
    toString(): string;
}
/** The disjunction of two formulas. Created by `Formula.or`. */
export declare class Or extends Formula {
    left: Formula;
    right: Formula;
    constructor(left: Formula, right: Formula);
}
/** An implication between two formulas. Created by `Formula.implies`. */
export declare class Implies extends Formula {
    left: Formula;
    right: Formula;
    constructor(left: Formula, right: Formula);
    toString(): string;
}
/** The negation of a formula. Created by `not` and `Formula.not`. */
export declare class Not extends Formula {
    subformula: Formula;
    constructor(subformula: Formula);
    toString(): string;
}
/** A formula about the next captured state. Created by `next`. */
export declare class Next extends Formula {
    subformula: Formula;
    constructor(subformula: Formula);
    toString(): string;
}
/** A formula about this state and every future state. Created by `always`. */
export declare class Always extends Formula {
    boundMillis: number | null;
    subformula: Formula;
    constructor(boundMillis: number | null, subformula: Formula);
    /** Limits the formula to the given duration. */
    within(n: number, unit: TimeUnit): Formula;
    toString(): string;
}
/** A formula about this state or some future state. Created by `eventually`. */
export declare class Eventually extends Formula {
    boundMillis: number | null;
    subformula: Formula;
    constructor(boundMillis: number | null, subformula: Formula);
    /** Sets the deadline for the subformula to hold. */
    within(n: number, unit: TimeUnit): Formula;
    toString(): string;
}
/** A lazily evaluated formula. Created by `now`. */
export declare class Thunk extends Formula {
    private pretty;
    apply: () => Formula;
    constructor(pretty: string, apply: () => Formula);
    toString(): string;
}
/** A formula, or a function that returns a boolean or a formula. */
export type IntoFormula = (() => Formula | boolean) | Formula;
/** Negates a formula or a condition. */
export declare function not(value: IntoFormula): Not;
/** Lifts a condition into a formula about the current state. */
export declare function now(x: IntoFormula): Formula;
/** The next captured state must satisfy `x`. */
export declare function next(x: IntoFormula): Formula;
/** This state and every future state must satisfy `x`. */
export declare function always(x: IntoFormula): Always;
/** This state or a future state must satisfy `x`. */
export declare function eventually(x: IntoFormula): Eventually;
//# sourceMappingURL=index.d.ts.map