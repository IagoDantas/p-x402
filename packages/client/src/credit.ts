import {
  base64UrlEncode,
  CREDIT_SCHEME,
  type CreditPaymentRequirements,
  CreditPaymentRequirementsSchema,
  canonicalRequestUrl,
  decodePaymentRequired,
  decodeSettlementResponse,
  encodePaymentPayload,
  type FetchLike,
  generateCreditKey,
  HEADER_PAYMENT_REQUIRED,
  HEADER_PAYMENT_RESPONSE,
  HEADER_PAYMENT_SIGNATURE,
  isPx402ErrorCode,
  type PaymentRequired,
  type PaymentRequirements,
  type PixPaymentRequirements,
  Px402Error,
  type ResourceInfo,
  readCreditReceiptInfo,
  type SettlementResponse,
  signCreditProof,
  X402_VERSION,
} from "@p-x402/core"
import type { CreditReceiptEvent, PaymentEvent, PixPayer } from "./types"
import {
  checkBrCode,
  checkNotRedirected,
  discardBody,
  isRedirect,
  pickPix,
  retryAfterMs,
} from "./wrap-fetch"

/** Credit attempts one call may send, not counting settlement_pending polls. */
const MAX_CREDIT_ATTEMPTS = 4
/** Plain sends one call may make: the first, and one each after a dropped route or a frozen credit. */
const MAX_PLAIN_SENDS = 4

/** A 402 refusal of a deposit that means its charge can never be deposited by this client. */
const DEAD_DEPOSIT_REASONS: ReadonlySet<string> = new Set([
  "charge_already_consumed",
  "charge_expired",
  "charge_failed",
  "charge_refunded",
  "charge_disputed",
])
/** A 402 refusal that comes with a fresh deposit offer. */
const TOP_UP_REASONS: ReadonlySet<string> = new Set([
  "credit_insufficient",
  "credit_expired",
  "credit_not_found",
])

export interface CreditClientDeps {
  fetchImpl: FetchLike
  payer: PixPayer
  onPayment: ((event: PaymentEvent) => void) | undefined
  onReceipt: ((event: CreditReceiptEvent) => void) | undefined
  maxTotal: number
  maxDeposit: number
  maxCreditPerCall: number
  initialDelayMs: number
  maxDelayMs: number
  factor: number
  maxWaitMs: number
  sleep: (ms: number) => Promise<void>
  now: () => number
  /** The wrapped fetch's `spent`, shared with the per-call path. */
  spent: { get(): number; add(value: number): void }
  checkAllowedOrigin(requestUrl: URL): void
  /** The per-call exact handling of a 402, unchanged. */
  handle402(request: Request, response: Response): Promise<Response>
}

export interface CreditClient {
  fetch(request: Request): Promise<Response>
}

interface PendingDeposit {
  /** The credit offer exactly as the server sent it, deposit included. */
  accepted: PaymentRequirements
  chargeId: string
  resource: ResourceInfo
}

/** In memory only: losing it loses access to the balance, which maxDeposit bounds. */
interface OriginState {
  key?: { keyPair: CryptoKeyPair; publicKey: string }
  /** "METHOD origin+pathname" -> the credit offer without its deposit. */
  routes: Map<string, PaymentRequirements>
  /** A paid deposit no receipt has confirmed yet. */
  pendingDeposit?: PendingDeposit
  /** Settles when the deposit in flight is confirmed or abandoned; never rejects. */
  depositing?: Promise<void>
  /** Bumped each time a deposit is known to have landed in this credit. */
  depositEpoch: number
  creditId?: string
  balance?: string
  expiresAt?: string
}

interface CallState {
  attempts: number
  plainSends: number
  deposited: boolean
  reSigned: boolean
  plainAfterInvalid: boolean
  plainAfterFrozen: boolean
}

interface CreditOffer {
  raw: PaymentRequirements
  offer: CreditPaymentRequirements
  deposit: PixPaymentRequirements
}

interface SignedAttempt {
  header: string
  kind: "deposit" | "voucher"
  chargeId: string
  /** The origin's depositEpoch when this proof was signed. */
  epoch: number
}

/** The credit attempt a 402 answered, so a refusal decided before a top-up landed is not paid twice. */
interface AnsweredAttempt {
  state: OriginState
  epoch: number
}

