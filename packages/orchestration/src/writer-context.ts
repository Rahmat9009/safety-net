export function sourceLines(text: string) {
  const lines = text.split(/\r\n|[\r\n\u2028\u2029]/u);
  if (lines.length > 1 && lines.at(-1) === '') lines.pop();
  return lines;
}

export function numberedLines(lines: readonly string[], start: number, end: number) {
  return lines.slice(start - 1, end).map((text, offset) => ({ line: start + offset, text }));
}

export function sourceSpanContext(source: string, span: { start: number; end: number }) {
  const lines = sourceLines(source);
  const lineAt = (offset: number) => source.slice(0, offset).split(/\r\n|[\r\n\u2028\u2029]/u).length;
  const startLine = lineAt(span.start);
  const endLine = lineAt(span.end - 1);
  const start = Math.max(1, startLine - 15);
  const end = Math.min(lines.length, endLine + 15);
  return { targetSpan: { startLine, endLine }, sourceSlice: { start_line: start, end_line: end },
    sourceContext: numberedLines(lines, start, end) };
}

export function compactSourceContext(source: string, span: { start: number; end: number }, radius = 3) {
  const lines = sourceLines(source);
  const lineAt = (offset: number) => source.slice(0, offset).split(/\r\n|[\r\n\u2028\u2029]/u).length;
  const startLine = lineAt(span.start);
  const endLine = lineAt(span.end - 1);
  const start = Math.max(1, startLine - radius);
  const end = Math.min(lines.length, endLine + radius);
  const targetLines = lines.slice(startLine - 1, endLine).join('\n');
  return { targetSpan: { startLine, endLine }, targetLines, sourceContext: numberedLines(lines, start, end) };
}
