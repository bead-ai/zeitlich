import type { BrowserCreateOptions } from '../../../lib/browser/types.ts';

/**
 * A Kernel browser profile reference. Profiles persist cookies and local
 * storage between sessions, so an agent can start already authenticated.
 */
export interface KernelBrowserProfile {
  /** Name (or id) of the profile to load into the session. */
  name: string;
  /**
   * Persist state created during this session back into the profile when the
   * browser is deleted. Closing the CDP connection alone does not save it.
   *
   * @default false
   */
  saveChanges?: boolean;
}

/**
 * Per-call options for creating a Kernel (kernel.sh) browser session. Extends
 * the generic {@link BrowserCreateOptions}; the base `name` names the browser
 * (Kernel can retrieve a browser by id *or* name) and `sessionTimeoutSeconds`
 * caps how long it may sit in standby before Kernel deletes it.
 *
 * Field names are camelCase per this repo's conventions; a provider maps them
 * onto Kernel's snake_case request body (`proxy_id`, `save_changes`, …).
 */
export interface KernelBrowserCreateOptions extends BrowserCreateOptions {
  /**
   * Run headless (1 GB, cheaper) instead of Kernel's headful default (8 GB,
   * required for live view, replays, and the strongest anti-detection).
   *
   * @default false
   */
  headless?: boolean;
  /**
   * Enable Kernel's stealth mode: managed ISP proxying plus CAPTCHA solving on
   * top of the baseline anti-detection every Kernel browser ships with.
   *
   * @default false
   */
  stealth?: boolean;
  /** Route the session through a pre-registered Kernel proxy instead of the stealth default. */
  proxyId?: string;
  /** Load (and optionally save back to) a stored browser profile. */
  profile?: KernelBrowserProfile;
  /** URL to open once the browser boots. */
  startUrl?: string;
}
