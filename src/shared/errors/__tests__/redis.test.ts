import { redisUnavailableClient, redisUnavailableReply } from '../redis.ts';

import { describe, expect, it } from 'vitest';

/**
 * The reply ElastiCache sent during a primary failover, after a successful
 * `LRANGE` and on the following `DEL`. The first token is the discriminator.
 */
const FAILOVER_READONLY =
  "READONLY You can't write against a read only replica";

describe('redisUnavailableReply', () => {
  it.each([
    [
      'a node still loading its dataset',
      'LOADING Redis is loading the dataset',
    ],
    ['a replica refusing writes', FAILOVER_READONLY],
    ['a script paused by a busy server', 'BUSY Redis is busy running a script'],
    ['a primary that is down', 'MASTERDOWN Link with MASTER is down'],
    ['a cluster that lost a shard', 'CLUSTERDOWN Hash slot not served'],
    ['a redirect the client should retry', 'TRYAGAIN Multiple keys request'],
  ])('reads %s as redis.unavailable and keeps the token', (_name, reply) => {
    const failure = redisUnavailableReply(new Error(reply));

    expect(failure?.tag).toBe('redis.unavailable');
    expect(failure?.kind).toBe('operational');
    expect(failure).toMatchObject({
      retryHint: 'transient',
      providerCode: reply.split(' ')[0],
      message: reply,
    });
  });

  it('reads READONLY out of a pipeline aggregate', () => {
    const reply = new Error(FAILOVER_READONLY);
    const aggregate = Object.assign(
      new Error(
        '1 commands failed, see .replies and .errorIndexes for more information',
      ),
      { replies: ['OK', reply], errorIndexes: [1] },
    );

    expect(redisUnavailableReply(aggregate)).toMatchObject({
      providerCode: 'READONLY',
      message: FAILOVER_READONLY,
    });
  });

  it.each([
    ['a command against the wrong type', 'WRONGTYPE Operation against a key'],
    ['a closed client', 'The client is closed'],
    ['a message that only mentions the token later', 'Error: READONLY later'],
  ])('leaves %s unclassified as a reply token', (_name, reply) => {
    expect(redisUnavailableReply(new Error(reply))).toBeUndefined();
  });
});

describe('redisUnavailableClient', () => {
  it.each([
    'Connection timeout',
    'The client is closed',
    'The client is offline',
    'Disconnects client',
    'The command was aborted',
  ])('reads %s as redis.unavailable without a reply token', (message) => {
    expect(redisUnavailableClient(new Error(message))).toMatchObject({
      tag: 'redis.unavailable',
      kind: 'operational',
      retryHint: 'transient',
      message,
      providerCode: undefined,
    });
  });

  it('leaves a replica reply to the token classifier', () => {
    expect(
      redisUnavailableClient(new Error(FAILOVER_READONLY)),
    ).toBeUndefined();
  });
});