/** The credit path of wrapFetch (doc section 13). Runs only when `options.credit` is set. */
export function createCreditClient(deps: CreditClientDeps): CreditClient {
  const { maxCreditPerCall } = deps
  // It is signed as maxAmount, so it must be a valid atomic amount.
  if (!Number.isSafeInteger(maxCreditPerCall) || maxCreditPerCall < 1) {
    throw new Px402Error("invalid_request", "policy.maxCreditPerCall must be a positive integer")
  }
  const origins = new Map<string, OriginState>()

  function stateFor(origin: string): OriginState {
    let state = origins.get(origin)
    if (state === undefined) {
      state = { routes: new Map(), depositEpoch: 0 }
      origins.set(origin, state)
    }
    return state
  }

  /** Steps 2 and 3: a credit attempt to a known route, otherwise the request plain. */
  async function route(request: Request, call: CallState): Promise<Response> {
    const requestUrl = new URL(request.url)
    let state = origins.get(requestUrl.origin)
    if (state?.depositing) {
      await state.depositing
      state = origins.get(requestUrl.origin)
    }
    if (state?.key && state.routes.has(routeKey(request))) {
      deps.checkAllowedOrigin(requestUrl)
      return attempt(request, state, call)
    }
    return plain(request, call)
  }

  async function plain(request: Request, call: CallState): Promise<Response> {
    call.plainSends += 1
    if (call.plainSends > MAX_PLAIN_SENDS) throw tooManyAttempts(request)
    const response = await deps.fetchImpl(request.clone())
    if (response.status !== 402) return response
    return on402(request, response, call)
  }

  /** Steps 4 to 6: a 402 with a credit entry is taken here; any other goes to the per-call code. */
  async function on402(
    request: Request,
    response: Response,
    call: CallState,
    answered?: AnsweredAttempt,
  ): Promise<Response> {
    const header = response.headers.get(HEADER_PAYMENT_REQUIRED)
    if (header === null) return response
    let required: PaymentRequired
    try {
      required = decodePaymentRequired(header)
    } catch {
      return deps.handle402(request, response)
    }
    const picked = pickCredit(required.accepts)
    if (!picked) return deps.handle402(request, response)
    return takeOffer(request, response, required, picked, call, answered)
  }

  async function takeOffer(
    request: Request,
    response: Response,
    required: PaymentRequired,
    picked: CreditOffer,
    call: CallState,
    answered?: AnsweredAttempt,
  ): Promise<Response> {
    const { raw, offer, deposit } = picked
    const requestUrl = new URL(request.url)
    discardBody(response)

    // From here up to payDeposit's spent.add everything is synchronous, so concurrent calls
    // cannot overspend or start two deposits.
    checkNotRedirected(response, requestUrl)
    checkCreditResource(required, offer, deposit, requestUrl)
    // The server verifies the proof over the offer's URL; this client signs its canonical request
    // URL. If they differ no proof can ever verify, so no deposit is paid for it.
    if (offer.extra.resourceUrl !== canonicalRequestUrl(requestUrl)) {
      if (pickPix(required.accepts)) return deps.handle402(request, response)
      throw new Px402Error("policy_exceeded", "credit offer is not for the URL this client signs", {
        reason: "resource_url_mismatch",
        resourceUrl: offer.extra.resourceUrl,
        signedUrl: canonicalRequestUrl(requestUrl),
      })
    }
    deps.checkAllowedOrigin(requestUrl)
    if (deps.payer.paysBrCode !== false) {
      checkBrCode(deposit.extra.brCode, deposit.amount, deps.payer.checksDynamicAmount === true)
    }

    const refusal = policyRefusal(offer, deposit)
    if (refusal) {
      if (pickPix(required.accepts)) return deps.handle402(request, response)
      throw refusal
    }

    const state = stateFor(requestUrl.origin)
    state.routes.set(routeKey(request), withoutDeposit(raw))
    const hasCredit = state.key !== undefined && state.creditId !== undefined
    // A refusal of a proof signed before another call's deposit landed says nothing about the
    // balance now: send a voucher first instead of paying a second deposit for the same need.
    const toppedUpSince =
      answered !== undefined &&
      answered.state === state &&
      answered.epoch !== state.depositEpoch &&
      state.key !== undefined
    // A paid deposit that is still pending is resent, never paid again.
    if (
      state.pendingDeposit ||
      toppedUpSince ||
      (hasCredit && required.error === "payment_required")
    ) {
      return attempt(request, state, call)
    }
    if (call.deposited) throw refused(required.error, requestUrl)
    if (state.depositing) {
      await state.depositing
      return route(request, call)
    }
    return payDeposit(request, state, required, raw, deposit, call)
  }

  function policyRefusal(
    offer: CreditPaymentRequirements,
    deposit: PixPaymentRequirements,
  ): Px402Error | undefined {
    if (Number(offer.amount) > maxCreditPerCall) {
      return new Px402Error("policy_exceeded", "credit price above maxCreditPerCall", {
        reason: "max_credit_per_call",
        amount: offer.amount,
        maxCreditPerCall,
      })
    }
    const value = Number(deposit.amount)
    if (value > deps.maxDeposit) {
      return new Px402Error("policy_exceeded", "deposit above maxDeposit", {
        reason: "max_deposit",
        amount: deposit.amount,
        maxDeposit: deps.maxDeposit,
      })
    }
    const spent = deps.spent.get()
    if (spent + value > deps.maxTotal) {
      return new Px402Error("policy_exceeded", "deposit would exceed maxTotal", {
        reason: "max_total",
        amount: deposit.amount,
        spent,
        maxTotal: deps.maxTotal,
      })
    }
    return undefined
  }

  async function payDeposit(
    request: Request,
    state: OriginState,
    required: PaymentRequired,
    raw: PaymentRequirements,
    deposit: PixPaymentRequirements,
    call: CallState,
  ): Promise<Response> {
    const { extra, amount } = deposit
    let settle = () => {}
    const depositing = new Promise<void>((resolve) => {
      settle = resolve
    })
    state.depositing = depositing
    deps.spent.add(Number(amount)) // stays spent: the payer may move money
    call.deposited = true
    try {
      // The same key tops up, so the deposit lands in the same credit.
      state.key ??= await generateCreditKey()
      try {
        await deps.payer.pay({
          chargeId: extra.chargeId,
          amount,
          brCode: extra.brCode,
          ...(extra.brCodeBase64 !== undefined ? { brCodeBase64: extra.brCodeBase64 } : {}),
          expiresAt: extra.expiresAt,
          resourceUrl: extra.resourceUrl,
        })
      } catch (cause) {
        const error = new Px402Error("payer_failed", "payer failed", {
          chargeId: extra.chargeId,
          reason: "credit_deposit",
        })
        error.cause = cause
        throw error
      }
      state.pendingDeposit = {
        accepted: raw,
        chargeId: extra.chargeId,
        resource: required.resource,
      }
      const first = await signAttempt(request, state)
      try {
        deps.onPayment?.({
          chargeId: extra.chargeId,
          amount,
          resourceUrl: extra.resourceUrl,
          paymentSignature: first?.header ?? "",
        })
      } catch {
        // a logging hook must not lose a paid deposit
      }
      return await attempt(request, state, call, first)
    } finally {
      if (state.depositing === depositing) state.depositing = undefined
      settle()
    }
  }

  /** Signs a fresh proof: the pending deposit when there is one, otherwise a voucher. */
  async function signAttempt(
    request: Request,
    state: OriginState,
  ): Promise<SignedAttempt | undefined> {
    const key = state.key
    if (key === undefined) return undefined
    const url = canonicalRequestUrl(request.url)
    const pending = state.pendingDeposit
    let accepted: PaymentRequirements
    if (pending) {
      accepted = pending.accepted
    } else {
      const cached = state.routes.get(routeKey(request))
      if (cached === undefined) return undefined
      accepted = { ...cached, extra: { ...cached.extra, resourceUrl: url } }
    }
    const chargeId = pending?.chargeId ?? ""
    const fields = {
      method: request.method.toUpperCase(),
      url,
      payTo: accepted.payTo,
      maxAmount: String(maxCreditPerCall),
      chargeId,
      timestamp: Math.floor(deps.now() / 1000),
      nonce: base64UrlEncode(crypto.getRandomValues(new Uint8Array(16))),
    }
    const signature = await signCreditProof(key.keyPair.privateKey, fields)
    const common = {
      publicKey: key.publicKey,
      maxAmount: fields.maxAmount,
      timestamp: fields.timestamp,
      nonce: fields.nonce,
      signature,
    }
    const header = encodePaymentPayload(
      pending
        ? {
            x402Version: X402_VERSION,
            ...(pending.resource.url === url ? { resource: pending.resource } : {}),
            accepted,
            payload: {
              type: "deposit",
              publicKey: common.publicKey,
              chargeId,
              maxAmount: common.maxAmount,
              timestamp: common.timestamp,
              nonce: common.nonce,
              signature,
            },
          }
        : { x402Version: X402_VERSION, accepted, payload: { type: "voucher", ...common } },
    )
    return { header, kind: pending ? "deposit" : "voucher", chargeId, epoch: state.depositEpoch }
  }

  /** Section 13.4: sends signed attempts and interprets each answer. */
  async function attempt(
    request: Request,
    state: OriginState,
    call: CallState,
    presigned?: SignedAttempt,
  ): Promise<Response> {
    const requestUrl = new URL(request.url)
    let polling = false
    let until: number | undefined
    let backoff = deps.initialDelayMs
    let next = presigned
    for (;;) {
      if (!polling) {
        call.attempts += 1
        if (call.attempts > MAX_CREDIT_ATTEMPTS) throw tooManyAttempts(request)
      }
      polling = false
      const signed = next ?? (await signAttempt(request, state))
      next = undefined
      // Another call dropped this route or this origin's key meanwhile.
      if (signed === undefined) return plain(request, call)

      // The proof spends credit: never let a redirect carry it elsewhere.
      const send = new Request(request.clone(), { redirect: "manual" })
      send.headers.set(HEADER_PAYMENT_SIGNATURE, signed.header)
      const response = await deps.fetchImpl(send)
      if (isRedirect(response, requestUrl)) {
        discardBody(response)
        throw new Px402Error("policy_exceeded", "paid request was redirected", {
          reason: "redirected",
          responseUrl: response.url,
        })
      }
      const settlement = readSettlement(response)
      if (response.status >= 200 && response.status < 300) {
        acceptReceipt(state, requestUrl.origin, settlement)
        return response
      }
      if (
        response.status === 400 &&
        signed.kind === "voucher" &&
        settlement?.errorReason === "invalid_payload" &&
        !call.plainAfterInvalid
      ) {
        // The route no longer takes credit.
        discardBody(response)
        state.routes.delete(routeKey(request))
        call.plainAfterInvalid = true
        return plain(request, call)
      }
      if (response.status !== 402) return response

      const reason = settlement?.errorReason ?? requiredError(response)
      if (reason === "settlement_pending") {
        discardBody(response)
        until ??= deps.now() + deps.maxWaitMs
        if (deps.now() > until) {
          throw new Px402Error("payment_timeout", "gave up waiting for settlement", {
            chargeId: signed.chargeId,
            reason: "max_wait",
          })
        }
        const wait = Math.max(retryAfterMs(response, deps.now()), backoff)
        backoff = Math.min(backoff * deps.factor, deps.maxDelayMs)
        await deps.sleep(Math.min(wait, Math.max(0, until - deps.now()) + 1))
        polling = true
        continue
      }
      if (reason !== undefined && TOP_UP_REASONS.has(reason)) {
        if (response.headers.has(HEADER_PAYMENT_REQUIRED)) {
          return on402(request, response, call, { state, epoch: signed.epoch })
        }
        discardBody(response)
        throw refused(reason, requestUrl)
      }
      discardBody(response)
      if (reason === "credit_frozen") {
        // A new key next time; the frozen credit cannot be spent or topped up. A paid deposit it
        // refused was not consumed, so it moves to the new key and is deposited there.
        const pending = state.pendingDeposit
        const key = pending ? await generateCreditKey() : undefined
        let fresh: OriginState | undefined
        if (origins.get(requestUrl.origin) === state) {
          if (pending && key) {
            fresh = { key, routes: new Map(state.routes), pendingDeposit: pending, depositEpoch: 0 }
            origins.set(requestUrl.origin, fresh)
          } else {
            origins.delete(requestUrl.origin)
          }
        }
        if (call.plainAfterFrozen) throw refused(reason, requestUrl)
        call.plainAfterFrozen = true
        // The carried deposit is resent right away under the new key, without paying again.
        return fresh ? attempt(request, fresh, call) : plain(request, call)
      }
      if (reason === "credit_proof_expired" && !call.reSigned) {
        call.reSigned = true
        continue
      }
      if (signed.kind === "deposit" && reason !== undefined && DEAD_DEPOSIT_REASONS.has(reason)) {
        if (state.pendingDeposit?.chargeId === signed.chargeId) state.pendingDeposit = undefined
      }
      throw refused(reason, requestUrl)
    }
  }

  function acceptReceipt(
    state: OriginState,
    origin: string,
    settlement: SettlementResponse | undefined,
  ): void {
    if (settlement?.success !== true || settlement.transaction === "") return
    const debited = settlement.amount
    const info = readCreditReceiptInfo(settlement)
    if (debited === undefined || info === undefined) return
    state.creditId = info.creditId
    state.balance = info.balance
    state.expiresAt = info.expiresAt
    if (info.deposit !== undefined) {
      state.depositEpoch += 1
      if (state.pendingDeposit?.chargeId === info.deposit.chargeId) state.pendingDeposit = undefined
    }
    try {
      deps.onReceipt?.({
        origin,
        transaction: settlement.transaction,
        debited,
        creditId: info.creditId,
        balance: info.balance,
        expiresAt: info.expiresAt,
        ...(info.deposit !== undefined ? { deposit: info.deposit } : {}),
      })
    } catch {
      // a logging hook must not lose a paid response
    }
  }

  return {
    fetch: (request) =>
      route(request, {
        attempts: 0,
        plainSends: 0,
        deposited: false,
        reSigned: false,
        plainAfterInvalid: false,
        plainAfterFrozen: false,
      }),
  }
}

