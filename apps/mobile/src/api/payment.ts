import { client } from './client';

/** Part of a payment that overflowed this year's target and was credited to a later year. */
export type Carryover = { amount: number; fromYear: number; toYear: number };

export type PaymentStatusData = {
  status: 'CONFIRMED' | 'FAILED' | 'TIMEOUT';
  receipt?: string;
  message?: string;
  streak?: number;
  tier?: string;
  carryover?: Carryover;
};

export const paymentApi = {
  // Direct contribution. Backend minimum is KES 30, whole shillings only.
  // phone is optional (07.., 01.., +254.. and 254.. are all accepted).
  stkPush: (amount: number, phone?: string) =>
    client.post('/payment/stkpush', { amount, currency: 'KES', phone }),

  // SHIF KES 30 deduction. triggerTxRef = checkoutRequestId from the first push.
  // Uses its own route so no AfyaTokens are minted.
  shifStkPush: (triggerTxRef: string, phone?: string) =>
    client.post('/payment/shif-stkpush', { triggerTxRef, phone }),

  // Poll with the CheckoutRequestID returned by either push.
  // Response: { success, data: { status: 'PENDING' | 'CONFIRMED' | 'FAILED', ..., carryover? } }
  status: (checkoutRequestId: string) =>
    client.get(`/payment/status/${checkoutRequestId}`),
};

// Poll every 3s for up to 60s; resolves with the final status.
// Unchanged: existing callers keep working.
export async function waitForPayment(
  checkoutRequestId: string,
  intervalMs = 3000,
  timeoutMs = 60000,
): Promise<'CONFIRMED' | 'FAILED' | 'TIMEOUT'> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const { data } = await paymentApi.status(checkoutRequestId);
      const status = data?.data?.status;
      if (status === 'CONFIRMED' || status === 'FAILED') return status;
    } catch {
      // transient network error: keep polling
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return 'TIMEOUT';
}

// Same polling, but returns the full details (receipt, streak, tier, carryover)
// so a caller can show the carry-over notice. Use this where the success screen needs it.
export async function waitForPaymentDetails(
  checkoutRequestId: string,
  intervalMs = 3000,
  timeoutMs = 60000,
): Promise<PaymentStatusData> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const { data } = await paymentApi.status(checkoutRequestId);
      const d = data?.data;
      if (d?.status === 'CONFIRMED' || d?.status === 'SUCCESS') {
        const c = d.carryover;
        const hasCarry = c && Number(c.amount) > 0;
        return {
          status: 'CONFIRMED',
          receipt: d.receipt ?? undefined,
          streak: d.streak ?? undefined,
          tier: d.tier ?? undefined,
          carryover: hasCarry
            ? { amount: Number(c.amount), fromYear: Number(c.fromYear), toYear: Number(c.toYear) }
            : undefined,
        };
      }
      if (d?.status === 'FAILED') {
        return { status: 'FAILED', message: d.message ?? undefined };
      }
    } catch {
      // transient network error: keep polling
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return { status: 'TIMEOUT' };
}