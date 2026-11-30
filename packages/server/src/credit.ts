import {
  CREDIT_DEFAULT_DESCRIPTION,
  CREDIT_EXTENSION_KEY,
  CREDIT_SCHEME,
  type CreditPayload,
  CreditPaymentPayloadSchema,
  type CreditPaymentRequirements,
  type CreditReceiptInfo,
  CreditReverseResponseSchema,
  encodePaymentRequired,
  encodeSettlementResponse,
  errorBody,
  HEADER_PAYMENT_REQUIRED,
  HEADER_PAYMENT_RESPONSE,
  type PaymentPayload,
  type PaymentRequired,
  PIX_ASSET,
  PIX_ASSET_TRANSFER_METHOD,
  PIX_NETWORK,
  PIX_PAYMENT_FLOW,
  PIX_SCHEME,
  type PixPaymentRequirements,
  type Px402ErrorCode,
  type ResourceInfo,
  readCreditReceiptInfo,
  type SettlementResponse,
  SettlementResponseSchema,
  X402_VERSION,
} from "@p-x402/core"
import type { PaywallResult, PaywallRoute } from "./index"

/** Extra /credit/settle and /credit/reverse attempts after a transport error, timeout or 5xx. */
const CREDIT_RETRIES = 2
/** Refusals answered with a new deposit offer (a top-up). */
const TOP_UP_REASONS: ReadonlySet<string> = new Set([
  "credit_insufficient",
  "credit_expired",
  "credit_not_found",
])

type FacilitatorAnswer =
  | { ok: true; status: number; headers: Headers; body: unknown }
  | { ok: false }

type ChargeOutcome =
  | { kind: "value"; value: PixPaymentRequirements }
  | { kind: "response"; response: Response }

/** The paywall internals the credit path shares with the per-call path. */
export interface CreditPaywallDeps {
  post(
    path: string,
    body: unknown,
    extraHeaders?: Record<string, string>,
  ): Promise<FacilitatorAnswer>
  json(status: number, body: unknown, headers?: Record<string, string>): Response
  takeIpCap(clientIp: string | undefined): Response | undefined
  postCharge(
    resource: ResourceInfo,
    amount: string,
    description: string | undefined,
  ): Promise<ChargeOutcome>
  unauthorized(path: string): Response
  badHeader(reason: Px402ErrorCode): Response
  pendingRetryAfter: number
}

export interface CreditOfferReason {
  /** `error` of the PAYMENT-REQUIRED offer. */
  error: string
  /** The refused settlement to attach as PAYMENT-RESPONSE (a top-up offer). */
  failure?: SettlementResponse
}

type CreditResult = Extract<PaywallResult, { type: "credit" }>

/**
 * Rebuilds the deposit requirement the client presents. `resourceUrl` is the origin root, from
 * the server. `amount`, payTo, provider, maxTimeoutSeconds and the per-charge keys come from the
 * client, and the facilitator checks them against its charge record (and credits the record's
 * amount). `amount` is not the current route's `credit.deposit`: a paid deposit can be presented
 * on any credit route of the origin, and routes may ask for different deposits.
 */
export function rebuildDepositRequirements(
  accepted: PixPaymentRequirements,
  originRoot: string,
): PixPaymentRequirements {
  return {
    scheme: PIX_SCHEME,
    network: PIX_NETWORK,
    asset: PIX_ASSET,
    amount: accepted.amount,
    payTo: accepted.payTo,
    maxTimeoutSeconds: accepted.maxTimeoutSeconds,
    extra: {
      paymentFlow: PIX_PAYMENT_FLOW,
      assetTransferMethod: PIX_ASSET_TRANSFER_METHOD,
      provider: accepted.extra.provider,
      resourceUrl: originRoot,
      chargeId: accepted.extra.chargeId,
      brCode: accepted.extra.brCode,
      ...(accepted.extra.brCodeBase64 !== undefined
        ? { brCodeBase64: accepted.extra.brCodeBase64 }
        : {}),
      expiresAt: accepted.extra.expiresAt,
    },
  }
}

function creditFailure(reason: string, info?: CreditReceiptInfo): SettlementResponse {
  return {
    success: false,
    errorReason: reason,
    transaction: "",
    network: PIX_NETWORK,
    ...(info !== undefined ? { extensions: { [CREDIT_EXTENSION_KEY]: { info } } } : {}),
  }
}

