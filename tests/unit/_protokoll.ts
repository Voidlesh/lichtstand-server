/** Fängt ab, was der Server protokolliert. */
export async function captured(fn: () => unknown): Promise<string[]> {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...parts: unknown[]) => void lines.push(parts.join(" "));
  try {
    await fn();
  } finally {
    console.log = original;
  }
  return lines;
}
