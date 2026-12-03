import { getDoc } from "@/lib/content";
import { Markdown } from "@/components/Markdown";
import { DocLayout } from "@/components/DocLayout";
import { extractToc } from "@/lib/toc";
import { anchorAliases } from "@/lib/constitution-citations";

export const metadata = { title: "The Administrator Constitution · Minerval" };

export default function ConstitutionPage() {
  const text = getDoc("constitution");
  const toc = extractToc(text, { minDepth: 2, maxDepth: 3 });
  return (
    <div>
      <DocLayout
        toc={toc}
        aside={
          <aside className="rail-note">
            <span className="sc">Verbatim</span>
            This is the canonical text given, in full, to every administrator agent as the
            first layer of its system prompt. Shown here exactly as the agents receive it.
          </aside>
        }
      >
        <Markdown aliases={anchorAliases()}>{text}</Markdown>
      </DocLayout>
    </div>
  );
}
