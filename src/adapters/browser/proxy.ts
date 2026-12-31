import type {
  BrowserCreateOptions,
  BrowserSessionOps,
} from '../../lib/browser/types.ts';

import { proxyActivities, workflowInfo } from '@temporalio/workflow';

/**
 * `adapterId` is wire format: a `BrowserSessionManager` prefixes each
 * activity it registers with its provider's `id`, so the two must match and
 * renaming either breaks open workflows.
 */
export function proxyBrowserOps<TOptions extends BrowserCreateOptions>(
  adapterId: string,
  scope?: string,
  options?: Partial<Parameters<typeof proxyActivities>[0]>,
): BrowserSessionOps<TOptions, unknown> {
  const resolvedScope = scope ?? workflowInfo().workflowType;

  const acts = proxyActivities({
    startToCloseTimeout: '120s',
    retry: {
      maximumAttempts: 3,
      initialInterval: '5s',
      maximumInterval: '60s',
      backoffCoefficient: 3,
    },
    ...options,
  });

  const prefix = `${adapterId}${resolvedScope.charAt(0).toUpperCase()}${resolvedScope.slice(1)}`;
  const p = (key: string): string =>
    `${prefix}${key.charAt(0).toUpperCase()}${key.slice(1)}`;

  return {
    createBrowser: acts[p('createBrowser')],
    destroyBrowser: acts[p('destroyBrowser')],
    isBrowserAlive: acts[p('isBrowserAlive')],
  };
}
