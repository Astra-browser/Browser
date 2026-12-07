export function unloadStep({ hasPrepare, prepared, attemptMatches, sameTab, discarded }) {
  if (!hasPrepare) return "refuse";
  if (!prepared) return "refuse";
  if (!attemptMatches || !sameTab || discarded !== true) return "cancel";
  return "discard";
}

export function settleState(pending, attempt, timedOut = false) {
  if (pending !== String(attempt)) return "settled";
  return timedOut ? "pending" : "wait";
}
