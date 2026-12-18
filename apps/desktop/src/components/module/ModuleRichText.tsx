import type { ReactNode } from "react";

// Parse the DOCX importer's Markdown subset. Never interpret arbitrary HTML or URLs.
function inline(text: string): ReactNode {
  return text.split(/(<br\s*\/?>|\n|\*\*[^*\n]+\*\*|\*[^*\n]+\*|(?<!\w)_[^_\n]+_(?!\w))/iu).map((part, i) => {
    if (i % 2 === 0) return part;
    if (part.startsWith("<") || part === "\n") return <br key={i} />;
    const bold = part.startsWith("**");
    const body = (bold ? part.slice(2, -2) : part.slice(1, -1)).split(/(<br\s*\/?>)/iu)
      .map((token, n) => n % 2 ? <br key={n} /> : token);
    return bold ? <strong key={i}>{body}</strong> : <em key={i}>{body}</em>;
  });
}

function cells(line: string) {
  const row = line.trim();
  const result: string[] = [];
  let value = "";
  for (let i = 0; i < row.length; i++) {
    const char = row[i];
    if (char === "\\" && (row[i + 1] === "|" || row[i + 1] === "\\")) value += row[++i];
    else if (char === "|") {
      if (i > 0) result.push(value.trim());
      value = "";
    } else value += char;
  }
  if (value) result.push(value.trim());
  return result;
}

const bullet = /^\s*(?:[-+*]|(\d+)[.)])\s+(.+)$/u;
const cellClass = "border border-zinc-700 px-2 py-1 align-top [overflow-wrap:anywhere]";

export function ModuleRichText({ text, className = "" }: { text: string; className?: string }) {
  const lines = text.split(/\r\n?|\n/u);
  const blocks: ReactNode[] = [];
  const header = (i: number) => {
    if (!lines[i]?.includes("|") || !lines[i + 1]?.includes("|")) return;
    const labels = cells(lines[i]!);
    const separators = cells(lines[i + 1]!);
    if (labels.length && labels.length === separators.length && separators.every(s => /^:?-+:?$/u.test(s))) return labels;
  };
  let i = 0;
  while (i < lines.length) {
    const start = i;
    const line = lines[i]!;
    if (!line.trim()) { i++; continue; }
    const labels = header(i);
    const item = bullet.exec(line);
    if (labels) {
      const rows: string[][] = [];
      i += 2;
      while (lines[i]?.includes("|") && !header(i)) rows.push(cells(lines[i++]!));
      blocks.push(<div key={start} className="min-w-0 max-w-full overflow-x-auto">
        <table className="w-full border-collapse text-xs leading-5">
          <thead className="bg-brass/10 text-left text-brass"><tr>{labels.map((label, n) =>
            <th key={n} scope="col" className={cellClass}>{inline(label)}</th>)}</tr></thead>
          <tbody>{rows.map((row, r) => <tr key={r} className="even:bg-white/5">
            {labels.map((_, n) => <td key={n} className={cellClass}>{inline(row[n] ?? "")}</td>)}
          </tr>)}</tbody>
        </table>
      </div>);
    } else if (item) {
      const items: ReactNode[] = [];
      while (i < lines.length) {
        const next = bullet.exec(lines[i]!);
        if (!next || !!next[1] !== !!item[1]) break;
        items.push(<li key={i++}>{inline(next[2]!)}</li>);
      }
      blocks.push(item[1] ? <ol key={start} start={Number(item[1])} className="list-decimal pl-5">{items}</ol>
        : <ul key={start} className="list-disc pl-5">{items}</ul>);
    } else {
      i++;
      while (lines[i]?.trim() && !header(i) && !bullet.test(lines[i]!)) i++;
      blocks.push(<p key={start} className="whitespace-pre-wrap">{inline(lines.slice(start, i).join("\n"))}</p>);
    }
  }
  return <div className={"min-w-0 max-w-full space-y-1.5 [overflow-wrap:anywhere] " + className}>{blocks}</div>;
}
