// Thrown when this tick no longer owns the claim (recovered by another tick): nothing was sent.
export class LostClaim extends Error {}
// Thrown after a successful send whose result could not be fully recorded: never retried.
export class SentUnresolved extends Error {}
