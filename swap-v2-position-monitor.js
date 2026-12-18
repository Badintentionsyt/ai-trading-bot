"use strict";

const { USDC_MINT } = require("./trading-constants");
const { safeErrorCode } = require("./runtime-hardening");
const { evaluateAdaptiveTrailingExit, evaluateLiquidityShock, evaluateProfitVelocity } = require("./trade-intelligence");
const { evaluateMomentumRollover } = require("./realtime-market-engine");
const { chooseExitSignal } = require("./sell-exit-operations");
const { classifyProfitRegime } = require("./predator-six-engine");
const { evaluateExecutableProfitLock } = require("./predator-four-engine-upgrade");
const { evaluateAdaptiveExitParameters } = require("./predator-nine-five-upgrade");

const USDC_DECIMALS = 1_000_000n;

function positiveRaw(value, name) {
  const raw = String(value || "");
  if (!/^\d+$/.test(raw) || BigInt(raw) <= 0n) throw new Error(name + "_INVALID");
  return raw;
}

function quotePriceImpactPercent(response) {
  const raw = response?.priceImpactPct;
  if (raw === undefined || raw === null || raw === "") return null;
  const decimal = Number(raw);
  if (!Number.isFinite(decimal) || decimal < -1 || decimal > 1) return null;
  return Number((decimal * 100).toFixed(3));
}

class SwapV2PositionMonitor {
  constructor({
    riskManager,
    executor,
    walletAddress,
    stopLossPercent = 15,
    earlyLossExitPercent = 8,
    takeProfitPercent = 30,
    autoSell = false,
    keypair,
    confirmation,
    steadyCheckHours = 1,
    maxHoldHours = 12,
    steadyBandUsd = 0.10,
    trailingStopActivationPercent = 6,
    trailingStopDrawdownPercent = 4,
    momentumDrawdownExitPercent = 8,
    forceExitAll = false,
    tokenBalanceProvider,
    pendingExitReconciler,
    marketMomentumProvider
  }) {
    if (!riskManager || typeof riskManager.getPositions !== "function" ||
        typeof riskManager.updateMark !== "function" ||
        typeof riskManager.markExitPending !== "function" ||
        typeof riskManager.recordExitSubmissionSignature !== "function" ||
        typeof riskManager.recordExitFailure !== "function" ||
        typeof riskManager.clearExitPending !== "function" ||
        typeof riskManager.recordClose !== "function") {
      throw new Error("PERSISTENT_RISK_MANAGER_REQUIRED");
    }
    if (!executor || typeof executor.getOrder !== "function" ||
        (autoSell && typeof executor.executeOrder !== "function")) {
      throw new Error("JUPITER_SWAP_V2_EXECUTOR_REQUIRED");
    }
    if (typeof walletAddress !== "string" || !walletAddress.trim()) {
      throw new Error("EXPECTED_WALLET_REQUIRED");
    }
    if (!Number.isFinite(stopLossPercent) || stopLossPercent <= 0 || stopLossPercent >= 100 ||
        !Number.isFinite(earlyLossExitPercent) || earlyLossExitPercent <= 0 ||
        earlyLossExitPercent >= stopLossPercent ||
        !Number.isFinite(takeProfitPercent) || takeProfitPercent <= 0) {
      throw new Error("EXIT_THRESHOLDS_INVALID");
    }
    this.riskManager = riskManager;
    this.executor = executor;
    this.walletAddress = walletAddress;
    this.stopLossPercent = stopLossPercent;
    this.earlyLossExitPercent = earlyLossExitPercent;
    this.takeProfitPercent = takeProfitPercent;
    if (!Number.isFinite(steadyCheckHours) || steadyCheckHours <= 0 ||
        !Number.isFinite(maxHoldHours) || maxHoldHours < steadyCheckHours ||
        !Number.isFinite(steadyBandUsd) || steadyBandUsd < 0) {
      throw new Error("TIME_EXIT_THRESHOLDS_INVALID");
    }
    this.autoSell = autoSell;
    this.forceExitAll = forceExitAll === true;
    this.keypair = keypair;
    this.steadyCheckMs = steadyCheckHours * 60 * 60 * 1000;
    this.maxHoldMs = maxHoldHours * 60 * 60 * 1000;
    this.steadyBandUsd = steadyBandUsd;
    if (!Number.isFinite(trailingStopActivationPercent) || trailingStopActivationPercent <= 0 ||
        !Number.isFinite(trailingStopDrawdownPercent) || trailingStopDrawdownPercent <= 0 ||
        trailingStopDrawdownPercent >= 100) {
      throw new Error("TRAILING_EXIT_THRESHOLDS_INVALID");
    }
    this.trailingStopActivationPercent = trailingStopActivationPercent;
    this.trailingStopDrawdownPercent = trailingStopDrawdownPercent;
    if (!Number.isFinite(momentumDrawdownExitPercent) || momentumDrawdownExitPercent <= 0 ||
        momentumDrawdownExitPercent >= stopLossPercent) {
      throw new Error("MOMENTUM_DRAWDOWN_EXIT_THRESHOLD_INVALID");
    }
    this.momentumDrawdownExitPercent = momentumDrawdownExitPercent;
    this.confirmation = confirmation;
    if (tokenBalanceProvider !== undefined && typeof tokenBalanceProvider !== "function") {
      throw new Error("TOKEN_BALANCE_PROVIDER_INVALID");
    }
    this.tokenBalanceProvider = tokenBalanceProvider || null;
    if (pendingExitReconciler !== undefined && typeof pendingExitReconciler !== "function") {
      throw new Error("PENDING_EXIT_RECONCILER_INVALID");
    }
    this.pendingExitReconciler = pendingExitReconciler || null;
    if (marketMomentumProvider !== undefined && typeof marketMomentumProvider !== "function") {
      throw new Error("MARKET_MOMENTUM_PROVIDER_INVALID");
    }
    this.marketMomentumProvider = marketMomentumProvider || null;
  }

