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
  quote: ProviderExchangeQuote,
): ExchangePilot | null {
  const direction = config.get<string>('EXCHANGE_PILOT_DIRECTION');
  const source = quote.sourceCurrency;
  const route = source === 'GHS' ? 'GHS_TO_NGN' : 'NGN_TO_GHS';
  if (direction !== route && direction !== 'BOTH') return null;
  if (
    direction === 'BOTH' &&
    config.get('EXCHANGE_NGN_PAYOUT_PROVIDER') !== 'KORA'
  )
    return null;
  if (quote.targetCurrency === 'NGN') {
    const usesKora = quote.destinationType === 'KORA_NUBAN';
    const selectedKora = config.get('EXCHANGE_NGN_PAYOUT_PROVIDER') === 'KORA';
    if (usesKora !== selectedKora) return null;
    if (
      !usesKora &&
      (direction === 'BOTH' ||
        config.get('WITHDRAWALS_ENABLED') !== true ||
        config.get('PAYSTACK_TRANSFER_APPROVAL_ENABLED') !== true)
    )
      return null;
  }
  const limit =
    direction === 'BOTH'
      ? config.get<string>(`EXCHANGE_PILOT_MAX_${source}_TOTAL`, '0')
      : config.get<string>('EXCHANGE_PILOT_MAX_SOURCE_TOTAL', '0');
  if (!/^\d{1,13}(\.\d{1,2})?$/.test(limit)) return null;
  const maxTotal = new Decimal(limit);
  if (maxTotal.lte(0)) return null;
  return {
    sourceCurrency: source,
    targetCurrency: source === 'NGN' ? 'GHS' : 'NGN',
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
