type SharpModuleFn = typeof import("sharp").default;

let cachedSharp: SharpModuleFn | null | undefined;
let sharpLoadError: string | null = null;
let testLoaderOverride: (() => Promise<SharpModuleFn | null>) | null = null;

/**
 * R1: Lazily loads `sharp` so core archival, server startup, and original image
 * persistence never crash if native sharp binaries are missing on a platform.
 */
export async function getSharp(): Promise<SharpModuleFn | null> {
  if (testLoaderOverride) {
    try {
      const mod = await testLoaderOverride();
      if (!mod) {
        sharpLoadError = sharpLoadError || "sharp module loader returned null";
        return null;
      }
      sharpLoadError = null;
      return mod;
    } catch (err) {
      sharpLoadError = err instanceof Error ? err.message : String(err);
      return null;
    }
  }

  if (cachedSharp !== undefined) {
    return cachedSharp;
  }

  try {
    const imported = (await import("sharp")) as unknown as { default?: SharpModuleFn } | SharpModuleFn;
    const fn =
      typeof imported === "function"
        ? imported
        : imported && typeof imported.default === "function"
          ? imported.default
          : null;
    if (!fn) {
      cachedSharp = null;
      sharpLoadError = "sharp default export is not a function";
      return null;
    }
    cachedSharp = fn;
    sharpLoadError = null;
    return fn;
  } catch (err) {
    cachedSharp = null;
    sharpLoadError = err instanceof Error ? err.message : String(err);
    return null;
  }
}

export function isSharpUnavailable(): boolean {
  return sharpLoadError !== null;
}

export function getSharpLoadError(): string | null {
  return sharpLoadError;
}

/**
 * Test injection hook for R1 to simulate sharp failing to load without uninstalling node_modules.
 */
export function setSharpLoaderForTest(
  loader: (() => Promise<SharpModuleFn | null>) | null
): void {
  testLoaderOverride = loader;
  cachedSharp = undefined;
  sharpLoadError = null;
}

/** 啟動時探測一次 sharp：失敗狀態由 getSharp 記錄，維護中心會顯示 sharp_unavailable，不必等到第一張圖片。 */
export function probeSharpAtStartup(): void {
  void getSharp().catch(() => {
    // 失敗狀態已由 getSharp 記錄，維護中心會顯示 sharp_unavailable
  });
}