  async checkPosition(position, nowMs = Date.now()) {
    if (position.exitPending) {
      let reconciliation = { status: "UNRESOLVED" };
      if (this.pendingExitReconciler) {
        try {
          reconciliation = await this.pendingExitReconciler({ position, exitPending: position.exitPending });
        } catch {
          reconciliation = { status: "UNRESOLVED" };
        }
      }
      if (reconciliation?.status !== "CONFIRMED_EXPIRED_NO_FILL") {
        return {
          mint: position.mint,
          symbol: position.symbol,
          signal: "EXIT_SUBMISSION_UNKNOWN",
          execution: "HELD_NO_RETRY",
          requestId: position.exitPending.requestId,
          reconciliationStatus: reconciliation?.status || "UNRESOLVED",
          retryBlocked: true
        };
      }
      // Chain expiry alone is not enough to safely retry a sell. Require an
      // independent wallet balance read and prove the exact original amount is
      // still present before releasing the persisted exit reservation.
      if (!this.tokenBalanceProvider) {
        return {
          mint: position.mint,
          symbol: position.symbol,
          signal: "EXIT_SUBMISSION_UNKNOWN",
          execution: "HELD_NO_RETRY",
          requestId: position.exitPending.requestId,
          reconciliationStatus: "WALLET_BALANCE_PROVIDER_REQUIRED",
          retryBlocked: true
        };
      }
      const expectedRetryRaw = positiveRaw(position.tokenAmount, "POSITION_TOKEN_AMOUNT");
      if (position.exitPending.expectedInputAmount !== expectedRetryRaw) {
        return {
          mint: position.mint,
          symbol: position.symbol,
          signal: "EXIT_SUBMISSION_UNKNOWN",
          execution: "HELD_NO_RETRY",
          requestId: position.exitPending.requestId,
          reconciliationStatus: "EXIT_RESERVED_INPUT_AMOUNT_MISMATCH",
          retryBlocked: true,
          reconciliationRequired: true
        };
      }
      let retryBalance;
      try {
        retryBalance = await this.tokenBalanceProvider({
          walletAddress: this.walletAddress, mint: position.mint
        });
      } catch {
        retryBalance = null;
      }
      const retryRaw = String(retryBalance?.raw ?? "");
      if (!/^\d+$/.test(retryRaw) || retryRaw !== expectedRetryRaw) {
        return {
          mint: position.mint,
          symbol: position.symbol,
          signal: "EXIT_SUBMISSION_UNKNOWN",
          execution: "HELD_NO_RETRY",
          requestId: position.exitPending.requestId,
          reconciliationStatus: retryRaw && /^\d+$/.test(retryRaw)
            ? "WALLET_BALANCE_MISMATCH" : "WALLET_BALANCE_UNAVAILABLE",
          retryBlocked: true,
          reconciliationRequired: true
        };
      }
      await this.riskManager.clearExitPending(position.mint, position.exitPending.requestId, expectedRetryRaw);
      position.exitPending = undefined;
    }

    if (!Number.isFinite(nowMs) || nowMs <= 0) {
      throw new Error("POSITION_MONITOR_CLOCK_INVALID");
    }
    if (!Number.isFinite(position.costUsd) || position.costUsd <= 0) {
      throw new Error("POSITION_COST_BASIS_INVALID");
    }
    const tokenAmount = positiveRaw(position.tokenAmount, "POSITION_TOKEN_AMOUNT");
    let walletBalanceDiagnostics = null;
    if (this.tokenBalanceProvider) {
      const balance = await this.tokenBalanceProvider({
        walletAddress: this.walletAddress,
        mint: position.mint
      });
      const walletTokenAmount = String(balance?.raw ?? "");
      if (!/^\d+$/.test(walletTokenAmount)) {
        throw new Error("POSITION_WALLET_TOKEN_BALANCE_INVALID");
      }
      const recordedRaw = BigInt(tokenAmount);
      const walletRaw = BigInt(walletTokenAmount);
      walletBalanceDiagnostics = {
        status: walletRaw === recordedRaw ? "EXACT_MATCH" : walletRaw > recordedRaw ? "WALLET_SURPLUS" : "LEDGER_SHORTFALL",
        recordedTokenAmount: tokenAmount,
        walletTokenAmount,
        differenceRaw: (walletRaw >= recordedRaw ? walletRaw - recordedRaw : recordedRaw - walletRaw).toString(),
        tokenDecimals: Number.isInteger(balance?.decimals) ? balance.decimals : null
      };
      if (walletRaw !== recordedRaw) {
        // Any wallet/ledger mismatch is held for explicit reconciliation.
        // A shortfall may reflect an external sale, transfer, or burn; a
        // surplus may be an airdrop, transfer, or unrecorded purchase. Selling
        // only the ledger amount would leave unexplained tokens behind, while
        // selling the surplus would risk disposing of assets the bot does not
        // own in its cost basis. Never guess or mutate accounting from balance
        // data alone.
        const shortfall = walletRaw < recordedRaw;
        return {
          mint: position.mint,
          symbol: position.symbol,
          signal: shortfall
            ? "MANUAL_WALLET_SALE_OR_BALANCE_CHANGE_DETECTED"
            : "UNRECONCILED_WALLET_SURPLUS_DETECTED",
          execution: "HELD_NO_RETRY",
          reconciliationRequired: true,
          reconciliationStatus: "ONCHAIN_TRANSACTION_VERIFICATION_REQUIRED",
          walletBalanceDiagnostics,
          ...(shortfall ? {
            estimatedRemainingTokenAmount: walletTokenAmount,
            estimatedRemainingCostUsd: Number((
              position.costUsd * Number(walletRaw) / Number(recordedRaw)
            ).toFixed(6))
          } : {
            untrackedTokenAmount: (walletRaw - recordedRaw).toString()
          }),
          ledgerUnchanged: true,
          reason: shortfall
            ? "WALLET_BALANCE_BELOW_LEDGER; sale proceeds and transaction type have not been verified"
            : "WALLET_BALANCE_ABOVE_LEDGER; surplus token origin and cost basis have not been verified"
        };
      }
    }
    const quote = await this.executor.getOrder({
      inputMint: position.mint,
      outputMint: USDC_MINT,
      amount: tokenAmount
    });
    if (!quote || quote.request?.taker != null || quote.response?.transaction != null ||
        quote.request?.inputMint !== position.mint ||
        quote.request?.outputMint !== USDC_MINT ||
        String(quote.request?.amount) !== tokenAmount ||
        quote.response?.inputMint !== position.mint ||
        quote.response?.outputMint !== USDC_MINT ||
        String(quote.response?.inAmount) !== tokenAmount) {
      throw new Error("POSITION_MARK_QUOTE_MISMATCH");
    }
    const outputRaw = positiveRaw(quote.response.outAmount, "POSITION_MARK_USDC_OUTPUT");
    const valueUsd = Number(BigInt(outputRaw)) / Number(USDC_DECIMALS);
    const markPriceImpactPercent = quotePriceImpactPercent(quote.response);
    const markLiquidityWarning = markPriceImpactPercent !== null && markPriceImpactPercent > 2
      ? "MARK_QUOTE_PRICE_IMPACT_OVER_2_PERCENT" : null;
    if (!Number.isFinite(valueUsd) || valueUsd <= 0) throw new Error("POSITION_MARK_VALUE_INVALID");

    const liquidityShock = evaluateLiquidityShock({
      previousValueUsd: Number(position.lastExecutableSellValueUsd),
      currentValueUsd: valueUsd,
      priceImpactPercent: markPriceImpactPercent
    });
    const pnlPercent = ((valueUsd - position.costUsd) / position.costUsd) * 100;
    const openedAtMs = Date.parse(position.openedAt);
    if (!Number.isFinite(openedAtMs) || !Number.isFinite(nowMs) ||
        openedAtMs > nowMs + 60_000) {
      throw new Error("POSITION_TIME_METADATA_INVALID");
    }
    const heldMs = Math.max(0, nowMs - openedAtMs);
    let referenceValueUsd = Number(position.timeExitReferenceValueUsd);
    let referenceAtMs = Date.parse(position.timeExitReferenceAt);
    let timeExitReference = null;
    let steadyDriftUsd = null;
    if (!Number.isFinite(referenceValueUsd) || referenceValueUsd <= 0 ||
        !Number.isFinite(referenceAtMs)) {
      referenceValueUsd = valueUsd;
      referenceAtMs = nowMs;
      timeExitReference = { valueUsd: referenceValueUsd, at: new Date(nowMs).toISOString() };
    }

    const momentumCandles = this.marketMomentumProvider
      ? await this.marketMomentumProvider(position.mint) : null;
    const profitRegime = classifyProfitRegime({ pnlPercent, candles: momentumCandles });
    const adaptiveExit = evaluateAdaptiveExitParameters({ candles: momentumCandles,
      activationPercent: profitRegime.trailingActivationPercent,
      drawdownPercent: profitRegime.trailingDrawdownPercent });
    const priorHighWaterValueUsd = Number.isFinite(position.highWaterValueUsd) &&
      position.highWaterValueUsd >= position.costUsd ? position.highWaterValueUsd : position.costUsd;
    const highWaterValueUsd = Math.max(priorHighWaterValueUsd, valueUsd);
    const exceptionalRunner = profitRegime.mode === "EXCEPTIONAL_RUNNER";
    const trailingExit = evaluateAdaptiveTrailingExit({
      costUsd: position.costUsd,
      currentValueUsd: valueUsd,
      highWaterValueUsd,
      activationPercent: adaptiveExit.activationPercent,
      baseDrawdownPercent: adaptiveExit.drawdownPercent,
      runnerMode: exceptionalRunner
    });
    const profitLock = evaluateExecutableProfitLock({
      costUsd: position.costUsd, currentValueUsd: valueUsd, highWaterValueUsd,
      runnerMode: exceptionalRunner
    });
    const momentumRollover = Array.isArray(momentumCandles)
      ? evaluateMomentumRollover(momentumCandles) : { triggered: false, status: "NOT_CONFIGURED" };

    const profitVelocity = evaluateProfitVelocity({
      previousValueUsd: Number(position.lastExecutableSellValueUsd),
      currentValueUsd: valueUsd,
      previousAt: position.lastExecutableSellQuoteAt,
      currentAt: new Date(nowMs).toISOString()
    });

    const steadyWindowElapsed = nowMs - referenceAtMs >= this.steadyCheckMs;
    steadyDriftUsd = steadyWindowElapsed ? valueUsd - referenceValueUsd : null;
    let signal = chooseExitSignal({
      forceExitAll: this.forceExitAll,
      liquidityShock: liquidityShock.triggered,
      earlyLoss: pnlPercent <= -this.earlyLossExitPercent,
      stopLoss: pnlPercent <= -this.stopLossPercent,
      momentumDrawdown: pnlPercent <= -this.momentumDrawdownExitPercent &&
        profitVelocity.status === "LOSING" && profitVelocity.elapsedMinutes >= 4,
      momentumRollover: momentumRollover.triggered && valueUsd > position.costUsd,
      trailingProfit: profitLock.triggered || trailingExit.triggered,
      maxHold: heldMs >= this.maxHoldMs && !exceptionalRunner,
      stagnantLoss: steadyWindowElapsed && pnlPercent < 0 &&
        Math.abs(steadyDriftUsd) <= this.steadyBandUsd,
      takeProfit: pnlPercent >= this.takeProfitPercent && !exceptionalRunner
    });
    if (signal === "HOLD" && steadyWindowElapsed) {
      referenceValueUsd = valueUsd;
      referenceAtMs = nowMs;
      timeExitReference = { valueUsd: referenceValueUsd, at: new Date(nowMs).toISOString() };
    }
    await this.riskManager.updateMark(position.mint, valueUsd, timeExitReference);
    const retryState = position.exitRetry;
    const emergencyExit = ["MANUAL_EXIT_ALL", "LIQUIDITY_SHOCK", "EARLY_LOSS_EXIT", "STOP_LOSS",
      "MOMENTUM_DRAWDOWN_EXIT", "MOMENTUM_ROLLOVER_EXIT", "TRAILING_PROFIT_EXIT", "MAX_HOLD_TIME"].includes(signal);
    if (retryState && Number.isInteger(retryState.attemptCount) && !this.forceExitAll) {
      if (retryState.attemptCount >= 3) {
        return { mint: position.mint, symbol: position.symbol, signal,
          execution: "SELL_RETRY_EXHAUSTED", retryBlocked: true,
          retryAttemptCount: retryState.attemptCount, lastFailure: retryState.lastReason || null };
      }
      const retryAtMs = Date.parse(retryState.nextAttemptAt);
      if (!emergencyExit && Number.isFinite(retryAtMs) && nowMs < retryAtMs) {
        return { mint: position.mint, symbol: position.symbol, signal,
          execution: "SELL_RETRY_BACKOFF", retryBlocked: true,
          retryAttemptCount: retryState.attemptCount, retryAt: retryState.nextAttemptAt, retryStatus: "BACKOFF" };
      }
    }
    const takeProfitAlert = pnlPercent >= this.takeProfitPercent
      ? {
          type: "TAKE_PROFIT_THRESHOLD_REACHED",
          mint: position.mint,
          symbol: position.symbol,
          thresholdPercent: this.takeProfitPercent,
          executableValueUsd: Number(valueUsd.toFixed(4)),
          pnlPercent: Number(pnlPercent.toFixed(2)),
          status: this.autoSell ? "AUTO_EXIT_ATTEMPTED" : "ALERT_ONLY"
        }
      : null;
    if (takeProfitAlert) console.log("PREDATOR X TAKE-PROFIT ALERT:", JSON.stringify(takeProfitAlert));

    if (!this.autoSell || signal === "HOLD") {
      return {
        mint: position.mint,
        symbol: position.symbol,
        costUsd: position.costUsd,
        estimatedValueUsd: Number(valueUsd.toFixed(4)),
        estimatedPnlUsd: Number((valueUsd - position.costUsd).toFixed(4)),
        estimatedPnlPercent: Number(pnlPercent.toFixed(2)),
        markPriceImpactPercent,
        ...(walletBalanceDiagnostics ? { walletBalanceDiagnostics } : {}),
        liquidityWarning: markLiquidityWarning,
        heldHours: Number((heldMs / 3600000).toFixed(2)),
        steadyDriftUsd: steadyDriftUsd === null ? null : Number(steadyDriftUsd.toFixed(4)),
        trailingExit,
        adaptiveExit,
        profitLock,
        profitRegime,
        momentumRollover,
        profitVelocity,
        capitalRotationReview: signal === "STAGNANT_LOSS_EXIT" ? "ROTATE_CAPITAL_AFTER_CONFIRMED_EXIT" : "KEEP_MONITORING",
        takeProfitAlert,
        highestExecutableSellValueUsd: Number(Math.max(
          Number(position.highestExecutableSellValueUsd || position.highWaterValueUsd || position.costUsd),
          valueUsd
        ).toFixed(4)),
        signal,
        execution: "NOT_EXECUTED"
      };
    }

    // Every automated exit sells the complete remaining recorded token amount.
    // Partial take-profit sales are intentionally disabled.
    const sellAmount = tokenAmount;
    const sellOrder = await this.executor.getOrder({
      inputMint: position.mint,
      outputMint: USDC_MINT,
      amount: sellAmount,
      taker: this.walletAddress
    });
    if (!sellOrder || sellOrder.request?.taker !== this.walletAddress ||
        sellOrder.request?.inputMint !== position.mint ||
        sellOrder.request?.outputMint !== USDC_MINT ||
        String(sellOrder.request?.amount) !== sellAmount ||
        sellOrder.response?.inputMint !== position.mint ||
        sellOrder.response?.outputMint !== USDC_MINT ||
        String(sellOrder.response?.inAmount) !== sellAmount ||
        !sellOrder.response?.transaction ||
        (typeof sellOrder.response?.requestId !== "string" || !sellOrder.response.requestId.trim())) {
      throw new Error("SWAP_V2_SELL_ORDER_MISMATCH");
    }

    const sellPriceImpactPercent = quotePriceImpactPercent(sellOrder.response);
    const sellLiquidityWarning = sellPriceImpactPercent !== null && sellPriceImpactPercent > 2
      ? "SELL_QUOTE_PRICE_IMPACT_OVER_2_PERCENT" : null;
    const estimatedSellValueUsd = Number(BigInt(sellOrder.response.outAmount)) / Number(USDC_DECIMALS);
    // Never dispose of a position for effectively zero USDC because a broken,
    // stale, or collapsed route can still return a technically positive amount.
    // Keep the position open and surface a recovery blocker instead.
    const minimumAutomatedExitProceedsUsd = 0.01;
    if (!Number.isFinite(estimatedSellValueUsd) ||
        estimatedSellValueUsd < minimumAutomatedExitProceedsUsd) {
      return {
        mint: position.mint,
        symbol: position.symbol,
        signal,
        execution: "SELL_QUOTE_VALUE_BELOW_EXECUTION_FLOOR",
        attention: true,
        reconciliationRequired: true,
        estimatedSellValueUsd: Number.isFinite(estimatedSellValueUsd)
          ? Number(estimatedSellValueUsd.toFixed(8)) : null,
        minimumAutomatedExitProceedsUsd,
        reason: "SELL_QUOTE_OUTPUT_BELOW_MINIMUM_EXECUTABLE_PROCEEDS; POSITION_RETAINED_FOR_RECOVERY"
      };
    }
    await this.riskManager.markExitPending(position.mint, sellOrder.response.requestId, {
      ...(Number.isSafeInteger(sellOrder.response.lastValidBlockHeight)
        ? { lastValidBlockHeight: sellOrder.response.lastValidBlockHeight } : {}),
      ...(Number.isFinite(estimatedSellValueUsd) && estimatedSellValueUsd > 0
        ? { estimatedOutputUsd: estimatedSellValueUsd } : {}),
      expectedInputAmount: sellAmount
    });
    let submittedSignature = null;
    try {
      const sold = await this.executor.executeOrder(sellOrder, {
        ...(this.keypair ? { keypair: this.keypair } : {}),
        confirmation: this.confirmation,
        requireOnSigned: true,
        // Persist the exact transaction identity before /execute can submit
        // it. Sponsored orders have no final transaction ID until Jupiter
        // returns, so persist their reservation and reconcile by request ID.
        onSigned: async ({ signature }) => {
          if (signature == null) return;
          if (typeof signature !== "string" || !signature.trim()) {
            throw new Error("SWAP_V2_SELL_SIGNED_SIGNATURE_INVALID");
          }
          submittedSignature = signature;
          await this.riskManager.recordExitSubmissionSignature(
            position.mint, sellOrder.response.requestId, signature
          );
        }
      });
      if (typeof sold?.signature !== "string" || !sold.signature.trim()) {
        throw new Error("SWAP_V2_SELL_SIGNATURE_MISSING");
      }
      if (submittedSignature && submittedSignature !== sold.signature) {
        throw new Error("SWAP_V2_SELL_SIGNATURE_MISMATCH");
      }
      if (!submittedSignature) {
        submittedSignature = sold.signature;
        await this.riskManager.recordExitSubmissionSignature(
          position.mint, sellOrder.response.requestId, submittedSignature
        );
      }
      const soldInputRaw = positiveRaw(sold.totalInputAmount, "SWAP_V2_SELL_INPUT");
      const proceedsRaw = positiveRaw(sold.totalOutputAmount, "SWAP_V2_SELL_PROCEEDS");
      if (BigInt(soldInputRaw) !== BigInt(sellAmount)) {
        // Never mark the entire position closed when the confirmed swap did
        // not consume the entire recorded token balance. Keep the exit lock
        // until an operator reconciles the on-chain residual.
        throw new Error("SWAP_V2_SELL_PARTIAL_INPUT_REQUIRES_RECONCILIATION");
      }
      const proceedsUsd = Number(BigInt(proceedsRaw)) / Number(USDC_DECIMALS);
      if (this.tokenBalanceProvider) {
        let remainingRaw = null;
        try {
          const remainingBalance = await this.tokenBalanceProvider({
            walletAddress: this.walletAddress, mint: position.mint
          });
          remainingRaw = String(remainingBalance?.raw ?? "");
        } catch {
          remainingRaw = null;
        }
        if (remainingRaw !== "0") {
          // Keep the reservation until a zero wallet balance is independently
          // verified. Clearing it on a positive, malformed, or unavailable
          // balance could allow a later monitor run to submit a duplicate sell.
          return {
            mint: position.mint,
            symbol: position.symbol,
            signal,
            execution: "SWAP_V2_SELL_CONFIRMED_RESIDUAL_BALANCE_REQUIRES_RECONCILIATION",
            attention: true,
            reconciliationRequired: true,
            soldTokenAmount: soldInputRaw,
            remainingTokenAmount: remainingRaw && [...remainingRaw].every(char => char >= "0" && char <= "9") ? remainingRaw : null,
            signature: sold.signature,
            solscanUrl: sold.solscanUrl,
            reason: remainingRaw === null
              ? "POST_SELL_WALLET_BALANCE_UNAVAILABLE"
              : "NONZERO_TOKEN_BALANCE_REMAINS_AFTER_FULL_POSITION_EXIT"
          };
        }
      }
      const ledgerResult = await this.riskManager.recordClose({
        mint: position.mint, proceedsUsd, orderId: sold.signature,
        exitRequestId: sellOrder.response.requestId, expectedTokenAmount: sellAmount
      });
      return {
        mint: position.mint,
        symbol: position.symbol,
        signal,
        trailingExit,
        profitRegime,
        momentumRollover,
        profitVelocity,
        capitalRotationReview: signal === "STAGNANT_LOSS_EXIT" ? "ROTATE_CAPITAL_AFTER_CONFIRMED_EXIT" : "KEEP_MONITORING",
        takeProfitAlert,
        highestExecutableSellValueUsd: Number(Math.max(
          Number(position.highestExecutableSellValueUsd || position.highWaterValueUsd || position.costUsd),
          valueUsd
        ).toFixed(4)),
        heldHours: Number((heldMs / 3600000).toFixed(2)),
        steadyDriftUsd: steadyDriftUsd === null ? null : Number(steadyDriftUsd.toFixed(4)),
        execution: "SWAP_V2_SELL_CONFIRMED",
        realizedPnlUsd: Number.isFinite(ledgerResult?.realizedPnlUsd)
          ? Number(ledgerResult.realizedPnlUsd.toFixed(6)) : null,
        tradeAutopsy: ledgerResult?.autopsy || null,
        ...(walletBalanceDiagnostics ? { walletBalanceDiagnostics } : {}),
        markPriceImpactPercent,
        sellPriceImpactPercent,
        liquidityWarning: sellLiquidityWarning || markLiquidityWarning,
        proceedsUsd: Number(proceedsUsd.toFixed(4)),
        proceedsRaw: proceedsRaw.toString(),
        signature: sold.signature,
        solscanUrl: sold.solscanUrl
      };
    } catch (error) {
      const definitivePreSubmission = error?.definitive === true &&
        error?.executionSubmitted === false &&
        error?.code === "JUPITER_PRE_SUBMISSION_VALIDATION_FAILED";
      const signature = definitivePreSubmission
        ? null
        : (typeof error?.signature === "string" ? error.signature : submittedSignature);
      if (typeof signature === "string") {
        try {
          await this.riskManager.recordExitSubmissionSignature(
            position.mint, sellOrder.response.requestId, signature
          );
        } catch (signaturePersistenceError) {
          return {
            mint: position.mint,
            symbol: position.symbol,
            signal,
            execution: "SELL_OUTCOME_UNKNOWN_HOLD",
            requestId: sellOrder.response.requestId,
            signature,
            signaturePersistenceFailed: true,
            reconciliationRequired: true,
            reason: safeErrorCode(signaturePersistenceError, "SELL_SIGNATURE_PERSISTENCE_FAILED", 240)
          };
        }
      }
      if (definitivePreSubmission) {
        const reason = safeErrorCode(error, "JUPITER_SELL_PRE_SUBMISSION_FAILED", 240);
        const retryState = await this.riskManager.recordExitFailure({
          mint: position.mint, requestId: sellOrder.response.requestId,
          reason, nowMs: Date.now(), expectedTokenAmount: sellAmount
        });
        return {
          mint: position.mint,
          symbol: position.symbol,
          signal,
          execution: retryState?.exhausted ? "SELL_RETRY_EXHAUSTED" : "SELL_PRE_SUBMISSION_FAILED",
          ...(retryState ? {
            retryAttemptCount: retryState.attemptCount,
            retryAt: retryState.nextAttemptAt,
            retryExhausted: retryState.exhausted
          } : {}),
          reason
        };
      }
      return {
        mint: position.mint,
        symbol: position.symbol,
        signal,
        execution: "SELL_OUTCOME_UNKNOWN_HOLD",
        requestId: sellOrder.response.requestId,
        ...(typeof signature === "string" ? { signature } : {}),
        reconciliationRequired: true,
        reason: safeErrorCode(error, "JUPITER_SELL_OUTCOME_UNKNOWN", 240)
      };
    }
  }

