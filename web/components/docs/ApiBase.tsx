"use client";

import { createContext, useContext, type ReactNode } from "react";
import { PUBLIC_API_BASE, atApiBase } from "@/lib/public-api";

// The API address the docs' examples are shown against. The docs layout
// sets it: public Minerval's on the public graph, and the deployment's own
// on a members-only deployment (lib/mcp-address.ts). Code blocks rewrite
// their examples to it, and <ApiAddress> prints it in running text.

const ApiBaseContext = createContext<string>(PUBLIC_API_BASE);

export function ApiBaseProvider({ apiBase, children }: { apiBase: string; children: ReactNode }) {
  return <ApiBaseContext.Provider value={apiBase}>{children}</ApiBaseContext.Provider>;
}

export function useApiBase(): string {
  return useContext(ApiBaseContext);
}

/** `text` as this deployment's reader should copy it. */
export function useAtApiBase(text: string): string {
  return atApiBase(text, useApiBase());
}

/** The API address followed by `path`, as code. */
export function ApiAddress({ path = "" }: { path?: string }) {
  return <code>{useApiBase() + path}</code>;
}

/** A link to the API address followed by `path`. */
export function ApiLink({ path = "", children }: { path?: string; children: ReactNode }) {
  return <a href={useApiBase() + path}>{children}</a>;
}
