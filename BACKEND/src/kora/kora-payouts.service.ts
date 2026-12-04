import {
  BadRequestException,
  ConflictException,
  Injectable,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Decimal } from '@prisma/client/runtime/library';
import {
  KoraClient,
  asRecord,
  parseKoraMoney,
  providerText,
} from './kora.client';

// Kora integrations can return destination data at either level. Every supplied
// representation must agree before the ledger can settle or refund the payout.
function payoutRecipients(data: Record<string, unknown>, type: string) {
  return [data[type], asRecord(data.destination)[type]]
    .filter((value) => value !== undefined && value !== null)
    .map(asRecord);
}

function matchesBankField(expected: string, ...fields: unknown[]) {
  const supplied = fields.filter(
    (value) => value !== undefined && value !== null,
  );
  return supplied.length > 0 && supplied.every((value) => value === expected);
}

@Injectable()
export class KoraPayoutsService {
  constructor(
    private readonly client: KoraClient,
    private readonly config: ConfigService,
  ) {}
  async resolveRecipient(
    number: string,
    operatorSlug: string,
    amount?: Decimal,
  ) {
    if (!/^233\d{9}$/.test(number))
      throw new BadRequestException('Enter a Ghana number starting with 233');
    const operators = await this.operators();
    const operator = operators.find((item) => item.slug === operatorSlug);
    if (!operator?.code)
      throw new BadRequestException('Choose an available Ghana MoMo network');
    if (amount) {
      for (const field of ['min', 'max'] as const) {
        const raw = operator[field];
        if (raw === undefined || raw === null) continue;
        const value = String(raw);
        if (!/^\d+(\.\d{1,2})?$/.test(value))
          throw new ConflictException(
            'The mobile network payout limits could not be verified',
          );
        if (field === 'min' ? amount.lt(value) : amount.gt(value))
          throw new BadRequestException(
            `The mobile network ${field === 'min' ? 'minimum' : 'maximum'} payout is GHS ${value}`,
          );
      }
    }
    const result = await this.client.request(
      'POST',
      '/misc/mobile-money/resolve',
      { mobileMoneyCode: operator.code, phoneNumber: number, currency: 'GH' },
    );
    const name = providerText(result.account_name).trim();
    if (
      !name ||
      providerText(result.phone_number).replace(/^\+/, '') !== number ||
      result.mobile_money_code !== operator.code
    )
      throw new BadRequestException('The MoMo recipient could not be verified');
    return { name, operator: operatorSlug, number };
  }
  async operators() {
    return this.client.request<
      Array<{
        slug: string;
        code: string;
        name: string;
        min?: string | number;
        max?: string | number;
      }>
    >('GET', '/misc/mobile-money', undefined, { countryCode: 'GH' });
  }
  async balance(currency: 'GHS' | 'NGN' = 'GHS') {
    const balances = await this.client.request('GET', '/balances');
    const raw = asRecord(balances[currency]).available_balance;
    const text =
      typeof raw === 'string' || typeof raw === 'number' ? String(raw) : '';
    if (!/^\d+(\.\d{1,2})?$/.test(text))
      throw new ConflictException(
        `${currency} payout balance could not be verified`,
      );
    return new Decimal(text);
  }
  async sendMomo(input: {
    reference: string;
    amount: Decimal;
    number: string;
    operator: string;
    name: string;
    email: string;
  }) {
    return this.client.request('POST', '/transactions/disburse', {
      reference: input.reference,
      destination: {
        type: 'mobile_money',
        amount: input.amount,
        currency: 'GHS',
        mobile_money: { operator: input.operator, mobile_number: input.number },
        customer: { name: input.name, email: input.email },
      },
    });
  }
  async sendExchange(input: {
    reference: string;
    amount: Decimal;
    currency: 'GHS' | 'NGN';
    number: string;
    code: string;
    name: string;
    email: string;
    senderName: string | null;
  }) {
    const remittance =
      this.config.get('KORA_EXCHANGE_PAYOUT_MODE') === 'REMITTANCE';
    const bank = input.currency === 'NGN';
    return this.client.request(
      'POST',
      remittance
        ? '/transactions/disburse/remittance'
        : '/transactions/disburse',
      {
        reference: input.reference,
        destination: {
          type: bank ? 'bank_account' : 'mobile_money',
          amount: input.amount,
          currency: input.currency,
          ...(bank
            ? { bank_account: { bank: input.code, account: input.number } }
            : {
                mobile_money: {
                  operator: input.code,
                  mobile_number: input.number,
                },
              }),
          customer: { name: input.name, email: input.email },
        },
        ...(remittance
          ? { remittance_data: { sender_name: input.senderName } }
          : {}),
      },
    );
  }
  async verifyBank(
    reference: string,
    amount: Decimal,
    account: string,
    code: string,
  ) {
    const data = await this.client.request(
      'GET',
      `/transactions/${encodeURIComponent(reference)}`,
    );
    const banks = payoutRecipients(data, 'bank_account');
    if (
      data.reference !== reference ||
      data.currency !== 'NGN' ||
      !parseKoraMoney(data.amount).eq(amount) ||
      !banks.length ||
      !banks.every(
        (bank) =>
          matchesBankField(code, bank.bank_code, bank.bank) &&
          matchesBankField(account, bank.account_number, bank.account),
      )
    ) {
      throw new ConflictException(
        'Naira payout confirmation does not match its destination',
      );
    }
    return providerText(data.status).toLowerCase();
  }
  async verify(
    reference: string,
    expected: { amount: Decimal; number: string; operator: string },
  ) {
    const data = await this.client.request(
      'GET',
      `/transactions/${encodeURIComponent(reference)}`,
    );
    const mobiles = payoutRecipients(data, 'mobile_money');
    if (
      data.reference !== reference ||
      data.currency !== 'GHS' ||
      !parseKoraMoney(data.amount).eq(expected.amount) ||
      !mobiles.length ||
      !mobiles.every(
        (mobile) =>
          providerText(mobile.mobile_number).replace(/^\+/, '') ===
            expected.number && mobile.operator === expected.operator,
      )
    )
      throw new ConflictException(
        'Ghana payout confirmation does not match its destination',
      );
    return providerText(data.status).toLowerCase();
  }
}
