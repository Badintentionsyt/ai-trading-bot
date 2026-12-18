"use strict";

const { PublicKey } = require("@solana/web3.js");
const { MintSafetyChecker, TOKEN_PROGRAM_ID } = require("./mint-safety");
const { createBoundedTtlCache } = require("./runtime-hardening");

const BASE_URL = "https://api.jup.ag/tokens/v2";
const RUGCHECK_BASE_URL = "https://api.rugcheck.xyz/v1/tokens";
const SPL_TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN_2022_PROGRAM_ID = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const SAFE_TOKEN_2022_EXTENSIONS = new Set([
  "metadatapointer",
  "tokenmetadata",
  "grouppointer",
  "tokengroup",
  "groupmemberpointer",
  "tokengroupmember"
]);

function normalizeExtensionName(name) {
  return String(name).replace(/[^a-z0-9]/gi, "").toLowerCase();
}

function normalizeHttpsBaseUrl(value, errorCode) {
  let parsed;
  try { parsed = new URL(value); } catch { throw new Error(errorCode); }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password ||
      parsed.search || parsed.hash) throw new Error(errorCode);
  return parsed.toString().replace(/\/+$/, "");
}

class JupiterTokenSafetyChecker {
  constructor({
    apiKey = process.env.JUPITER_API_KEY,
    fetchImpl = global.fetch,
    baseUrl = BASE_URL,
    rugCheckBaseUrl = RUGCHECK_BASE_URL,
    timeoutMs = 10000,
    rugCheckMinIntervalMs = 450,
    waitImpl = ms => new Promise(resolve => setTimeout(resolve, ms)),
    now = () => Date.now(),
    rateLimitRetries = 3,
    retryDelayMs = 1500,
    cacheTtlMs = 30_000,
    maxCacheEntries = 2_000,
    mintSafetyChecker = null
  } = {}) {
    if (typeof fetchImpl !== "function") throw new Error("TOKEN_API_FETCH_UNAVAILABLE");
    if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) {
      throw new Error("TOKEN_AUDIT_HTTP_TIMEOUT_INVALID");
    }
    if (!Number.isFinite(rugCheckMinIntervalMs) || rugCheckMinIntervalMs < 0 ||
        typeof waitImpl !== "function" || typeof now !== "function" ||
        !Number.isInteger(rateLimitRetries) || rateLimitRetries < 0 || rateLimitRetries > 5 ||
        !Number.isFinite(retryDelayMs) || retryDelayMs < 100 || retryDelayMs > 30_000 ||
        !Number.isFinite(cacheTtlMs) || cacheTtlMs < 0 || cacheTtlMs > 10 * 60_000 ||
        !Number.isInteger(maxCacheEntries) || maxCacheEntries < 1 || maxCacheEntries > 20_000) {
      throw new Error("TOKEN_AUDIT_RATE_LIMIT_SETTINGS_INVALID");
    }
    this.apiKey = apiKey || "";
    this.fetchImpl = fetchImpl;
    this.baseUrl = normalizeHttpsBaseUrl(baseUrl, "TOKEN_API_BASE_URL_INVALID");
    this.rugCheckBaseUrl = normalizeHttpsBaseUrl(rugCheckBaseUrl, "RUGCHECK_BASE_URL_INVALID");
    this.timeoutMs = timeoutMs;
    this.rugCheckMinIntervalMs = rugCheckMinIntervalMs;
    this.waitImpl = waitImpl;
    this.now = now;
    this.readNow();
    this.rateLimitRetries = rateLimitRetries;
    this.retryDelayMs = retryDelayMs;
    this.rateLimitBlockedUntil = 0;
    this.tokenApiQueue = Promise.resolve();
    this.mintSafetyChecker = mintSafetyChecker || new MintSafetyChecker({ fetchImpl });
    this.lastRugCheckAt = null;
    this.rugCheckQueue = Promise.resolve();
    this.cache = createBoundedTtlCache({ maxEntries: maxCacheEntries, ttlMs: cacheTtlMs, now });
    this.inFlightAudits = new Map();
  }

  readNow() {
    const current = this.now();
    if (!Number.isFinite(current)) throw new Error("TOKEN_AUDIT_CLOCK_INVALID");
    return current;
  }

  validateMint(mint) {
    try {
      return new PublicKey(mint).toBase58();
    } catch {
      throw new Error("INVALID_MINT_ADDRESS");
    }
  }

  async checkMints(mints) {
    if (!Array.isArray(mints) || mints.length < 1 || mints.length > 100) {
      throw new Error("TOKEN_BATCH_SIZE_MUST_BE_1_TO_100");
    }
    const addresses = [...new Set(mints.map(mint => this.validateMint(mint)))];
    const params = new URLSearchParams({ query: addresses.join(",") });
    const payload = await this.fetchTokenSearch(params);

      if (!Array.isArray(payload)) throw new Error("JUPITER_TOKEN_API_RESPONSE_INVALID");

      const tokens = new Map();
      const duplicateAddresses = new Set();
      for (const token of payload) {
        if (!token || typeof token.id !== "string" || !addresses.includes(token.id)) continue;
        if (tokens.has(token.id)) duplicateAddresses.add(token.id);
        else tokens.set(token.id, token);
      }

      for (const address of addresses) {
        const token = tokens.get(address);
        let result;
        if (duplicateAddresses.has(address)) {
          result = {
            safeForPreflight: false,
            tokenProgram: token?.tokenProgram || null,
            decimals: token?.decimals,
            rejectionReason: "JUPITER_TOKEN_API_DUPLICATE_MINT_RECORD"
          };
        } else if (!token) {
          result = { safeForPreflight: false, rejectionReason: "TOKEN_NOT_FOUND_IN_JUPITER_TOKEN_API" };
        } else if (token.tokenProgram === SPL_TOKEN_PROGRAM_ID) {
          result = await this.validateSplAudit(token);
        } else if (token.tokenProgram === TOKEN_2022_PROGRAM_ID) {
          result = await this.validateToken2022Audit(token);
        } else {
          result = {
            safeForPreflight: false,
            rejectionReason: "UNSUPPORTED_TOKEN_PROGRAM",
            tokenProgram: typeof token.tokenProgram === "string" ? token.tokenProgram : null,
            decimals: token.decimals
          };
        }
        this.cache.set(address, result);
      }
    return Object.fromEntries(addresses.map(address => [address, this.cache.get(address)]));
  }

  async fetchTokenSearch(params) {
    const operation = this.tokenApiQueue.then(async () => {
      for (let attempt = 0; ; attempt++) {
        const waitForCooldown = this.rateLimitBlockedUntil - this.readNow();
        if (waitForCooldown > 0) await this.waitImpl(waitForCooldown);
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
        let response;
        try {
          response = await this.fetchImpl(this.baseUrl + "/search?" + params.toString(), {
            method: "GET",
            headers: { accept: "application/json", ...(this.apiKey ? { "x-api-key": this.apiKey } : {}) },
            signal: controller.signal
          });
        } finally {
          clearTimeout(timeout);
        }
        if (response.ok) return await response.json();
        if (response.status !== 429 || attempt >= this.rateLimitRetries) {
          throw new Error("JUPITER_TOKEN_API_HTTP_" + response.status);
        }
        const raw = response.headers?.get?.("retry-after");
        const seconds = Number(raw);
        const date = raw ? Date.parse(raw) : NaN;
        const delay = raw && Number.isFinite(seconds) && seconds >= 0
          ? Math.min(30_000, Math.max(250, seconds * 1000))
          : raw && Number.isFinite(date)
            ? Math.min(30_000, Math.max(250, date - this.readNow()))
            : Math.min(15_000, this.retryDelayMs * (2 ** attempt));
        this.rateLimitBlockedUntil = this.readNow() + delay;
      }
    });
    this.tokenApiQueue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  validateJupiterAudit(token, { allowAuthorityFallback = false } = {}) {
    if (!Number.isInteger(token.decimals) || token.decimals < 0 || token.decimals > 18) {
      throw new Error("TOKEN_DECIMALS_INVALID");
    }
    const audit = token.audit;
    if (!audit || typeof audit !== "object") throw new Error("TOKEN_AUDIT_DATA_MISSING");
    if (audit.isSus === true) throw new Error("JUPITER_FLAGGED_SUSPICIOUS");
    // Direct validation remains strict. SPL screening may defer an explicit
    // provider authority flag to independent RPC verification, which preserves
    // the RPC's specific active-authority rejection reason.
    if (!allowAuthorityFallback && audit.mintAuthorityDisabled === false) {
      throw new Error("MINT_AUTHORITY_NOT_CONFIRMED_DISABLED");
    }
    if (!allowAuthorityFallback && audit.freezeAuthorityDisabled === false) {
      throw new Error("FREEZE_AUTHORITY_NOT_CONFIRMED_DISABLED");
    }
    if (!Number.isFinite(audit.topHoldersPercentage) ||
        audit.topHoldersPercentage < 0 || audit.topHoldersPercentage > 100) {
      throw new Error("TOP_HOLDER_AUDIT_INVALID");
    }
    return audit;
  }

  async verifySplMintAuthorities(token, audit) {
    if (audit.mintAuthorityDisabled === true && audit.freezeAuthorityDisabled === true) {
      return Object.freeze({ mintAuthorityDisabled: true, freezeAuthorityDisabled: true, source: "JUPITER_AUDIT" });
    }
    const onChain = await this.mintSafetyChecker.checkMint(token.id);
    if (onChain.tokenProgram !== TOKEN_PROGRAM_ID || onChain.decimals !== token.decimals ||
        onChain.mintAuthority !== null || onChain.freezeAuthority !== null) {
      throw new Error("ONCHAIN_MINT_AUTHORITY_VERIFICATION_FAILED");
    }
    // A provider's explicit active-authority flag remains a hard rejection,
    // even if a later RPC snapshot appears revoked. Preserve specific RPC
    // rejection errors when the independent check itself detects the authority.
    if (audit.mintAuthorityDisabled === false) {
      throw new Error("MINT_AUTHORITY_NOT_REVOKED");
    }
    if (audit.freezeAuthorityDisabled === false) {
      throw new Error("FREEZE_AUTHORITY_NOT_REVOKED");
    }
    return Object.freeze({ mintAuthorityDisabled: true, freezeAuthorityDisabled: true, source: "SOLANA_ONCHAIN_RPC" });
  }

  validateRugCheckSummaryIdentity(summary, expectedMint, expectedProgram) {
    // The documented summary payload omits mint; its request URL is scoped to
    // the requested mint. If identity is supplied, verify it strictly.
    if (Object.prototype.hasOwnProperty.call(summary, "mint") && summary.mint !== expectedMint) {
      throw new Error("RUGCHECK_SUMMARY_MINT_MISMATCH");
    }
    if (summary.tokenProgram != null && summary.tokenProgram !== expectedProgram) {
      throw new Error("RUGCHECK_SUMMARY_TOKEN_PROGRAM_MISMATCH");
    }
  }

  async validateSplAudit(token) {
    try {
      const audit = this.validateJupiterAudit(token, { allowAuthorityFallback: true });
      const mintAuthorityAudit = await this.verifySplMintAuthorities(token, audit);
      const report = await this.fetchRugCheckReport(token.id);
      if (report.mint !== token.id) throw new Error("RUGCHECK_MINT_MISMATCH");
      const liquidity = await this.fetchRugCheckSummary(token.id);
      this.validateRugCheckSummaryIdentity(liquidity, token.id, token.tokenProgram);
      const lpLockedPct = this.validateLiquidityLock(liquidity);
      this.validateReportRisks(report, liquidity);
      const holderRisk = this.analyzeHolderRisk(report);
      if (audit.topHoldersPercentage >= 60) throw new Error("JUPITER_TOP_HOLDER_CONCENTRATION_AT_OR_ABOVE_60_PERCENT");

      return Object.freeze({
        safeForPreflight: true,
        tokenProgram: token.tokenProgram,
        decimals: token.decimals,
        mintAuthorityDisabled: mintAuthorityAudit.mintAuthorityDisabled,
        freezeAuthorityDisabled: mintAuthorityAudit.freezeAuthorityDisabled,
        mintAuthorityVerification: mintAuthorityAudit.source,
        topHoldersPercentage: audit.topHoldersPercentage,
        rugCheckTopTenPercentage: holderRisk.topTenPercentage,
        largestOwnerPercentage: holderRisk.largestOwnerPercentage,
        creatorPercentage: holderRisk.creatorPercentage,
        insiderPercentage: holderRisk.insiderPercentage,
        rugCheckScore: Number.isFinite(report.score_normalised) ? report.score_normalised : null,
        lpLockedPct,
        concentrationWarning: holderRisk.concentrationWarning ||
          (audit.topHoldersPercentage >= 40 ? "Jupiter reports elevated holder concentration." : null),
        isVerified: token.isVerified === true,
        organicScore: Number.isFinite(token.organicScore) ? token.organicScore : null,
        holderCount: Number.isFinite(token.holderCount) ? token.holderCount : null,
        rugCheckRiskCount: report.risks.length,
        warning: "Jupiter and RugCheck are screening sources, not proof a token is safe, sellable, or free of future malicious behavior."
      });
    } catch (error) {
      return {
        safeForPreflight: false,
        tokenProgram: token.tokenProgram,
        decimals: token.decimals,
        rejectionReason: String(error.message || "SPL_TOKEN_AUDIT_FAILED").slice(0, 160)
      };
    }
  }

  validateLiquidityLock(summary) {
    if (!summary || !Number.isFinite(summary.lpLockedPct) ||
        summary.lpLockedPct < 0 || summary.lpLockedPct > 100) {
      throw new Error("RUGCHECK_LP_LOCK_DATA_MISSING_OR_INVALID");
    }
    if (summary.lpLockedPct < 59) {
      throw new Error("RUGCHECK_LP_LOCK_BELOW_59_PERCENT");
    }
    return Number(summary.lpLockedPct.toFixed(4));
  }

  analyzeHolderRisk(report) {
    if (!report || typeof report !== "object" || Array.isArray(report)) {
      throw new Error("RUGCHECK_TOP_HOLDER_REPORT_INVALID");
    }
    if (!Array.isArray(report.topHolders) || report.topHolders.length === 0 ||
        report.topHolders.length > 10_000) {
      throw new Error("RUGCHECK_TOP_HOLDER_DATA_MISSING_OR_OVERSIZED");
    }
    const holders = report.topHolders;
    if (holders.some(holder => !Number.isFinite(holder?.pct) ||
        holder.pct < 0 || holder.pct > 100 ||
        !(typeof holder.owner === "string" && holder.owner.trim()) &&
        !(typeof holder.address === "string" && holder.address.trim()))) {
      throw new Error("RUGCHECK_TOP_HOLDER_DATA_INVALID_OR_IDENTITY_MISSING");
    }
    // The reported account percentages are shares of one mint's total supply.
    // A combined value above 100% is internally contradictory and must not
    // be used to approve a token, even if each individual record looks valid.
    const reportedHolderPercentage = holders.reduce((sum, holder) => sum + holder.pct, 0);
    if (!Number.isFinite(reportedHolderPercentage) || reportedHolderPercentage > 100.0001) {
      throw new Error("RUGCHECK_TOP_HOLDER_PERCENTAGES_EXCEED_TOTAL_SUPPLY");
    }
    const accountAddresses = holders
      .map(holder => typeof holder.address === "string" && holder.address.trim() ? holder.address.trim() : null)
      .filter(Boolean);
    if (new Set(accountAddresses).size !== accountAddresses.length) {
      throw new Error("RUGCHECK_DUPLICATE_HOLDER_ACCOUNT");
    }
    // Do not assume the provider's array is perfectly sorted: compute the
    // top-ten concentration from the ten largest reported holder accounts.
    const rankedHolders = [...holders].sort((a, b) => b.pct - a.pct);
    const topTenPercentage = rankedHolders.slice(0, 10).reduce((sum, holder) => sum + holder.pct, 0);
    const ownerTotals = new Map();
    let insiderPercentage = 0;
    for (const holder of holders) {
      const owner = typeof holder.owner === "string" && holder.owner.trim()
        ? holder.owner.trim()
        : holder.address.trim();
      ownerTotals.set(owner, (ownerTotals.get(owner) || 0) + holder.pct);
      if (holder.insider === true) insiderPercentage += holder.pct;
    }
    const largestOwnerPercentage = ownerTotals.size
      ? Math.max(...ownerTotals.values()) : null;
    const creator = typeof report.creator === "string" && report.creator.trim()
      ? report.creator.trim() : null;
    const creatorPercentage = creator
      ? (ownerTotals.get(creator) || 0) : null;

    if (topTenPercentage >= 60) {
      throw new Error("RUGCHECK_TOP_TEN_CONCENTRATION_AT_OR_ABOVE_60_PERCENT");
    }
    if (largestOwnerPercentage !== null && largestOwnerPercentage >= 40) {
      throw new Error("RUGCHECK_AGGREGATED_OWNER_CONCENTRATION_AT_OR_ABOVE_40_PERCENT");
    }
    if (creatorPercentage !== null && creatorPercentage >= 20) {
      throw new Error("RUGCHECK_CREATOR_HOLDING_AT_OR_ABOVE_20_PERCENT");
    }
    if (insiderPercentage >= 25) {
      throw new Error("RUGCHECK_INSIDER_HOLDINGS_AT_OR_ABOVE_25_PERCENT");
    }
    return {
      topTenPercentage: Number(topTenPercentage.toFixed(4)),
      largestOwnerPercentage: largestOwnerPercentage === null ? null : Number(largestOwnerPercentage.toFixed(4)),
      creatorPercentage: creatorPercentage === null ? null : Number(creatorPercentage.toFixed(4)),
      insiderPercentage: Number(insiderPercentage.toFixed(4)),
      concentrationWarning: Math.max(
        largestOwnerPercentage || 0,
        creatorPercentage || 0,
        insiderPercentage
      ) >= 15 ? "ELEVATED_CREATOR_OWNER_OR_INSIDER_CONCENTRATION" : null
    };
  }

  validateReportRisks(report, summary) {
    for (const source of [report, summary]) {
      if (!Array.isArray(source?.risks)) throw new Error("RUGCHECK_RISK_DATA_MISSING");
      if (source.risks.some(risk => !risk || typeof risk !== "object" ||
          typeof risk.level !== "string" || !risk.level.trim())) {
        throw new Error("RUGCHECK_RISK_RECORD_INVALID");
      }
      const recognizedLevels = new Set(["danger", "high", "medium", "warn", "warning", "low", "info"]);
      if (source.risks.some(risk => !recognizedLevels.has(risk.level.trim().toLowerCase()))) {
        throw new Error("RUGCHECK_RISK_LEVEL_UNKNOWN");
      }
      const dangerous = source.risks.filter(risk =>
        ["danger", "high"].includes(risk.level.trim().toLowerCase())
      );
      if (dangerous.length) throw new Error("RUGCHECK_HIGH_RISK_FLAGGED");
    }
  }

  async fetchRugCheckReport(mint) {
    return this.fetchRugCheckEndpoint(mint, "/report");
  }

  async fetchRugCheckSummary(mint) {
    return this.fetchRugCheckEndpoint(mint, "/report/summary");
  }

  async fetchRugCheckEndpoint(mint, suffix) {
    const operation = this.rugCheckQueue.then(async () => {
      if (this.lastRugCheckAt !== null) {
        const remaining = this.rugCheckMinIntervalMs - (this.readNow() - this.lastRugCheckAt);
        if (remaining > 0) await this.waitImpl(remaining);
      }
      this.lastRugCheckAt = this.readNow();
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const response = await this.fetchImpl(
          this.rugCheckBaseUrl + "/" + encodeURIComponent(mint) + suffix,
          { method: "GET", headers: { accept: "application/json" }, signal: controller.signal }
        );
        if (!response.ok) throw new Error("RUGCHECK_HTTP_" + response.status);
        const report = await response.json();
        if (!report || typeof report !== "object" || Array.isArray(report)) {
          throw new Error("RUGCHECK_REPORT_INVALID");
        }
        return report;
      } finally {
        clearTimeout(timeout);
      }
    });
    this.rugCheckQueue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  async validateToken2022Audit(token) {
    try {
      const audit = this.validateJupiterAudit(token);
      const report = await this.fetchRugCheckReport(token.id);
      if (report.mint !== token.id) throw new Error("RUGCHECK_MINT_MISMATCH");
      const liquidity = await this.fetchRugCheckSummary(token.id);
      this.validateRugCheckSummaryIdentity(liquidity, token.id, token.tokenProgram);
      const lpLockedPct = this.validateLiquidityLock(liquidity);
      if (![TOKEN_2022_PROGRAM_ID, "Token-2022"].includes(report.tokenProgram)) {
        throw new Error("RUGCHECK_TOKEN_PROGRAM_MISMATCH");
      }
      if (!report.token || report.token.isInitialized !== true ||
          report.token.mintAuthority !== null || report.token.freezeAuthority !== null ||
          report.token.decimals !== token.decimals) {
        throw new Error("RUGCHECK_TOKEN_AUTHORITY_OR_MINT_STATE_UNSAFE");
      }
      this.validateReportRisks(report, liquidity);

      if (!Object.prototype.hasOwnProperty.call(report, "token_extensions")) {
        throw new Error("RUGCHECK_TOKEN_EXTENSIONS_MISSING");
      }
      const extensions = report.token_extensions;
      if (extensions != null && (typeof extensions !== "object" || Array.isArray(extensions))) {
        throw new Error("RUGCHECK_TOKEN_EXTENSIONS_INVALID");
      }
      // RugCheck's response includes a fixed set of extension fields; null/false
      // values mean the extension is not enabled. Only inspect active values.
      const extensionNames = extensions
        ? Object.entries(extensions)
            .filter(([, value]) => value !== null && value !== undefined && value !== false)
            .map(([name]) => name)
        : [];
      const unsupported = extensionNames.filter(name =>
        !SAFE_TOKEN_2022_EXTENSIONS.has(normalizeExtensionName(name))
      );
      if (unsupported.length) {
        throw new Error("TOKEN_2022_UNSUPPORTED_EXTENSION_" +
          unsupported.map(normalizeExtensionName).join("_").slice(0, 100));
      }

      const holderRisk = this.analyzeHolderRisk(report);
      return Object.freeze({
        safeForPreflight: true,
        tokenProgram: token.tokenProgram,
        decimals: token.decimals,
        mintAuthorityDisabled: true,
        freezeAuthorityDisabled: true,
        topHoldersPercentage: audit.topHoldersPercentage,
        rugCheckTopTenPercentage: holderRisk.topTenPercentage,
        largestOwnerPercentage: holderRisk.largestOwnerPercentage,
        creatorPercentage: holderRisk.creatorPercentage,
        insiderPercentage: holderRisk.insiderPercentage,
        rugCheckScore: Number.isFinite(report.score_normalised) ? report.score_normalised : null,
        lpLockedPct,
        token2022Extensions: extensionNames,
        concentrationWarning: holderRisk.concentrationWarning ||
          (audit.topHoldersPercentage >= 50 ? "Jupiter reports elevated holder concentration." : null),
        isVerified: token.isVerified === true,
        organicScore: Number.isFinite(token.organicScore) ? token.organicScore : null,
        warning: "Token-2022 was screened using Jupiter and RugCheck reports. Unknown extensions and danger-level RugCheck risks are rejected; a clean report is not a guarantee against scams or future changes."
      });
    } catch (error) {
      return {
        safeForPreflight: false,
        tokenProgram: token.tokenProgram,
        decimals: token.decimals,
        rejectionReason: String(error.message || "TOKEN_2022_AUDIT_FAILED").slice(0, 160)
      };
    }
  }

  async checkMint(mint, { refresh = false, allowUnsafe = false } = {}) {
    const address = this.validateMint(mint);
    if (typeof refresh !== "boolean" || typeof allowUnsafe !== "boolean") {
      throw new Error("TOKEN_AUDIT_REFRESH_FLAG_INVALID");
    }
    if (refresh === true || !this.cache.has(address)) {
      let pending = this.inFlightAudits.get(address);
      if (!pending) {
        pending = this.checkMints([address]).finally(() => {
          if (this.inFlightAudits.get(address) === pending) this.inFlightAudits.delete(address);
        });
        this.inFlightAudits.set(address, pending);
      }
      await pending;
    }
    const result = this.cache.get(address);
    if (!result || (!allowUnsafe && result.safeForPreflight !== true)) {
      throw new Error(result?.rejectionReason || "TOKEN_AUDIT_UNAVAILABLE");
    }
    return result;
  }
}

module.exports = {
  JupiterTokenSafetyChecker,
  BASE_URL,
  RUGCHECK_BASE_URL,
  SPL_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  SAFE_TOKEN_2022_EXTENSIONS
};