/** The first valid credit entry that carries a deposit. */
function pickCredit(accepts: PaymentRequirements[]): CreditOffer | undefined {
  for (const raw of accepts) {
    if (raw.scheme !== CREDIT_SCHEME) continue
    const parsed = CreditPaymentRequirementsSchema.safeParse(raw)
    const deposit = parsed.data?.extra.deposit
    if (parsed.success && deposit !== undefined) return { raw, offer: parsed.data, deposit }
  }
  return undefined
}

/**
 * The offer must be for this request, and its deposit for this origin's root and payee: the
 * deposit buys credit at the seller that is being called, nowhere else.
 */
function checkCreditResource(
  required: PaymentRequired,
  offer: CreditPaymentRequirements,
  deposit: PixPaymentRequirements,
  requestUrl: URL,
): void {
  const resourceUrl = offer.extra.resourceUrl
  const depositUrl = deposit.extra.resourceUrl
  const root = new URL("/", requestUrl).href
  if (
    resourceUrl !== required.resource.url ||
    new URL(resourceUrl).origin !== requestUrl.origin ||
    depositUrl !== root
  ) {
    throw new Px402Error("policy_exceeded", "credit offer does not match the request", {
      reason: "resource_origin_mismatch",
      resourceUrl,
      resource: required.resource.url,
      depositResourceUrl: depositUrl,
      origin: requestUrl.origin,
    })
  }
  if (deposit.payTo !== offer.payTo) {
    throw new Px402Error("invalid_payment_requirements", "deposit payee differs from the offer", {
      reason: "deposit_pay_to_mismatch",
      payTo: offer.payTo,
      depositPayTo: deposit.payTo,
    })
  }
}