  async monitorAll() {
    const positions = await this.riskManager.getPositions();
    if (!positions.length) return { checked: 0, results: [], warning: "NO_OPEN_POSITIONS" };
    const results = [];
    for (const position of positions) {
      try {
        results.push(await this.checkPosition(position));
      } catch (error) {
        results.push({
          mint: position.mint,
          symbol: position.symbol,
          signal: "MARK_UNAVAILABLE",
          execution: "NOT_EXECUTED",
          error: safeErrorCode(error, "POSITION_MONITOR_FAILED", 240),
          ...(error.balanceDiagnostics ? { balanceDiagnostics: error.balanceDiagnostics } : {})
        });
      }
    }
    return {
      checked: positions.length,
      results,
      takeProfitAlerts: results.map(result => result?.takeProfitAlert).filter(Boolean),
      unresolvedExits: results.filter(result =>
        result?.execution === "HELD_NO_RETRY" ||
        result?.execution === "SELL_OUTCOME_UNKNOWN_HOLD" ||
        result?.reconciliationRequired === true
      ).length,
      warning: "Swap V2 exits are checked on each scheduled run. GitHub Actions scheduled workflows have a five-minute minimum cadence and are not continuous. Ambiguous sells are retried only after finalized block-height expiry and an unchanged wallet token balance prove the prior attempt did not fill."
    };
  }
}

module.exports = { SwapV2PositionMonitor, USDC_DECIMALS, positiveRaw, quotePriceImpactPercent };
