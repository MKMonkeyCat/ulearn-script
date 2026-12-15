const globalScope = globalThis as typeof globalThis & {
  unsafeWindow?: typeof globalThis;
  window?: typeof globalThis;
};

export const win =
  globalScope.unsafeWindow ?? globalScope.window ?? globalScope;
export type WinType = typeof win;
