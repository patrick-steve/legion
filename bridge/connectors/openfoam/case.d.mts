// Types for case.mjs (it is plain JavaScript so the npm package can run it).
export declare const APPROVED_TEMPLATES: readonly ["cavity"];
/** What this server is approved to run (the machine's scope). */
export declare const LIMITS: {
    readonly mesh: readonly [5, 200];
    readonly deltaT: readonly [0.00001, 0.1];
    readonly endTime: readonly [0.01, 10];
    readonly lidSpeed: readonly [0.01, 10];
    readonly reynolds: readonly [1, 2000];
};
export type CaseSettings = {
    template: string;
    nx: number;
    ny: number;
    deltaT: number;
    endTime: number;
    lidSpeed: number;
    nu: number;
};
export declare const reynolds: (settings: CaseSettings) => number;
export declare const courant: (settings: Pick<CaseSettings, "lidSpeed" | "deltaT" | "nx" | "ny">, deltaT?: number) => number;
/** Reads case settings from work item text, or explains why it can't run here. */
export declare function parseSettings(text: string): {
    settings: CaseSettings;
} | {
    refusal: string;
};
export declare function describe(settings: CaseSettings): string;
/** Edits the tutorial's dictionaries to the requested settings. */
export declare function editCase(files: {
    blockMeshDict: string;
    controlDict: string;
    transportProperties: string;
    U: string;
}, settings: CaseSettings): {
    blockMeshDict: string;
    controlDict: string;
    transportProperties: string;
    U: string;
};
export type StepRow = {
    time: number;
    courantMax: number;
    ux?: number;
    uy?: number;
    p?: number;
};
/** Follows an icoFoam log line by line. */
export declare class SolverLog {
    rows: StepRow[];
    courantMax: number;
    version: string | undefined;
    private current;
    line(line: string): void;
    get lastTime(): number;
    /** A run that crashed with Courant > 1 blew up from too large a time step. */
    get diverged(): boolean;
    csv(): string;
}
/** Rounds down to 1, 2 or 5 × 10^k, so suggestions are numbers people type. */
export declare function niceFloor(value: number): number;
/** Two safer time steps: A keeps Courant near 0.8 (faster), B near 0.4 (safest). */
export type Limit = { min?: number; max?: number };
export declare function withinLimit(value: number, limit?: Limit): boolean;
export declare function saferTimeSteps(settings: CaseSettings, limit?: Limit): {
    a: number;
    b: number;
};
/** Reads the reply to the retry question: a new time step, or undefined to stop. */
export declare function readRetryAnswer(answer: string, options: {
    a: number;
    b: number;
}): number | undefined;
/** Reads the cell velocities from an OpenFOAM ascii volVectorField. */
export declare function readVectors(field: string): Array<[number, number]>;
export declare function encodePng(width: number, height: number, rgb: Uint8Array): Buffer;
/**
 * Speed (|U| / lid speed) over the cavity, smooth-shaded, with direction
 * arrows on a coarse grid. The dark bar on top is the moving lid.
 */
export declare function velocityPng(vectors: Array<[number, number]>, nx: number, ny: number, lidSpeed: number, size?: number): Buffer;
/** Settings from the job's values (connector.json). */
export declare function settingsFromValues(values: Record<string, unknown>): { settings: CaseSettings } | { refusal: string };
