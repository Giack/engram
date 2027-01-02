import { createRequire } from "node:module";
import type { PGliteOptions } from "@electric-sql/pglite";
import type { MigrationEntry } from "@engram/core";

type WasmModule = NonNullable<PGliteOptions["pgliteWasmModule"]>;

function compileWasmModule(raw: ArrayBuffer): WasmModule {
  const wasm = (
    globalThis as unknown as {
      WebAssembly: { Module: new (bytes: Uint8Array) => WasmModule };
    }
  ).WebAssembly;
  return new wasm.Module(new Uint8Array(raw));
}

interface NodeSeaApi {
  isSea: () => boolean;
  getAsset: (key: string, encoding: "utf8") => string;
  getRawAsset: (key: string) => ArrayBuffer;
  getAssetAsBlob: (key: string, options?: { type?: string }) => Blob;
}

export interface SeaPgliteAssets {
  pgliteWasmModule: WasmModule;
  initdbWasmModule: WasmModule;
  fsBundle: Blob;
}

let cachedSeaApi: NodeSeaApi | null | undefined;
let cachedPgliteAssets: SeaPgliteAssets | null | undefined;

function getSeaApi(): NodeSeaApi | null {
  if (cachedSeaApi !== undefined) return cachedSeaApi;
  try {
    const req = createRequire(process.execPath);
    const mod = req("node:sea") as Partial<NodeSeaApi>;
    if (
      typeof mod.isSea === "function" &&
      typeof mod.getAsset === "function" &&
      typeof mod.getRawAsset === "function" &&
      typeof mod.getAssetAsBlob === "function"
    ) {
      cachedSeaApi = mod as NodeSeaApi;
      return cachedSeaApi;
    }
  } catch {
    // node:sea is unavailable in older runtimes or unsupported environments
  }
  cachedSeaApi = null;
  return null;
}

export function isSeaRuntime(): boolean {
  const sea = getSeaApi();
  if (!sea) return false;
  try {
    return sea.isSea();
  } catch {
    return false;
  }
}

export function loadSeaPgliteAssets(): SeaPgliteAssets | null {
  if (!isSeaRuntime()) return null;
  if (cachedPgliteAssets !== undefined) return cachedPgliteAssets;

  const sea = getSeaApi()!;
  const pgliteWasmModule = compileWasmModule(sea.getRawAsset("pglite.wasm"));
  const initdbWasmModule = compileWasmModule(sea.getRawAsset("initdb.wasm"));
  const fsBundle = sea.getAssetAsBlob("pglite.data");

  cachedPgliteAssets = {
    pgliteWasmModule,
    initdbWasmModule,
    fsBundle,
  };
  return cachedPgliteAssets;
}

export function loadSeaMigrations(): MigrationEntry[] | null {
  if (!isSeaRuntime()) return null;
  const sea = getSeaApi()!;
  const rawManifest = sea.getAsset("migrations/manifest.json", "utf8");
  const files = JSON.parse(rawManifest) as string[];
  return files.sort().map((id) => ({
    id,
    sql: sea.getAsset(`migrations/${id}`, "utf8"),
  }));
}

export function loadSeaSkillMarkdown(): string | null {
  if (!isSeaRuntime()) return null;
  const sea = getSeaApi()!;
  return sea.getAsset("skills/shared-memory/SKILL.md", "utf8");
}
