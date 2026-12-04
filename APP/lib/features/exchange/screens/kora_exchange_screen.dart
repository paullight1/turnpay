import 'dart:async';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:go_router/go_router.dart';
import '../../../core/router/app_router.dart';
import '../../../core/money/money_value.dart';
import '../../../core/theme/app_theme.dart';
import '../../../core/widgets/tp_page_header.dart';
import '../../../core/state/wallet_refresh_signal.dart';
import '../../../services/kora_service.dart';
import '../../ghana/ghana_widgets.dart';
import 'manual_exchange_screen.dart';
import '../widgets/exchange_introduction.dart';
import '../services/manual_exchange_service.dart';

class ExchangeEntryScreen extends StatefulWidget {
  final bool showBackButton, active;
  final KoraService? service;
  final ManualExchangeService? manualService;
  const ExchangeEntryScreen(
      {super.key,
      this.showBackButton = true,
      this.active = true,
      this.service,
      this.manualService});
  @override
  State<ExchangeEntryScreen> createState() => _ExchangeEntryScreenState();
}

class _ExchangeEntryScreenState extends State<ExchangeEntryScreen> {
  late final _service = widget.service ?? KoraService();
  late final _manual = widget.manualService ?? ManualExchangeService();
  late Future<Map<String, dynamic>> _future;
  late Future<String?> _receiptRecovery;
  @override
  void initState() {
    super.initState();
    _receiptRecovery =
        _manual.latestExchangeOrderId().catchError((Object _) => null);
    _future = _entry();
  }

  Future<Map<String, dynamic>> _entry() async {
    final (config, providerAttempt, manualAttempts) = await (
      _service.config(),
      _service.pendingAttempt(),
      _manual.pendingCreateAttempts(),
    ).wait;
    final providerPending = providerAttempt != null;
    final manualPending =
        manualAttempts.any((attempt) => attempt.action == 'create');
    return {
      ...config,
      'hasPending': providerPending,
      'manualRecovery': manualPending,
      'resumePending': providerPending || manualPending
    };
  }

  @override
  Widget build(BuildContext context) => FutureBuilder<Map<String, dynamic>>(
      future: _future,
      builder: (context, snapshot) {
        if (snapshot.hasError) {
          return Scaffold(
              appBar: const TpAppHeader(label: 'Exchange'),
              body: Center(
                  child: Column(mainAxisSize: MainAxisSize.min, children: [
                const Text('Exchange availability could not load.'),
                FutureBuilder<String?>(
                    future: _receiptRecovery,
                    builder: (context, recovery) {
                      final id = recovery.data;
                      if (id == null) return const SizedBox.shrink();
                      return Padding(
                          padding: const EdgeInsets.all(24),
                          child: Column(
                              crossAxisAlignment: CrossAxisAlignment.stretch,
                              children: [
                                Text('Your previous exchange is saved',
                                    style: AppTextStyles.headingM),
                                const SizedBox(height: 12),
                                Text(
                                    'Do not make another transfer if you already paid. Reconnect and upload the receipt to your original exchange.',
                                    style: AppTextStyles.bodyM),
                                const SizedBox(height: 16),
                                FilledButton(
                                    onPressed: () => context
                                        .push(AppRoutes.exchangeOrderFor(id)),
                                    child:
                                        const Text('Continue receipt upload')),
                              ]));
                    }),
                TextButton(
                    onPressed: () => setState(() {
                          _future = _entry();
                        }),
                    child: const Text('Try again'))
              ])));
        }
        if (!snapshot.hasData) {
          return const Scaffold(
              body: Center(child: CircularProgressIndicator()));
        }
        final providerExchange = usesProviderExchange(snapshot.data!);
        if (providerExchange && snapshot.data!['manualRecovery'] == true) {
          return Scaffold(
            appBar: const TpAppHeader(label: 'Exchange'),
            body: SafeArea(
                child: ListView(padding: const EdgeInsets.all(24), children: [
              Icon(Icons.restore_rounded, color: AppColors.primary, size: 40),
              const SizedBox(height: 24),
              Text('Your exchange request needs recovery',
                  style: AppTextStyles.headingXL),
              const SizedBox(height: 12),
              Text(
                  'Retry the original request with the same details. TrustPay will reuse its protected request key instead of creating a duplicate.',
                  style: AppTextStyles.bodyM),
              const SizedBox(height: 28),
              FilledButton(
                  onPressed: () => Navigator.of(context).push(MaterialPageRoute(
                      builder: (_) => ManualExchangeScreen(service: _manual))),
                  child: const Text('Retry original request')),
              const SizedBox(height: 12),
              OutlinedButton(
                  onPressed: () => Navigator.of(context).push(MaterialPageRoute(
                      builder: (_) => KoraExchangeScreen(
                          service: _service, initialConfig: snapshot.data))),
                  child: const Text('Other exchange history')),
            ])),
          );
        }
        return ExchangeIntroductionGate(
          showBackButton: widget.showBackButton,
          manualTransfer: !providerExchange,
          resumePending: snapshot.data!['resumePending'] == true,
          builder: (_) => providerExchange
              ? KoraExchangeScreen(
                  service: _service,
                  initialConfig: snapshot.data,
                  showBackButton: widget.showBackButton,
                  active: widget.active)
              : ManualExchangeScreen(
                  service: _manual,
                  showBackButton: widget.showBackButton,
                  active: widget.active),
        );
      });
}

