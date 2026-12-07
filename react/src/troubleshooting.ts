// Agent-assisted recovery copy for a bridge that is not ready.
//
// The failure screen used to end with machine instructions (cat the selfcheck
// JSON, restart a systemd unit). That is the wrong primary path: the person
// already has an agent on the machine that can read the same evidence and fix
// the cause. What the screen must do instead is say plainly what is wrong, show
// which checks actually ran, and hand over a prompt the person can paste into
// their own agent conversation.
//
// Everything in the prompt is generic on purpose. It carries the public guide
// URL and a description of the observed category — never a token, a pairing
// code, a home-directory path, or raw agent output. The guide teaches the agent
// to discover the machine's own service manager, install path and runtime
// instead of assuming them.

/** Canonical public guide. Reachable without an Orbit login; versioned with the ship. */
export const TROUBLESHOOTING_URL = 'https://orbit.notesfromtheloop.com/troubleshooting';

export type RecoveryCategory =
  | 'agent_silent'      // bridge reached Orbit, the agent did not answer the test message
  | 'queue_unreachable' // signed in, but the bridge could not read Orbit's work queue
  | 'offline'           // the bridge has stopped checking in
  | 'unverified'        // checking in, but no round-trip evidence at all
  | 'unknown';

type ReadinessLike = {
  state?: string | null;
  ran?: { connected?: boolean; communication?: boolean; capabilities?: boolean } | null;
  claims?: { connected?: boolean; communication?: boolean; capabilities?: boolean } | null;
};

/**
 * Which failure the evidence actually supports. Only checks that ran are used;
 * a missing report must never be dressed up as a specific diagnosis.
 */
export function recoveryCategory(readiness: ReadinessLike | null | undefined): RecoveryCategory {
  if (!readiness) return 'unknown';
  if (readiness.state === 'offline') return 'offline';
  if (readiness.state === 'unverified') return 'unverified';
  if (readiness.state === 'attention') {
    if (readiness.claims?.connected === false) return 'queue_unreachable';
    if (readiness.ran?.communication) return 'agent_silent';
  }
  return 'unknown';
}

/** One sentence of observed fact, or nothing when the evidence does not support one. */
export function categorySentence(category: RecoveryCategory): string {
  switch (category) {
    case 'agent_silent':
      return 'Orbit’s last check found the bridge signed in, but the agent behind it did not answer a test message.';
    case 'queue_unreachable':
      return 'Orbit’s last check found the bridge signed in, but it could not read Orbit’s work queue.';
    case 'offline':
      return 'Orbit has not heard from the bridge on this machine recently, so it may have stopped.';
    case 'unverified':
      return 'The bridge is checking in with Orbit, but it has not reported a test message being answered, so Orbit cannot confirm the connection works in both directions.';
    default:
      return '';
  }
}

/**
 * The prompt the person pastes into their agent conversation. Close to the
 * wording the product asks for, adapted only by the observed category sentence.
 */
export function troubleshootingPrompt(category: RecoveryCategory = 'unknown'): string {
  const observed = categorySentence(category);
  return [
    'My Orbit connection is not working correctly.',
    observed,
    `Please investigate the bridge and agent connection using the official troubleshooting guide at ${TROUBLESHOOTING_URL}.`,
    'Identify the cause, safely fix any local configuration or runtime problems, and verify that Orbit can communicate with you in both directions.',
    'Preserve my existing agent configuration, credentials, conversations, schedules, and active work.',
    'Ask me before destructive changes or service restarts that would interrupt active work.',
    'Work from what this machine actually reports rather than assuming a particular service manager, install path, or runtime.',
    'Report the cause and confirm whether the connection is healthy.',
  ].filter(Boolean).join(' ');
}

export type RecoveryView = { headline: string; explanation: string };

/**
 * The plain status and the explanation under it. Deliberately short, and each
 * one names only the fact its category is backed by.
 */
export function recoveryView(
  category: RecoveryCategory,
  { lastSeen = '' }: { lastSeen?: string } = {},
): RecoveryView {
  switch (category) {
    case 'agent_silent':
      return {
        headline: 'Your agent reached Orbit, but it isn’t answering yet.',
        explanation: 'The bridge on your machine is connected to Orbit. Your agent didn’t respond to a test message, so work would sit here unanswered.',
      };
    case 'queue_unreachable':
      return {
        headline: 'Your agent is signed in, but the connection is incomplete.',
        explanation: 'The bridge is signed in to Orbit, but it could not read Orbit’s work queue, so work would not reach your agent.',
      };
    case 'offline':
      return {
        headline: 'Your agent has stopped checking in.',
        explanation: `Orbit has not heard from your agent since ${lastSeen || 'earlier'}. Nothing is lost — this page updates when it checks in again.`,
      };
    case 'unverified':
      return {
        headline: 'Your agent is checking in, but the connection isn’t verified yet.',
        explanation: 'This bridge has not reported a round-trip check, so Orbit can see it checking in but cannot confirm your agent answers.',
      };
    default:
      return {
        headline: 'Your agent isn’t ready yet.',
        explanation: 'Orbit can see a connection from this workspace but cannot confirm the agent behind it is reachable.',
      };
  }
}

export type CopyOutcome = 'copied' | 'manual';

/**
 * Copy with a real fallback. Clipboard permission can be denied, and the
 * Clipboard API does not exist outside a secure context, so a failed attempt
 * returns `manual` and the caller shows a selected textarea instead of claiming
 * a copy that never happened.
 */
export async function copyText(text: string): Promise<CopyOutcome> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return 'copied';
    }
  } catch { /* permission denied, not focused, or insecure context */ }

  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '-1000px';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    area.setSelectionRange(0, text.length);
    const ok = typeof document.execCommand === 'function' && document.execCommand('copy');
    area.remove();
    if (ok) return 'copied';
  } catch { /* fall through to the manual path */ }

  return 'manual';
}
