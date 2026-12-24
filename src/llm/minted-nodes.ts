/**
 * The nodes a tool call makes, told to whoever asked for them. A tool that
 * mints a node calls noteMinted beside the write; public-acts.ts collects
 * them around a call that asks for the new node to be proposed to the
 * public graph. Outside such a call nothing is kept.
 */
import { AsyncLocalStorage } from "node:async_hooks";

const collecting = new AsyncLocalStorage<string[]>();

export function noteMinted(nodeId: string): void {
  collecting.getStore()?.push(nodeId);
}

/** Run `fn`, and give the ids of the nodes made in it. */
export async function collectMinted<T>(fn: () => Promise<T>): Promise<{ result: T; minted: string[] }> {
  const minted: string[] = [];
  return { result: await collecting.run(minted, fn), minted };
}
