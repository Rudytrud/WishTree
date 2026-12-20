/// <reference types="vite/client" />
interface ImportMetaEnv {
  readonly VITE_TREASURY?: string;
  readonly VITE_OPERATIONS?: string;
  readonly VITE_LOOKUP_TABLE?: string;
}
interface ImportMeta {
  readonly env: ImportMetaEnv;
}
