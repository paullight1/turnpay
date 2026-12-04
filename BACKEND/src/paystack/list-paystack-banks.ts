import { ServiceUnavailableException } from '@nestjs/common';
import { PaystackClient } from './paystack.client';

export async function listPaystackBanks(
  client: PaystackClient,
): Promise<Array<{ name: string; code: string; slug: string }>> {
  type Bank = { name: string; code: string; slug: string; active?: boolean };
  const banks: Bank[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await client.page<Bank>('/bank', {
      country: 'nigeria',
      currency: 'NGN',
      perPage: '100',
      use_cursor: 'true',
      ...(cursor ? { next: cursor } : {}),
    });
    banks.push(...page.data);
    const next = page.meta?.next;
    if (!next || next === 'null') break;
    if (seen.has(next) || seen.size >= 20)
      throw new ServiceUnavailableException(
        'Bank list could not be completely loaded',
      );
    seen.add(next);
    cursor = next;
  } while (cursor);
  return [
    ...new Map(
      banks
        .filter((bank) => bank.active !== false && bank.name && bank.code)
        .map(({ name, code, slug }) => [code, { name, code, slug }]),
    ).values(),
  ];
}
