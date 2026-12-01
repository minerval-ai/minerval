"use client";

import { useAtApiBase } from "./ApiBase";
import { CopyButton } from "./CopyButton";

// A code block in the docs: a label naming what it is (a request, a call, a
// file), the code, and a copy button. An example written against public
// Minerval's API is shown against the API of the deployment it is read on
// (ApiBase.tsx).
export function Code({ label, children }: { label?: string; children: string }) {
  const code = useAtApiBase(children);
  return (
    <div className="dc-code">
      <div className="dc-code-bar">
        <span>{label ?? ""}</span>
        <CopyButton text={code} />
      </div>
      <pre>{code}</pre>
    </div>
  );
}
