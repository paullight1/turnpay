import 'dart:async';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:trustpay_app/features/exchange/screens/kora_exchange_screen.dart';
import 'package:trustpay_app/services/kora_service.dart';
import 'package:trustpay_app/core/state/wallet_refresh_signal.dart';
import 'kora_service_test.dart' show quoteFixture, orderFixture;

class _Service extends KoraService {
  String cediBalance = '1000.00';
  int creates = 0,
      configs = 0,
      balanceReads = 0,
      historyReads = 0,
      statusReads = 0,
      verifications = 0;
  final status = Completer<KoraOrder>();
  @override
  Future<Map<String, dynamic>?> pendingMutation(String action) async => null;
  @override
  Future<Map<String, dynamic>> config() async {
    configs++;
    return {
      'enabled': true,
      'ghanaEnabled': true,
      'ghana': {'momoPayouts': true, 'momoCollections': true}
    };
  }

  @override
  Future<Map<String, String>> balances() async {
    balanceReads++;
    return {'GHS': cediBalance, 'NGN': '1000.00'};
  }

  @override
  Future<List<Map<String, dynamic>>> banks() async => [
        {'code': '058', 'name': 'Test Bank'}
      ];
  @override
  Future<List<Map<String, dynamic>>> operators() async => [
        {'slug': 'mtn-gh', 'name': 'MTN Ghana'}
      ];
  @override
  Future<List<KoraOrder>> orders() async {
    historyReads++;
    return [];
  }

  @override
  Future<KoraOrder> order(String id) {
    statusReads++;
    return status.future;
  }

  @override
  Future<KoraOrder> refreshOrder(String id) async {
    verifications++;
    return KoraOrder.fromJson({...orderFixture(), 'status': 'REFUNDED'});
  }

  @override
  Future<Map<String, dynamic>?> pendingAttempt() async => null;
  @override
  Future<KoraQuote> quote(
          {required String source,
          required String funding,
          required String amount,
          required String code,
          required String number}) async =>
      KoraQuote.fromJson(quoteFixture());
  @override
  Future<KoraOrder> createOrder(KoraQuote quote, String pin) async {
    creates++;
    return KoraOrder.fromJson(orderFixture());
  }
}

Future<void> openReview(WidgetTester tester) async {
  await tester.enterText(find.byKey(const Key('exchange-amount')), '10');
  await tester.ensureVisible(find.text('Continue'));
  await tester.pumpAndSettle();
  await tester.tap(find.text('Continue'));
  await tester.pumpAndSettle();
  await tester.tap(find.byKey(const Key('exchange-bank')));
  await tester.pumpAndSettle();
  await tester.tap(find.text('Test Bank').last);
  await tester.pumpAndSettle();
  await tester.enterText(
      find.byKey(const Key('exchange-recipient')), '0123456789');
  await tester.ensureVisible(find.text('Review exchange'));
  await tester.pumpAndSettle();
  await tester.tap(find.text('Review exchange'));
  await tester.pumpAndSettle();
}

class _ExpiredQuoteService extends _Service {
  int quotes = 0;
  @override
  Future<KoraQuote> quote(
      {required String source,
      required String funding,
      required String amount,
      required String code,
      required String number}) async {
    quotes++;
    return KoraQuote.fromJson({
      ...quoteFixture(),
      if (quotes == 1) 'expiresAt': '2020-01-01T00:00:00Z'
    });
  }
}

class _LostReplyService extends _Service {
  bool pending = false;
  int recoveries = 0;
  @override
  Future<KoraOrder> createOrder(KoraQuote quote, String pin) async {
    creates++;
    pending = true;
    throw TimeoutException('offline fixture');
  }

  @override
  Future<Map<String, dynamic>?> pendingAttempt() async =>
      pending ? {'quoteId': quoteFixture()['id']} : null;
  @override
  Future<KoraOrder?> recoverOrderAttempt(String quoteId) async {
    recoveries++;
    pending = false;
    return KoraOrder.fromJson(orderFixture());
  }
}

