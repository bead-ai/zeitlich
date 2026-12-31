import { createCacheLead } from './cache-lead.ts';

import { describe, expect, it } from 'vitest';

function lead() {
  let time = 0;
  const waiting: { ready: () => boolean; until: number; go: () => void }[] = [];
  const settle = async () => {
    for (const waiter of [...waiting]) {
      if (waiter.ready() || time >= waiter.until) {
        waiting.splice(waiting.indexOf(waiter), 1);
        waiter.go();
      }
    }
    await new Promise((resolve) => setImmediate(resolve));
  };
  const cacheLead = createCacheLead({
    now: () => time,
    wait: (ready, timeoutMs) =>
      new Promise<void>((go) => {
        waiting.push({ ready, until: time + timeoutMs, go });
      }),
    warmForMs: 240_000,
    waitForMs: 45_000,
  });
  const started: string[] = [];
  const send = (name: string, kind = 'report') => {
    void cacheLead.enter(kind).then(() => started.push(name));
  };
  return {
    cacheLead,
    started,
    send,
    settle,
    pass: (ms: number) => {
      time += ms;
    },
  };
}

describe('createCacheLead', () => {
  it('sends the first subagent of a kind ahead and the others once its first model response is back', async () => {
    const { cacheLead, started, send, settle } = lead();
    send('first');
    send('second');
    send('third');
    await settle();
    expect(started).toEqual(['first']);

    cacheLead.warmed('report');
    await settle();

    expect(started).toEqual(['first', 'second', 'third']);
  });

  it('holds no subagent back while the cache is warm, and leads again once it has gone cold', async () => {
    const { cacheLead, started, send, settle, pass } = lead();
    send('first');
    await settle();
    cacheLead.warmed('report');
    pass(200_000);
    send('second');
    send('third');
    await settle();
    expect(started).toEqual(['first', 'second', 'third']);

    pass(60_000);
    send('fourth');
    send('fifth');
    await settle();

    expect(started).toEqual(['first', 'second', 'third', 'fourth']);
  });

  it('leads each kind on its own', async () => {
    const { started, send, settle } = lead();
    send('reports');
    send('fills', 'fill');
    send('reports too');
    await settle();

    expect(started).toEqual(['reports', 'fills']);
  });

  it('lets the others go when the subagent ahead ends without a model response, or takes too long', async () => {
    const failed = lead();
    failed.send('first');
    failed.send('second');
    failed.send('third');
    await failed.settle();
    failed.cacheLead.ended('report');
    await failed.settle();
    expect(failed.started).toEqual(['first', 'second', 'third']);

    const slow = lead();
    slow.send('first');
    slow.send('second');
    await slow.settle();
    slow.pass(45_000);
    await slow.settle();
    expect(slow.started).toEqual(['first', 'second']);
  });
});
