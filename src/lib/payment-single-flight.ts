export type PaymentInFlightMutex = {
  tryAcquire: () => boolean;
  release: () => void;
};

/** Same-hook synchronous gate; React state alone cannot stop a rapid second click. */
export function createPaymentInFlightMutex(): PaymentInFlightMutex {
  let active = false;
  return {
    tryAcquire() {
      if (active) return false;
      active = true;
      return true;
    },
    release() { active = false; },
  };
}