void main() {
  testWidgets(
      'shows a fee-inclusive shortfall and keeps the amount when editing on a narrow phone',
      (tester) async {
    tester.view.physicalSize = const Size(320, 720);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final service = _Service()..cediBalance = '10.00';
    await tester.pumpWidget(MaterialApp(
      builder: (context, child) => MediaQuery(
          data: MediaQuery.of(context)
              .copyWith(textScaler: const TextScaler.linear(1.5)),
          child: child!),
      home: KoraExchangeScreen(service: service),
    ));
    await tester.pumpAndSettle();
    await openReview(tester);
    expect(find.textContaining('₵0.10 short'), findsOneWidget);
    await tester.ensureVisible(find.text('Change amount'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Change amount'));
    await tester.pumpAndSettle();
    expect(
        tester
            .widget<TextField>(find.byKey(const Key('exchange-amount')))
            .controller!
            .text,
        '10');
    expect(service.creates, 0);
    expect(tester.takeException(), isNull);
    await tester.pumpWidget(const SizedBox());
  });
  testWidgets(
      'prioritizes cedi-to-naira and shows confirmed funding without calling it sent',
      (tester) async {
    final service = _Service();
    await tester.pumpWidget(MaterialApp(
        home: KoraExchangeScreen(
            service: service, authorize: (_) async => '2468')));
    await tester.pumpAndSettle();
    expect(find.text('Cedis to naira'), findsOneWidget);
    await openReview(tester);
    expect(find.text('Recipient receives'), findsOneWidget);
    expect(find.text('Verified Receiver'), findsOneWidget);
    expect(find.text('₵10.10'), findsOneWidget);
    await tester.ensureVisible(find.text('Confirm exchange'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Confirm exchange'));
    await tester.pumpAndSettle();
    expect(service.creates, 1);
    expect(find.text('Money confirmed'), findsOneWidget);
    expect(find.textContaining('Our team will release the payout'),
        findsOneWidget);
    expect(service.historyReads, 0);
    expect(find.text('Sent'), findsNothing);
    expect(find.text('Start another exchange'), findsOneWidget);
    await tester.ensureVisible(find.text('Start another exchange'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Start another exchange'));
    await tester.pumpAndSettle();
    expect(find.text('Cedis to naira'), findsOneWidget);
    expect(find.text('Money confirmed'), findsNothing);
    await tester.pumpWidget(const SizedBox());
  });

  testWidgets(
      'refreshing an expired quote keeps recipient details and requires a new confirmation',
      (tester) async {
    final service = _ExpiredQuoteService();
    int pins = 0;
    await tester.pumpWidget(MaterialApp(
        home: KoraExchangeScreen(
            service: service,
            authorize: (_) async {
              pins++;
              return '2468';
            })));
    await tester.pumpAndSettle();
    await openReview(tester);
    await tester.ensureVisible(find.text('Refresh quote'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Refresh quote'));
    await tester.pumpAndSettle();
    expect(service.quotes, 2);
    expect(pins, 0);
    expect(service.creates, 0);
    expect(find.text('Confirm exchange'), findsOneWidget);
    expect(find.text('Verified Receiver'), findsOneWidget);
    await tester.pumpWidget(const SizedBox());
  });

  testWidgets(
      'a lost confirmation opens the original receipt before a second PIN or debit',
      (tester) async {
    final service = _LostReplyService();
    int pins = 0;
    await tester.pumpWidget(MaterialApp(
        home: KoraExchangeScreen(
            service: service,
            authorize: (_) async {
              pins++;
              return '2468';
            })));
    await tester.pumpAndSettle();
    await openReview(tester);
    await tester.ensureVisible(find.text('Confirm exchange'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Confirm exchange'));
    await tester.pumpAndSettle();
    expect(find.text('Change recipient'), findsNothing);
    await tester.ensureVisible(find.text('Retry exchange'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Retry exchange'));
    await tester.pumpAndSettle();
    expect(service.recoveries, 1);
    expect(service.creates, 1);
    expect(pins, 1);
    expect(find.text('Money confirmed'), findsOneWidget);
    await tester.pumpWidget(const SizedBox());
  });

  testWidgets(
      'a slow receipt read is shared and cannot reopen an order after leaving it',
      (tester) async {
    final service = _Service();
    final order =
        KoraOrder.fromJson({...orderFixture(), 'autoReleasePending': true});
    await tester.pumpWidget(MaterialApp(
        home: KoraExchangeScreen(service: service, initialOrder: order)));
    await tester.pump();
    expect(find.textContaining('queued for automatic payout'), findsOneWidget);
    await tester.pump(const Duration(seconds: 31));
    expect(service.statusReads, 1);
    expect((service.configs, service.balanceReads, service.historyReads),
        (0, 0, 0));
    await tester.ensureVisible(find.text('Start another exchange'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Start another exchange'));
    await tester.pumpAndSettle();
    service.status.complete(order);
    await tester.pumpAndSettle();
    expect(find.text('Cedis to naira'), findsOneWidget);
    expect(find.text('Money confirmed'), findsNothing);
    expect((service.configs, service.balanceReads, service.historyReads),
        (1, 1, 0));
    await tester.pumpWidget(const SizedBox());
  });

  testWidgets(
      'manual status verification shows the source total refunded and updates the wallet once',
      (tester) async {
    final service = _Service();
    final sent = KoraOrder.fromJson({...orderFixture(), 'status': 'SENT'});
    service.status.complete(sent);
    await tester.pumpWidget(MaterialApp(
        home: KoraExchangeScreen(service: service, initialOrder: sent)));
    await tester.pumpAndSettle();
    final startingTick = walletRefreshSignal.tick;
    for (int i = 0; i < 2; i++) {
      await tester.ensureVisible(find.text('Check payment status'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Check payment status'));
      await tester.pumpAndSettle();
    }
    expect(service.verifications, 2);
    expect(walletRefreshSignal.tick, startingTick + 1);
    expect(find.text('Returned to wallet'), findsOneWidget);
    expect(find.text('₵10.10'), findsOneWidget);
    await tester.pumpWidget(const SizedBox());
  });
}
