export type ComboCatalogMode = 'preview' | 'catalog-only' | 'sales' | 'off';
export declare function resolveComboCatalogMode(env: {nodeEnv?: string; vercelEnv?: string; preview?: string; disabled?: string; salesEnabled?: boolean}): ComboCatalogMode;
export declare function allowsComboCatalogRequest(mode: ComboCatalogMode, method: string, segments: readonly string[], body?: unknown): boolean;
