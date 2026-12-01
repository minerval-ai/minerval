"use client";

import { useState } from "react";
import { useApiBase } from "./ApiBase";
import { CopyButton } from "./CopyButton";
import { atApiBase } from "@/lib/public-api";

export interface CodeTab {
  label: string;
  code: string;
  /** A line under the code: what to expect, or what to do next. */
  note?: string;
}

// The same thing done several ways (one client per tab, or MCP beside REST).
// An example written against public Minerval's API is shown against the API
// of the deployment it is read on (ApiBase.tsx).
export function CodeTabs({ tabs }: { tabs: CodeTab[] }) {
  const [i, setI] = useState(0);
  const apiBase = useApiBase();
  const shown = tabs[i]!;
  const tab = { ...shown, code: atApiBase(shown.code, apiBase), note: shown.note && atApiBase(shown.note, apiBase) };
  return (
    <div className="dc-code">
      <div className="dc-tabs" role="tablist">
        {tabs.map((t, j) => (
          <button
            key={t.label}
            type="button"
            role="tab"
            aria-selected={i === j}
            onClick={() => setI(j)}
          >
            {t.label}
          </button>
        ))}
        <span className="dc-tabs-copy">
          <CopyButton text={tab.code} />
        </span>
      </div>
      <pre role="tabpanel">{tab.code}</pre>
      {tab.note && <p className="dc-code-note">{tab.note}</p>}
    </div>
  );
}
