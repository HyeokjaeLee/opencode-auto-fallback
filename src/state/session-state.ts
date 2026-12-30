import type { SessionState } from "@/config/types";

const sessions = new Map<string, SessionState>();

function ensureState(sessionID: string): SessionState {
  let state = sessions.get(sessionID);
  if (!state) {
    state = {
      fallbackActive: false,
      cooldownEndTime: 0,
      backoffLevel: 0,
      prefillRetryCount: 0,
      lastRetryAttempt: 0,
    };
    sessions.set(sessionID, state);
  }
  return state;
}

export function isCooldownActive(sessionID: string): boolean {
  const state = sessions.get(sessionID);
  return Boolean(state?.fallbackActive && Date.now() < state.cooldownEndTime);
}

export function activateCooldown(sessionID: string, cooldownMs: number): void {
  const state = ensureState(sessionID);
  state.fallbackActive = true;
  state.cooldownEndTime = Date.now() + cooldownMs;
}

export function deactivateCooldown(sessionID: string): void {
  const state = sessions.get(sessionID);
  if (state) {
    state.fallbackActive = false;
  }
}

export function incrementBackoff(sessionID: string): number {
  const state = ensureState(sessionID);
  state.backoffLevel++;
  return state.backoffLevel;
}

export function resetBackoff(sessionID: string): void {
  const state = sessions.get(sessionID);
  if (state) {
    state.backoffLevel = 0;
  }
}

/**
 * Records the host's retry attempt number (V2). The host counts attempts per request, so an
 * attempt that does not grow means a new request started: it gets a fresh backoff.
 */
export function trackRetryAttempt(sessionID: string, attempt: number): void {
  const state = ensureState(sessionID);
  if (attempt <= state.lastRetryAttempt) {
    state.backoffLevel = 0;
  }
  state.lastRetryAttempt = attempt;
}

export function resetIfExpired(sessionID: string): boolean {
  const state = sessions.get(sessionID);
  if (state?.fallbackActive && Date.now() >= state.cooldownEndTime) {
    state.fallbackActive = false;
    state.backoffLevel = 0;
    return true;
  }
  return false;
}

export function removeSession(sessionID: string): void {
  sessions.delete(sessionID);
}

export function getPrefillRetryCount(sessionID: string): number {
  const state = sessions.get(sessionID);
  return state?.prefillRetryCount ?? 0;
}

export function incrementPrefillRetryCount(sessionID: string): number {
  const state = ensureState(sessionID);
  state.prefillRetryCount++;
  return state.prefillRetryCount;
}

export function resetPrefillRetryCount(sessionID: string): void {
  const state = sessions.get(sessionID);
  if (state) {
    state.prefillRetryCount = 0;
  }
}