function withoutDeposit(raw: PaymentRequirements): PaymentRequirements {
  const { deposit: _deposit, ...extra } = raw.extra ?? {}
  return { ...raw, extra }
}

function routeKey(request: Request): string {
  const url = new URL(request.url)
  return `${request.method.toUpperCase()} ${url.origin}${url.pathname}`
}

function readSettlement(response: Response): SettlementResponse | undefined {
  const header = response.headers.get(HEADER_PAYMENT_RESPONSE)
  if (header === null) return undefined
  try {
    return decodeSettlementResponse(header)
  } catch {
    return undefined
  }
}

function requiredError(response: Response): string | undefined {
  const header = response.headers.get(HEADER_PAYMENT_REQUIRED)
  if (header === null) return undefined
  try {
    return decodePaymentRequired(header).error
  } catch {
    return undefined
  }
}

function refused(reason: string | undefined, requestUrl: URL): Px402Error {
  const details = { origin: requestUrl.origin }
  if (reason !== undefined && isPx402ErrorCode(reason)) {
    return new Px402Error(reason, `payment refused: ${reason}`, details)
  }
  return new Px402Error("payment_rejected", "payment refused by the server", {
    ...details,
    errorReason: reason,
  })
}

function tooManyAttempts(request: Request): Px402Error {
  return new Px402Error("payment_rejected", "too many credit attempts for one call", {
    reason: "max_credit_attempts",
    origin: new URL(request.url).origin,
  })
}
