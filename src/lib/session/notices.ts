/**
 * The records whose message is still in a thread (`messageIds`), up to the
 * first one that is not: a fork or rewind that cut a notice's message cut
 * what the model was told there, so everything from it on is told again. A
 * record no message carried is never cut.
 */
export function keepNoticesIn<T extends { messageId?: string }>(
  records: readonly T[],
  messageIds: ReadonlySet<string>,
): T[] {
  const cut = records.findIndex(
    (record) =>
      record.messageId !== undefined && !messageIds.has(record.messageId),
  );
  return cut === -1 ? [...records] : records.slice(0, cut);
}