export function createCreditPaywall(deps: CreditPaywallDeps) {
  const { post, json } = deps

  async function creditOffer(
    resource: ResourceInfo,
    amount: string,
    deposit: string,
    route: PaywallRoute,
    clientIp: string | undefined,
    reason: CreditOfferReason,
  ): Promise<Response> {
    // One hit per 402, even when a per-call charge is created next to the deposit charge.
    const capped = deps.takeIpCap(clientIp)
    if (capped !== undefined) return capped
    const accepts: (PixPaymentRequirements | CreditPaymentRequirements)[] = []
    if (route.credit?.perCall === true) {
      const exact = await deps.postCharge(resource, amount, route.description)
      if (exact.kind === "response") return exact.response
      accepts.push(exact.value)
    }
    // A deposit buys credit at this seller, not one resource, so it is bound to the origin root.
    const originRoot = new URL("/", resource.url).href
    const charge = await deps.postCharge(
      { url: originRoot },
      deposit,
      route.credit?.description ?? CREDIT_DEFAULT_DESCRIPTION,
    )
    if (charge.kind === "response") return charge.response
    const depositRequirements = charge.value
    accepts.push({
      scheme: CREDIT_SCHEME,
      network: PIX_NETWORK,
      amount,
      asset: PIX_ASSET,
      payTo: depositRequirements.payTo,
      maxTimeoutSeconds: depositRequirements.maxTimeoutSeconds,
      extra: {
        paymentFlow: PIX_PAYMENT_FLOW,
        resourceUrl: resource.url,
        deposit: depositRequirements,
      },
    })
    const paymentRequired: PaymentRequired = {
      x402Version: X402_VERSION,
      error: reason.error,
      resource,
      accepts,
    }
    return json(402, paymentRequired, {
      [HEADER_PAYMENT_REQUIRED]: encodePaymentRequired(paymentRequired),
      ...(reason.failure !== undefined
        ? { [HEADER_PAYMENT_RESPONSE]: encodeSettlementResponse(reason.failure) }
        : {}),
    })
  }

  /**
   * Gives back the debit this request's settle made, or burns its nonce. It sends the settle's
   * Idempotency-Key (and the debit id when the settle answered it), so it can never undo a debit
   * an earlier request made with the same, replayed proof. Runs once; never throws.
   */
  function reverser(
    payload: CreditPayload,
    idempotencyKey: string,
  ): (debitId?: string) => Promise<void> {
    let running: Promise<void> | undefined
    const run = async (debitId: string | undefined) => {
      const body = {
        x402Version: X402_VERSION,
        publicKey: payload.publicKey,
        nonce: payload.nonce,
        timestamp: payload.timestamp,
        ...(debitId !== undefined ? { transaction: debitId } : {}),
      }
      const headers = { "idempotency-key": idempotencyKey }
      let answer = await post("/credit/reverse", body, headers)
      for (let retry = 0; retry < CREDIT_RETRIES && (!answer.ok || answer.status >= 500); retry++) {
        answer = await post("/credit/reverse", body, headers)
      }
      const ok =
        answer.ok &&
        answer.status === 200 &&
        CreditReverseResponseSchema.safeParse(answer.body).success
      if (!ok) {
        const status = answer.ok ? String(answer.status) : "no answer"
        console.error(
          `p-x402: credit reversal failed (${status}); the debit of nonce ${payload.nonce} may stand`,
        )
      }
    }
    return (debitId) => {
      running ??= run(debitId).catch((error: unknown) => {
        console.error("p-x402: credit reversal failed", error)
      })
      return running
    }
  }

  async function creditPay(
    request: Request,
    payload: PaymentPayload,
    resource: ResourceInfo,
    amount: string,
    deposit: string,
    route: PaywallRoute,
    clientIp: string | undefined,
  ): Promise<PaywallResult> {
    const parsed = CreditPaymentPayloadSchema.safeParse(payload)
    if (!parsed.success) return { type: "response", response: deps.badHeader("invalid_payload") }
    const { accepted, payload: proof } = parsed.data
    const offeredDeposit = accepted.extra.deposit
    if (proof.type === "deposit" && offeredDeposit === undefined) {
      return { type: "response", response: deps.badHeader("invalid_payload") }
    }

    const resourceUrl = resource.url
    const requirements: CreditPaymentRequirements = {
      scheme: CREDIT_SCHEME,
      network: PIX_NETWORK,
      amount,
      asset: PIX_ASSET,
      payTo: accepted.payTo,
      maxTimeoutSeconds: accepted.maxTimeoutSeconds,
      extra: {
        paymentFlow: PIX_PAYMENT_FLOW,
        resourceUrl,
        ...(proof.type === "deposit" && offeredDeposit !== undefined
          ? {
              deposit: rebuildDepositRequirements(offeredDeposit, new URL("/", resourceUrl).href),
            }
          : {}),
      },
    }
    const idempotencyKey = crypto.randomUUID()
    const reverse = reverser(proof, idempotencyKey)

    /** The debit may or may not have committed: undo it (or burn the nonce) before answering. */
    async function unknownOutcome(): Promise<PaywallResult> {
      await reverse()
      return {
        type: "response",
        response: json(502, errorBody("facilitator_error"), {
          [HEADER_PAYMENT_RESPONSE]: encodeSettlementResponse(creditFailure("facilitator_error")),
        }),
      }
    }

    const body = {
      x402Version: X402_VERSION,
      method: request.method.toUpperCase(),
      paymentPayload: payload,
      paymentRequirements: requirements,
    }
    const headers = { "idempotency-key": idempotencyKey }
    let answer = await post("/credit/settle", body, headers)
    let attempts = 1
    for (; attempts <= CREDIT_RETRIES && (!answer.ok || answer.status >= 500); attempts++) {
      answer = await post("/credit/settle", body, headers)
    }
    if (answer.ok && answer.status === 401) {
      // An earlier attempt may have committed before the token stopped working.
      if (attempts > 1) await reverse()
      return { type: "response", response: deps.unauthorized("/credit/settle") }
    }
    if (!answer.ok || (answer.status !== 200 && answer.status !== 400)) return unknownOutcome()
    const settled = SettlementResponseSchema.safeParse(answer.body)
    if (!settled.success) return unknownOutcome()
    const info = readCreditReceiptInfo(settled.data)

    if (settled.data.success) {
      const transaction = settled.data.transaction
      if (
        answer.status !== 200 ||
        info === undefined ||
        settled.data.amount !== amount ||
        transaction === ""
      ) {
        return unknownOutcome()
      }
      return creditResult(transaction, amount, info, () => reverse(transaction))
    }

    const reason = settled.data.errorReason
    if (reason === undefined || reason === "") return unknownOutcome()
    // Rebuilt from whitelisted fields: never pass payer data (LGPD) or foreign fields on.
    const failure = creditFailure(reason, info)
    if (reason === "settlement_pending") {
      const paymentRequired: PaymentRequired = {
        x402Version: X402_VERSION,
        resource,
        accepts: [requirements],
      }
      const pending: PaymentRequired = { ...paymentRequired, error: "settlement_pending" }
      return {
        type: "response",
        response: json(402, pending, {
          [HEADER_PAYMENT_REQUIRED]: encodePaymentRequired(pending),
          [HEADER_PAYMENT_RESPONSE]: encodeSettlementResponse(failure),
          "retry-after": String(deps.pendingRetryAfter),
        }),
      }
    }
    if (TOP_UP_REASONS.has(reason)) {
      return {
        type: "response",
        response: await creditOffer(resource, amount, deposit, route, clientIp, {
          error: reason,
          failure,
        }),
      }
    }
    // A refused proof is not offered again (no PAYMENT-REQUIRED); the body names the reason.
    return {
      type: "response",
      response: json(
        402,
        { error: reason },
        { [HEADER_PAYMENT_RESPONSE]: encodeSettlementResponse(failure) },
      ),
    }
  }

  function creditResult(
    transaction: string,
    amount: string,
    info: CreditReceiptInfo,
    reverse: () => Promise<void>,
  ): CreditResult {
    let state: "open" | "finalized" | "released" = "open"
    return {
      type: "credit",
      transaction,
      amount,
      credit: info,
      async finalize(response) {
        const status = response.status
        if (state !== "open") {
          // Already reversed: a 2xx or 3xx here would hand out the resource unpaid.
          if (state === "released" && status < 400) {
            await response.body?.cancel().catch(() => undefined)
            return json(500, errorBody("unexpected_error"))
          }
          return response
        }
        state = "finalized"
        if (status >= 200 && status < 300) {
          const receipt: SettlementResponse = {
            success: true,
            transaction,
            network: PIX_NETWORK,
            amount,
            extensions: { [CREDIT_EXTENSION_KEY]: { info } },
          }
          const headers = new Headers(response.headers)
          headers.set(HEADER_PAYMENT_RESPONSE, encodeSettlementResponse(receipt))
          return new Response(response.body, {
            status,
            statusText: response.statusText,
            headers,
          })
        }
        if (status < 400) {
          // A redirect is never delivered as paid: its Location could hand out the resource.
          await response.body?.cancel().catch(() => undefined)
          console.error(
            `p-x402: a paid handler answered ${status}; only 2xx is delivered and debited`,
          )
          await reverse()
          return json(500, errorBody("unexpected_error"))
        }
        await reverse()
        return response
      },
      release() {
        if (state !== "open") return
        state = "released"
        void reverse()
      },
    }
  }

  return { creditOffer, creditPay }
}
