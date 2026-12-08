"use client";

import { useSuggestedClaim } from "@/components/useSuggestedClaim";

// The hero's input: a question for the Assistant, which reads the graph and
// says where it holds nothing. The form around it opens /ask with the
// question sent (?send=1). The placeholder rotates through example questions
// (issue #116); those are public Minerval's, so a members-only deployment
// passes its own placeholder instead (#1092), which names no claim it may not
// hold.

export function AskInput({ placeholder }: { placeholder?: string }) {
  const claim = useSuggestedClaim();

  return (
    <input
      type="search"
      name="q"
      required
      maxLength={2000}
      placeholder={placeholder ?? `Ask a question: try “${claim}”`}
      aria-label="Ask the Assistant"
    />
  );
}
