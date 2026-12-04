import { ConfigService } from '@nestjs/config';
import { ProviderExchangeQuote, WalletCurrency } from '@prisma/client';
import { Decimal } from '@prisma/client/runtime/library';

export type ExchangePilot = {
  sourceCurrency: WalletCurrency;
  targetCurrency: WalletCurrency;
  maxTotal: Decimal;
};

export function configuredExchangePilot(
  config: ConfigService,
): ExchangePilot | null {
  const direction = config.get<string>('EXCHANGE_PILOT_DIRECTION');
  if (direction !== 'NGN_TO_GHS' && direction !== 'GHS_TO_NGN') return null;
  if (
    direction === 'GHS_TO_NGN' &&
    (config.get('WITHDRAWALS_ENABLED') !== true ||
      config.get('PAYSTACK_TRANSFER_APPROVAL_ENABLED') !== true)
  )
    return null;
  const limit = config.get<string>('EXCHANGE_PILOT_MAX_SOURCE_TOTAL', '0');
  if (!/^\d{1,13}(\.\d{1,2})?$/.test(limit)) return null;
  const maxTotal = new Decimal(limit);
  if (maxTotal.lte(0)) return null;
  return {
    sourceCurrency: direction === 'NGN_TO_GHS' ? 'NGN' : 'GHS',
    targetCurrency: direction === 'NGN_TO_GHS' ? 'GHS' : 'NGN',
    maxTotal,
  };
}

export function isPilotQuote(
  pilot: ExchangePilot | null,
  q: ProviderExchangeQuote,
) {
  return (
    pilot !== null &&
    q.fundingSource === 'WALLET' &&
    q.sourceCurrency === pilot.sourceCurrency &&
    q.targetCurrency === pilot.targetCurrency &&
    q.total.gt(0) &&
    q.total.lte(pilot.maxTotal) &&
    q.expiresAt > new Date() &&
    !q.cancelledAt
  );
}
