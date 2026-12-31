/** An unparseable line stays a string, so a reader can report it as unreadable. */
export function decodeMessages(raw: readonly string[]): unknown[] {
  return raw.map((line) => {
    try {
      return JSON.parse(line) as unknown;
    } catch {
      return line;
    }
  });
}
