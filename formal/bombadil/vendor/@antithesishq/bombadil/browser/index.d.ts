import { CustomAction, type ActionGenerator, type Cell, type JSON, type Tree } from "@antithesishq/bombadil";
import { Range, StringGenerator } from "@antithesishq/bombadil/actions";
/** A point in viewport coordinates. */
export type Point<Number = number> = {
    x: Number;
    y: Number;
};
/** An action the browser driver performs, with concrete values. */
export type Action<Number = number, String = string> = CustomAction<JSON[]> | "Back" | "Forward" | "Reload" | "Wait" | {
    Click: {
        fingerprint: Fingerprint;
        point: Point<Number>;
    };
} | {
    DoubleClick: {
        fingerprint: Fingerprint;
        point: Point<Number>;
        /**
         * @deprecated has no effect
         */
        delayMillis?: Range;
    };
} | {
    Hover: {
        fingerprint: Fingerprint;
        point: Point<Number>;
    };
} | {
    TypeText: {
        text: String;
        /**
         * @deprecated has no effect
         */
        delayMillis?: Range;
    };
} | {
    PressKey: {
        code: number;
        shift?: boolean;
        ctrl?: boolean;
        alt?: boolean;
        meta?: boolean;
    };
} | {
    Scroll: {
        origin: Point<Number>;
        delta: Point<Number>;
    };
} | {
    SetFileInputFiles: {
        selector: string;
        files: string[];
    };
} | {
    MouseDrag: {
        from: Point;
        to: Point;
        steps: Number;
        delayMillis: Number;
    };
} | {
    SetViewport: {
        width: Number;
        height: Number;
    };
};
/** An action with ranges and string generators as parameters. */
export type ActionTemplate = Action<Range, StringGenerator> | {
    /** @deprecated use `Scroll` with a negative `delta.y` */
    ScrollUp: {
        origin: Point;
        distance: Range;
    };
} | {
    /** @deprecated use `Scroll` with a positive `delta.y` */
    ScrollDown: {
        origin: Point;
        distance: Range;
    };
};
/** The page state that extractors read. */
export interface State {
    document: HTMLDocument;
    window: Window;
    navigationHistory: {
        back: NavigationEntry[];
        current: NavigationEntry;
        forward: NavigationEntry[];
    };
    errors: {
        uncaughtExceptions: {
            /** Microseconds since the Unix epoch. */
            timestamp: number | null;
            text: string;
            line: number;
            column: number;
            url: string | null;
            remote_object: {
                type_name: string;
                subtype: string | null;
                class_name: string | null;
                description: string | null;
                value: unknown;
            } | null;
            stacktrace: {
                name: string;
                line: number;
                column: number;
                url: string;
            }[] | null;
        }[];
    };
    console: ConsoleEntry[];
    lastAction: Action | null;
    resources: Resources;
    /**
     * The media queries of the page's stylesheets, one per distinct query text,
     * sorted by text. Includes cross-origin stylesheets.
     */
    mediaQueries: MediaQuery[];
}
/** A media query from the page's stylesheets. */
export interface MediaQuery {
    /** The query as written, like `screen and (min-width: 600px)`. */
    text: string;
    /** Whether the query matches right now. */
    active: boolean;
    /**
     * The features the query compares to a value. For range syntax like
     * `(400px <= width < 2000px)` the browser reports only the last value, and
     * not the comparison.
     */
    expressions: MediaExpression[];
}
/** A media feature comparison in a media query. */
export interface MediaExpression {
    /** The feature name, like `min-width` or `width`. */
    feature: string;
    value: number;
    unit: string;
    /** The value as CSS pixels, when it is a length. */
    pixels: number | null;
}
/**
 * Per-state page metrics from Chrome DevTools `Performance.getMetrics`. Times
 * are floating-point seconds.
 */
export interface Resources {
    js_heap_used: number;
    js_heap_total: number;
    dom_nodes: number;
    documents: number;
    js_event_listeners: number;
    layout_objects: number;
    timestamp: number;
    thread_time: number;
    task_duration: number;
    script_duration: number;
}
/** An entry in the navigation history. */
export type NavigationEntry = {
    id: number;
    title: string;
    url: string;
};
/**
 * One frame of a JavaScript call stack. `line` and `column` start at 0 and
 * point into the script as the browser loaded it. That is the instrumented
 * script, unless instrumentation is off.
 */
export type CallFrame = {
    name: string;
    line: number;
    column: number;
    url: string;
};
/**
 * A `console.warn` or `console.error` call. `timestamp` is in microseconds
 * since the Unix epoch. `stackTrace` starts at the innermost frame and holds at
 * most 32 frames. A state keeps at most 256 frames per level, and entries
 * logged after that have no stack trace.
 */
export type ConsoleEntry = {
    timestamp: number;
    level: "warning" | "error";
    args: JSON[];
    stackTrace: CallFrame[] | null;
};
/** Creates a cell whose value is extracted from each captured state. */
export declare function extract<T extends JSON>(query: (state: State) => T): Cell<T>;
/**
 * Creates an action generator from the templates possible in the current state.
 */
export declare function actions(generate: () => Tree<ActionTemplate> | ActionTemplate[]): ActionGenerator<ActionTemplate>;
/** Combines actions and generators, each with a relative weight. */
export declare function weighted(value: [number, ActionTemplate | ActionGenerator<ActionTemplate>][]): ActionGenerator<ActionTemplate>;
/**
 * Register a new custom action, returning a function used to create
 * action templates in generators. Name must be unique.
 *
 * The first two parameters to the handler are `Document` and `Window`, and then
 * any arguments passed to the function.
 */
export declare function registerCustomAction<Args extends JSON[]>(name: string, handler: (document: Document, window: Window, ...args: Args) => Promise<void>): (...args: Args) => ActionTemplate;
/**
 * DOM element fingerprint. String fields are either non-blank or `null`, and
 * `structuralPath` is set iff all other nullable fields are `null`. Ids
 * generated by React's `useId` are left out (`null`).
 */
export type Fingerprint = {
    testId: string | null;
    /** The `id` attribute, or `null` when it looks generated by a framework. */
    id: string | null;
    role: string | null;
    accessibleName: string | null;
    tag: string;
    href: string | null;
    nameAttr: string | null;
    placeholder: string | null;
    inputType: string | null;
    textContent: string | null;
    structuralPath: string | null;
};
/** Computes an element's fingerprint. */
export declare function getFingerprint(element: Element): Fingerprint;
//# sourceMappingURL=index.d.ts.map