class KoraExchangeScreen extends StatefulWidget {
  final KoraService? service;
  final KoraOrder? initialOrder;
  final Map<String, dynamic>? initialConfig;
  final bool showBackButton, active;
  final Future<String?> Function(BuildContext)? authorize;
  const KoraExchangeScreen(
      {super.key,
      this.service,
      this.initialOrder,
      this.initialConfig,
      this.authorize,
      this.showBackButton = true,
      this.active = true});
  @override
  State<KoraExchangeScreen> createState() => _KoraExchangeScreenState();
}

class _KoraExchangeScreenState extends State<KoraExchangeScreen>
    with WidgetsBindingObserver {
  late final KoraService _service;
  late Future<Map<String, dynamic>> _config;
  late Future<Map<String, String>> _balances;
  Future<List<Map<String, dynamic>>>? _recipients;
  final _amount = TextEditingController(), _recipient = TextEditingController();
  final _scroll = ScrollController();
  String _source = 'GHS', _funding = 'WALLET';
  String? _code, _message;
  KoraQuote? _quote;
  KoraOrder? _order;
  int _step = 0;
  bool _busy = false,
      _restoreComplete = false,
      _pending = false,
      _foreground = true;
  Timer? _timer, _quoteTimer;
  Future<void>? _statusRequest;
  @override
  void initState() {
    super.initState();
    _service = widget.service ?? KoraService();
    _order = widget.initialOrder;
    WidgetsBinding.instance.addObserver(this);
    if (widget.initialOrder == null) {
      _load(config: widget.initialConfig);
      unawaited(_restore());
    } else {
      _restoreComplete = true;
      if (widget.active) unawaited(_refreshOrder());
    }
    _timer = Timer.periodic(const Duration(seconds: 15), (_) {
      if (widget.active &&
          _foreground &&
          !_busy &&
          _order?.active == true &&
          TickerMode.valuesOf(context).enabled &&
          ModalRoute.of(context)?.isCurrent != false) {
        unawaited(_refreshOrder());
      }
    });
  }

  void _load({Map<String, dynamic>? config}) {
    _config = config == null ? _service.config() : Future.value(config);
    _balances = _service.balances();
    _config.ignore();
    _balances.ignore();
  }

  Future<void> _restore() async {
    try {
      final pending = await _service.pendingAttempt();
      if (pending != null) {
        final quoteId = pending['quoteId'] as String;
        final existing = await _service.recoverOrderAttempt(quoteId);
        if (existing != null) {
          if (mounted) setState(() => _order = existing);
        } else {
          final quote = await _service.getQuote(quoteId);
          if (mounted) {
            setState(() {
              _quote = quote;
              _source = quote.sourceCurrency;
              _funding = quote.fundingSource;
              _amount.text = quote.amount;
              _code = quote.destinationCode;
              _recipient.clear();
              _pending = true;
              _step = 2;
            });
          }
        }
      } else {
        final momo = await _service.pendingMutation('kora-momo-create');
        if (momo?['orderId'] is String) {
          final existing = await _service.order(momo!['orderId'] as String);
          await _service.acknowledgeOrder(existing);
          if (mounted) setState(() => _order = existing);
        }
      }
      if (mounted) setState(() => _restoreComplete = true);
    } catch (error) {
      if (mounted) {
        setState(() {
          _message = ghanaError(error);
          if (error is KoraQuoteExpired) {
            _restoreComplete = true;
            _quote = null;
            _pending = false;
            _step = 0;
          }
        });
      }
    }
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    _foreground = state == AppLifecycleState.resumed;
    if (_foreground && widget.active && _order != null) {
      unawaited(_refreshOrder());
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _timer?.cancel();
    _quoteTimer?.cancel();
    _amount.dispose();
    _recipient.dispose();
    _scroll.dispose();
    super.dispose();
  }

  void _top() {
    FocusManager.instance.primaryFocus?.unfocus();
    if (_scroll.hasClients) {
      _scroll.animateTo(0,
          duration: const Duration(milliseconds: 180), curve: Curves.easeOut);
    }
  }

  Future<void> _run(Future<void> Function() operation) async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _message = null;
    });
    try {
      await operation();
    } catch (error) {
      if (mounted) {
        setState(() {
          _message = ghanaError(error);
          if (error is KoraQuoteExpired) {
            _quote = null;
            _pending = false;
            _step = 0;
          }
        });
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _continue() => _run(() async {
        if (_step == 0) {
          if (!RegExp(r'^\d+(\.\d{1,2})?$').hasMatch(_amount.text) ||
              RegExp(r'^0*(\.0*)?$').hasMatch(_amount.text)) {
            throw const FormatException(
                'Enter the amount you want to exchange.');
          }
          setState(() {
            _step = 1;
            _recipients =
                _source == 'GHS' ? _service.banks() : _service.operators();
          });
          _top();
          return;
        }
        if (_code == null) {
          throw FormatException(_source == 'GHS'
              ? 'Choose the receiving bank.'
              : 'Choose the MoMo network.');
        }
        await _requestQuote();
      });

  Future<void> _requestQuote() async {
    if (_source == 'GHS' &&
        !RegExp(r'^\d{10}$').hasMatch(_recipient.text.trim())) {
      throw const FormatException(
          'Enter the 10-digit Nigerian account number.');
    }
    final quote = await _service.quote(
        source: _source,
        funding: _funding,
        amount: _amount.text,
        code: _code!,
        number: _recipient.text.trim());
    if (mounted) {
      setState(() {
        _quote = quote;
        _step = 2;
      });
      _quoteTimer?.cancel();
      _quoteTimer = Timer(quote.expiresAt.difference(DateTime.now()), () {
        if (mounted && _quote == quote && _order == null) setState(() {});
      });
    }
    if (mounted) _top();
  }

  void _editRecipient() {
    _quoteTimer?.cancel();
    setState(() {
      _step = 1;
      _quote = null;
      _recipients ??=
          _source == 'GHS' ? _service.banks() : _service.operators();
    });
    _top();
  }

  Future<void> _confirmExchange() => _run(() async {
        final quote = _quote;
        if (!_restoreComplete || quote == null) return;
        if (_pending) {
          final recovered = await _service.recoverOrderAttempt(quote.id);
          if (!mounted) return;
          if (recovered != null) {
            _showCreated(recovered);
            return;
          }
        }
        if (!_pending && !quote.expiresAt.isAfter(DateTime.now())) {
          if (_recipient.text.isEmpty) {
            _editRecipient();
          } else {
            await _requestQuote();
          }
          return;
        }
        final pin = await (widget.authorize ?? requireGhanaPin)(context);
        if (pin == null || !mounted) return;
        if (!_pending && !quote.expiresAt.isAfter(DateTime.now())) return;
        try {
          final order = await _service.createOrder(quote, pin);
          if (mounted) _showCreated(order);
        } catch (_) {
          // A dropped response can follow a committed debit. Keep this quote
          // locked until the durable attempt has been checked.
          if (mounted) setState(() => _pending = true);
          final saved = await _service.pendingAttempt();
          if (mounted && saved != null && saved['quoteId'] != quote.id) {
            setState(() => _restoreComplete = false);
            await _restore();
            return;
          }
          if (mounted) setState(() => _pending = saved != null);
          rethrow;
        }
      });

  void _showCreated(KoraOrder order) {
    _quoteTimer?.cancel();
    setState(() {
      _order = order;
      _pending = false;
    });
    walletRefreshSignal.bump();
    _top();
  }

  Future<void> _refreshOrder({bool verifyProvider = false}) {
    final current = _order;
    if (current == null) return Future.value();
    if (_statusRequest != null) return _statusRequest!;
    final request = _readStatus(current, verifyProvider);
    setState(() {
      _statusRequest = request;
    });
    return request.whenComplete(() {
      if (mounted && _statusRequest == request)
        setState(() => _statusRequest = null);
    });
  }

  Future<void> _readStatus(KoraOrder current, bool verifyProvider) async {
    try {
      final next = verifyProvider
          ? await _service.refreshOrder(current.id)
          : await _service.order(current.id);
      if (!mounted || _order?.id != current.id || next.id != current.id) return;
      if (next.status == 'REFUNDED' && current.status != 'REFUNDED') {
        walletRefreshSignal.bump();
      }
      setState(() {
        _order = next;
        _message = null;
      });
    } catch (error) {
      if (mounted && _order?.id == current.id)
        setState(() => _message = ghanaError(error));
    }
  }

  @override
  Widget build(BuildContext context) {
    AppColors.watch(context);
    return Scaffold(
        backgroundColor: AppColors.background,
        appBar:
            widget.showBackButton ? const TpAppHeader(label: 'Exchange') : null,
        body: RefreshIndicator(
            onRefresh: () async {
              if (_order != null) {
                await _refreshOrder();
              } else {
                setState(() => _load());
                try {
                  await (_config, _balances).wait;
                } catch (_) {
                  // Each field displays its own refresh error.
                }
              }
            },
            child: ListView(
                controller: _scroll,
                physics: const AlwaysScrollableScrollPhysics(),
                padding: const EdgeInsets.all(20),
                children: [
                  if (_order != null)
                    ..._orderWidgets(_order!)
                  else if (!_restoreComplete && _message != null)
                    OutlinedButton(
                        onPressed: _busy ? null : () => _run(_restore),
                        child: const Text('Check original exchange'))
                  else if (!_restoreComplete)
                    const Center(child: CircularProgressIndicator())
                  else ...[
                    Text(_source == 'GHS' ? 'Cedis to naira' : 'Naira to cedis',
                        style: AppTextStyles.headingL),
                    const SizedBox(height: 8),
                    Text('Choose an amount. We’ll show exactly what arrives.',
                        style: AppTextStyles.bodyM),
                    const SizedBox(height: 20),
                    Row(
                        children: List.generate(
                            3,
                            (index) => Expanded(
                                child: Container(
                                    margin: const EdgeInsets.only(right: 6),
                                    padding: const EdgeInsets.symmetric(
                                        vertical: 10),
                                    decoration: BoxDecoration(
                                        color: index == _step
                                            ? AppColors.primary
                                            : AppColors.surface,
                                        borderRadius: BorderRadius.circular(8)),
                                    child: Text(
                                        [
                                          '1 Amount',
                                          '2 Receive',
                                          '3 Review'
                                        ][index],
                                        textAlign: TextAlign.center,
                                        style: TextStyle(
                                            fontWeight: FontWeight.w700,
                                            color: index == _step
                                                ? Colors.white
                                                : AppColors.textSecondary)))))),
                    const SizedBox(height: 24),
                    FutureBuilder<Map<String, dynamic>>(
                        future: _config,
                        builder: (context, snapshot) {
                          if (snapshot.hasError) {
                            return _notice(
                                'Exchange availability could not load. Pull down to try again.');
                          }
                          if (!snapshot.hasData) {
                            return const Center(
                                child: CircularProgressIndicator());
                          }
                          if (snapshot.data!['enabled'] != true) {
                            return Column(children: [
                              _notice(
                                  'New exchange payouts are currently unavailable. You can track previous payments in History.'),
                              if (_pending)
                                TextButton(
                                    onPressed:
                                        _busy ? null : () => _run(_restore),
                                    child:
                                        const Text('Check original exchange')),
                              TextButton(
                                  onPressed: () =>
                                      context.push(AppRoutes.activity),
                                  child: const Text('View exchange history')),
                            ]);
                          }
                          final ghana = snapshot.data!['ghana'] is Map
                              ? Map<String, dynamic>.from(
                                  snapshot.data!['ghana'] as Map)
                              : <String, dynamic>{};
                          return Column(
                              crossAxisAlignment: CrossAxisAlignment.stretch,
                              children: [
                                if (_step == 0) ...[
                                  Wrap(spacing: 8, runSpacing: 8, children: [
                                    ChoiceChip(
                                        label: const Text('Cedis → Naira'),
                                        selected: _source == 'GHS',
                                        onSelected: _busy
                                            ? null
                                            : (_) => setState(() {
                                                  _source = 'GHS';
                                                  _code = null;
                                                  _recipient.clear();
                                                })),
                                    ChoiceChip(
                                        label: const Text('Naira → Cedis'),
                                        selected: _source == 'NGN',
                                        onSelected: _busy ||
                                                ghana['momoPayouts'] != true
                                            ? null
                                            : (_) => setState(() {
                                                  _source = 'NGN';
                                                  _funding = 'WALLET';
                                                  _code = null;
                                                  _recipient.clear();
                                                }))
                                  ]),
                                  const SizedBox(height: 24),
                                  Text(
                                      'Amount to exchange in ${_source == 'GHS' ? 'cedis' : 'naira'}',
                                      style: AppTextStyles.headingM),
                                  const SizedBox(height: 12),
                                  TextField(
                                      key: const Key('exchange-amount'),
                                      controller: _amount,
                                      enabled: !_busy,
                                      keyboardType:
                                          const TextInputType.numberWithOptions(
                                              decimal: true),
                                      inputFormatters: [
                                        FilteringTextInputFormatter.allow(
                                            RegExp(r'[0-9.]'))
                                      ],
                                      style: const TextStyle(
                                          fontSize: 38,
                                          fontWeight: FontWeight.w800),
                                      decoration: InputDecoration(
                                          prefixText:
                                              _source == 'GHS' ? '₵ ' : '₦ ',
                                          hintText: '0.00',
                                          labelText: 'Amount')),
                                  const SizedBox(height: 12),
                                  FutureBuilder<Map<String, String>>(
                                      future: _balances,
                                      builder: (context, snapshot) => Text(
                                          snapshot.hasError ||
                                                  (snapshot.hasData &&
                                                      snapshot.data![_source] ==
                                                          null)
                                              ? 'Balance unavailable'
                                              : snapshot.hasData &&
                                                      snapshot.data![_source] !=
                                                          null
                                                  ? 'Available: ${koraMoney(snapshot.data![_source]!, _source)}'
                                                  : 'Checking available balance…',
                                          style: AppTextStyles.bodyS)),
                                  const SizedBox(height: 24),
                                  Text('Pay with',
                                      style: AppTextStyles.headingM),
                                  const SizedBox(height: 8),
                                  _choice(
                                      'TrustPay balance',
                                      'Use money already in your wallet.',
                                      'WALLET'),
                                  if (_source == 'GHS' &&
                                      ghana['momoCollections'] == true)
                                    _choice(
                                        'MoMo',
                                        'Approve a payment on your phone.',
                                        'EXTERNAL'),
                                  const SizedBox(height: 20),
                                  FilledButton(
                                      onPressed: _busy ? null : _continue,
                                      child: const Text('Continue')),
                                ],
                                if (_step == 1) ...[
                                  Text(
                                      _source == 'GHS'
                                          ? 'Where should the naira go?'
                                          : 'Where should the cedis go?',
                                      style: AppTextStyles.headingM),
                                  const SizedBox(height: 16),
                                  FutureBuilder<List<Map<String, dynamic>>>(
                                      future: _recipients,
                                      builder: (context, snapshot) {
                                        if (snapshot.hasError) {
                                          return OutlinedButton.icon(
                                            onPressed: _busy
                                                ? null
                                                : () => setState(() {
                                                      _recipients =
                                                          _source == 'GHS'
                                                              ? _service.banks()
                                                              : _service
                                                                  .operators();
                                                    }),
                                            icon: const Icon(Icons.refresh),
                                            label: Text(_source == 'GHS'
                                                ? 'Retry bank list'
                                                : 'Retry MoMo networks'),
                                          );
                                        }
                                        if (!snapshot.hasData) {
                                          return const LinearProgressIndicator();
                                        }
                                        return DropdownButtonFormField<String>(
                                            key: const Key('exchange-bank'),
                                            initialValue: _code,
                                            isExpanded: true,
                                            decoration: InputDecoration(
                                                labelText: _source == 'GHS'
                                                    ? 'Receiving bank'
                                                    : 'MoMo network'),
                                            items: snapshot.data!
                                                .map((bank) => DropdownMenuItem(
                                                    value:
                                                        '${bank[_source == 'GHS' ? 'code' : 'slug']}',
                                                    child: Text(
                                                        '${bank['name']}',
                                                        overflow: TextOverflow
                                                            .ellipsis)))
                                                .toList(),
                                            onChanged: _busy
                                                ? null
                                                : (value) => setState(
                                                    () => _code = value));
                                      }),
                                  const SizedBox(height: 16),
                                  TextField(
                                      key: const Key('exchange-recipient'),
                                      controller: _recipient,
                                      enabled: !_busy,
                                      keyboardType: TextInputType.phone,
                                      decoration: InputDecoration(
                                          labelText: _source == 'GHS'
                                              ? 'Receiving account number'
                                              : 'Receiving MoMo number',
                                          hintText: _source == 'GHS'
                                              ? '10-digit account number'
                                              : '0241234567')),
                                  const SizedBox(height: 24),
                                  FilledButton(
                                      onPressed: _busy ? null : _continue,
                                      child: Text(_busy
                                          ? 'Checking recipient…'
                                          : 'Review exchange')),
                                  TextButton(
                                      onPressed: _busy
                                          ? null
                                          : () => setState(() => _step = 0),
                                      child: const Text('Back')),
                                ],
                                if (_step == 2 && _quote != null) ...[
                                  ..._quoteWidgets(_quote!),
                                  if (!_pending &&
                                      _quote!.fundingSource == 'WALLET')
                                    _balanceShortfall(_quote!),
                                  const SizedBox(height: 20),
                                  if (_pending)
                                    _notice(
                                        'We’ll check your original exchange before asking you to confirm again.'),
                                  if (!_pending &&
                                      !_quote!.expiresAt
                                          .isAfter(DateTime.now()))
                                    _notice(
                                        'This quote has expired. Refresh it to see the current rate and amount.'),
                                  FilledButton(
                                      onPressed: _busy || !_restoreComplete
                                          ? null
                                          : _confirmExchange,
                                      child: Text(_busy
                                          ? 'Confirming…'
                                          : _pending
                                              ? 'Retry exchange'
                                              : !_quote!.expiresAt
                                                      .isAfter(DateTime.now())
                                                  ? 'Refresh quote'
                                                  : 'Confirm exchange')),
                                  if (!_pending)
                                    TextButton(
                                        onPressed:
                                            _busy ? null : _editRecipient,
                                        child: const Text('Change recipient')),
                                ],
                              ]);
                        }),
                  ],
                  if (_message != null) ...[
                    const SizedBox(height: 16),
                    _notice(_message!)
                  ],
                ])));
  }

  Widget _choice(String title, String subtitle, String value) => Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: InkWell(
          onTap: _busy ? null : () => setState(() => _funding = value),
          borderRadius: BorderRadius.circular(12),
          child: Container(
              padding: const EdgeInsets.all(16),
              decoration: BoxDecoration(
                  border: Border.all(
                      color: _funding == value
                          ? AppColors.primary
                          : AppColors.border),
                  borderRadius: BorderRadius.circular(12)),
              child: Row(children: [
                Icon(
                    _funding == value
                        ? Icons.radio_button_checked
                        : Icons.radio_button_off,
                    color: AppColors.primary),
                const SizedBox(width: 12),
                Expanded(
                    child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                      Text(title,
                          style: const TextStyle(fontWeight: FontWeight.w700)),
                      Text(subtitle, style: AppTextStyles.bodyS)
                    ]))
              ]))));
  Widget _notice(String text) => Container(
      width: double.infinity,
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
          color: AppColors.surface,
          border: Border.all(color: AppColors.border),
          borderRadius: BorderRadius.circular(12)),
      child: Text(text));

  Widget _balanceShortfall(KoraQuote quote) =>
      FutureBuilder<Map<String, String>>(
        future: _balances,
        builder: (context, snapshot) {
          final balance = snapshot.data?[quote.sourceCurrency];
          if (balance == null) return const SizedBox.shrink();
          final shortfall = MoneyValue.parse(quote.total).minorUnits -
              MoneyValue.parse(balance).minorUnits;
          if (shortfall <= BigInt.zero) return const SizedBox.shrink();
          final amount = koraMoney(
              MoneyValue.fromMinorUnits(shortfall).decimalString,
              quote.sourceCurrency);
          return Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                const SizedBox(height: 12),
                _notice(
                    'Your last wallet balance is $amount short of the total, including the fee.'),
                TextButton(
                    onPressed: _busy
                        ? null
                        : () {
                            _quoteTimer?.cancel();
                            setState(() {
                              _quote = null;
                              _step = 0;
                            });
                            _top();
                          },
                    child: const Text('Change amount')),
              ]);
        },
      );
  List<Widget> _quoteWidgets(KoraQuote q) => [
        const Text('Recipient receives',
            style: TextStyle(fontSize: 16, fontWeight: FontWeight.w600)),
        const SizedBox(height: 8),
        Text(koraMoney(q.targetAmount, q.targetCurrency),
            style: const TextStyle(fontSize: 38, fontWeight: FontWeight.w800)),
        const SizedBox(height: 20),
        Text(q.destinationName, style: AppTextStyles.headingM),
        Text(q.destinationMasked, style: AppTextStyles.bodyM),
        const SizedBox(height: 24),
        _line('Amount', koraMoney(q.amount, q.sourceCurrency)),
        _line('Fee', koraMoney(q.fee, q.sourceCurrency)),
        const Divider(),
        _line('Total to pay', koraMoney(q.total, q.sourceCurrency)),
        const SizedBox(height: 12),
        Text('1 ${q.sourceCurrency} = ${q.rate} ${q.targetCurrency}',
            style: AppTextStyles.bodyS),
        const SizedBox(height: 8),
        const Text(
            'Check the amount and recipient. Your transaction PIN approves this request.'),
      ];
  Widget _line(String label, String value) => Padding(
      padding: const EdgeInsets.symmetric(vertical: 6),
      child:
          Wrap(alignment: WrapAlignment.spaceBetween, spacing: 12, children: [
        Text(label),
        Text(value,
            style: const TextStyle(fontWeight: FontWeight.bold, fontSize: 17))
      ]));
  List<Widget> _orderWidgets(KoraOrder order) => [
        Icon(
            order.status == 'SENT'
                ? Icons.check_circle_rounded
                : Icons.schedule_rounded,
            size: 48,
            color: AppColors.primary),
        const SizedBox(height: 16),
        Text(order.label, style: AppTextStyles.headingL),
        const SizedBox(height: 12),
        Text(koraMoney(order.quote.targetAmount, order.quote.targetCurrency),
            style: const TextStyle(fontSize: 36, fontWeight: FontWeight.w800)),
        const SizedBox(height: 12),
        Text(order.quote.destinationName, style: AppTextStyles.headingM),
        Text(order.quote.destinationMasked),
        const SizedBox(height: 20),
        if (order.status == 'READY') ...[
          _notice(order.autoReleasePending
              ? 'Your payment is confirmed and queued for automatic payout.'
              : 'Your payment is confirmed. Our team will release the payout.')
        ],
        if (order.status == 'PROCESSING')
          const Text(
              'Your payout is being processed. We will update this page when the provider confirms it.'),
        if (order.status == 'AWAITING_PAYMENT')
          KoraMomoPaymentCard(
              key: ValueKey(order.id),
              service: _service,
              orderId: order.id,
              initialPayment: order.payment,
              onConfirmed: () => unawaited(_refreshOrder())),
        const SizedBox(height: 20),
        _line('Exchange fee',
            koraMoney(order.quote.fee, order.quote.sourceCurrency)),
        _line(
            order.status == 'REFUNDED'
                ? 'Returned to wallet'
                : order.quote.fundingSource == 'WALLET'
                    ? 'Paid from wallet'
                    : 'Payment total',
            koraMoney(order.quote.total, order.quote.sourceCurrency)),
        const SizedBox(height: 12),
        SelectableText(order.reference, style: AppTextStyles.bodyS),
        const SizedBox(height: 12),
        OutlinedButton(
            onPressed: _statusRequest != null
                ? null
                : () => _refreshOrder(verifyProvider: true),
            child: Text(_statusRequest != null
                ? 'Checking status…'
                : 'Check payment status')),
        const SizedBox(height: 8),
        OutlinedButton(
            onPressed: () {
              setState(() {
                _statusRequest = null;
                _order = null;
                _quote = null;
                _step = 0;
                _amount.clear();
                _recipient.clear();
                _code = null;
                _message = null;
                _pending = false;
                _restoreComplete = false;
                _load();
              });
              unawaited(_restore());
              _top();
            },
            child: const Text('Start another exchange')),
      ];
}
