import { type CreditReceiptEvent, wrapFetch } from "@p-x402/client"
import {
  CreditStatementSchema,
  decodePaymentPayload,
  decodePaymentRequired,
  decodeSettlementResponse,
  defaultFetch,
  type FetchLike,
  HEADER_PAYMENT_REQUIRED,
  HEADER_PAYMENT_RESPONSE,
  HEADER_PAYMENT_SIGNATURE,
  type SettlementResponse,
} from "@p-x402/core"
import { createFacilitator } from "@p-x402/facilitator"
import { memoryStore } from "@p-x402/facilitator/stores/memory"
import { createMockPixProvider } from "@p-x402/psp"
import { type Px402Variables, pixPaywall } from "@p-x402/server/hono"
import { Hono } from "hono"
import { brl, say, show } from "./log"

// `bun run demo:credit`: one R$ 20,00 Pix deposit pays for 400 calls at R$ 0,05, all in one
// process with the in-memory mock PSP (doc section 14).
const token = "demo-token-loja1"
const PRICE = 5
const DEPOSIT = 2000
const CALLS = 400
const ATIVOS = ["PETR4", "VALE3", "ITUB4", "BBDC4", "ABEV3"] as const

const mock = createMockPixProvider()
const facilitator = createFacilitator({
  provider: mock,
  store: memoryStore(),
  merchants: [{ id: "loja1", token, payTo: "loja1" }],
  credit: {},
})
mock.setWebhookSink(async (request) => facilitator.fetch(request))
const facilitatorServer = Bun.serve({ port: 0, fetch: facilitator.fetch })
const facilitatorUrl = facilitatorServer.url.origin

const seller = new Hono<{ Variables: Px402Variables }>()
const pix = pixPaywall({ facilitatorUrl, token, settlementPendingRetryAfterSeconds: 1 })
let handlerRuns = 0
seller.get(
  "/cotacao",
  pix({ amount: PRICE, description: "Cotação de ativos", credit: { deposit: DEPOSIT } }),
  (c) => {
    handlerRuns++
    const ativo = c.req.query("ativo") ?? "PETR4"
    return c.json({
      ativo,
      preco: (30 + (ativo.charCodeAt(0) % 10) + handlerRuns / 100).toFixed(2),
    })
  },
)
const sellerServer = Bun.serve({ port: 0, fetch: seller.fetch })
const sellerOrigin = sellerServer.url.origin
const urlFor = (call: number) => `${sellerOrigin}/cotacao?ativo=${ATIVOS[call % ATIVOS.length]}`

const dim = (s: string) => `\x1b[2m${s}\x1b[0m`

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(`demo: ${message}`)
}

function short(text: string, keep = 16): string {
  return text.length > keep ? `${text.slice(0, keep)}…` : text
}

/** Like log.ts's loggingFetch, but folds the credit entry's deposit and the proof into a summary. */
function creditLoggingFetch(inner: FetchLike): FetchLike {
  return async (request) => {
    const signature = request.headers.get(HEADER_PAYMENT_SIGNATURE)
    const payload = signature ? decodePaymentPayload(signature).payload : undefined
    const kind = typeof payload?.type === "string" ? ` (${payload.type})` : ""
    say(
      `${request.method} ${request.url}${signature ? ` com PAYMENT-SIGNATURE${kind}` : " (sem pagamento)"}`,
    )
    if (payload) {
      show("prova (resumo)", {
        ...payload,
        ...(typeof payload.signature === "string" ? { signature: short(payload.signature) } : {}),
      })
    }
    const response = await inner(request)
    console.log(`   ← HTTP ${response.status}`)
    const required = response.headers.get(HEADER_PAYMENT_REQUIRED)
    if (required) {
      const decoded = decodePaymentRequired(required)
      show("PAYMENT-REQUIRED (resumo)", {
        error: decoded.error,
        accepts: decoded.accepts.map((a) => {
          const deposit = a.extra?.deposit as
            | { amount: string; extra: { chargeId: string; brCode: string } }
            | undefined
          return {
            scheme: a.scheme,
            amount: a.amount,
            payTo: a.payTo,
            ...(deposit
              ? {
                  deposit: {
                    amount: deposit.amount,
                    chargeId: deposit.extra.chargeId,
                    brCode: short(deposit.extra.brCode, 32),
                  },
                }
              : {}),
          }
        }),
      })
    }
    const paymentResponse = response.headers.get(HEADER_PAYMENT_RESPONSE)
    if (paymentResponse) show("PAYMENT-RESPONSE", decodeSettlementResponse(paymentResponse))
    const retryAfter = response.headers.get("retry-after")
    if (retryAfter) console.log(dim(`   Retry-After: ${retryAfter}`))
    return response
  }
}

// The buyer's fetch: verbose for the calls that show the protocol, silent for the bulk.
let verbose = true
let statuses: number[] = []
let lastSignature: { url: string; header: string } | undefined
const logged = creditLoggingFetch(defaultFetch)
const buyerFetch: FetchLike = async (request) => {
  const header = request.headers.get(HEADER_PAYMENT_SIGNATURE)
  if (header) lastSignature = { url: request.url, header }
  const response = await (verbose ? logged(request) : defaultFetch(request))
  statuses.push(response.status)
  return response
}

const depositCharges: string[] = []
const receipts: CreditReceiptEvent[] = []
const paidFetch = wrapFetch(buyerFetch, {
  payer: {
    // The payer "sends" the Pix and returns; the mock PSP confirms it 0,5 s later.
    async pay(charge) {
      depositCharges.push(charge.chargeId)
      say(
        `política ok — depositando ${brl(charge.amount)} via Pix (cobrança ${charge.chargeId}); o PSP confirma em ~0,5 s`,
      )
      setTimeout(() => {
        mock.simulatePayment(charge.chargeId).then(
          () => say(`PSP mock: cobrança ${charge.chargeId} PAGA (webhook enviado ao facilitator)`),
          (error: unknown) => console.error("simulatePayment falhou", error),
        )
      }, 500)
    },
  },
  credit: {
    onReceipt(event) {
      receipts.push(event)
      if (verbose) {
        say(
          `recibo: debitado ${brl(event.debited)}, saldo ${brl(event.balance)}${event.deposit ? ` (depósito ${brl(event.deposit.amount)} aplicado)` : ""}`,
        )
      }
    },
  },
  policy: {
    maxDeposit: DEPOSIT,
    maxCreditPerCall: 10,
    maxTotal: 5000,
    allowedOrigins: [sellerOrigin],
  },
})

/** One buyer call; returns the receipt it produced. */
async function call(n: number): Promise<CreditReceiptEvent> {
  const before = receipts.length
  statuses = []
  const response = await paidFetch(urlFor(n))
  await response.arrayBuffer()
  check(response.status === 200, `chamada ${n}: HTTP ${response.status}`)
  const receipt = receipts[before]
  check(receipt !== undefined && receipts.length === before + 1, `chamada ${n}: sem recibo`)
  return receipt
}

function header(text: string) {
  console.log(`\n\x1b[1m── ${text}\x1b[0m`)
}

console.log("p-x402 — demo de crédito pré-pago (PSP mock, nada de dinheiro real)")
console.log(`facilitator: ${facilitatorUrl}   vendedor: ${sellerOrigin}`)
console.log(
  `rota: GET /cotacao a ${brl(PRICE)} por chamada; depósito de ${brl(DEPOSIT)} (um Pix só)`,
)

try {
  header(`Chamada 1: sem crédito — 402, depósito de ${brl(DEPOSIT)}, 200`)
  const first = await call(1)
  check(first.deposit?.amount === String(DEPOSIT), "a chamada 1 não aplicou o depósito")
  check(first.balance === String(DEPOSIT - PRICE), `saldo após a chamada 1: ${first.balance}`)
  const creditId = first.creditId
  console.log(`   creditId: ${creditId}`)

  header(`Chamadas 2 a ${CALLS}: voucher assinado, sem 402 e sem Pix`)
  verbose = false
  let extraStatuses = 0
  let skipped = false
  let lastVoucher: { url: string; header: string } | undefined
  for (let n = 2; n <= CALLS; n++) {
    const receipt = await call(n)
    extraStatuses += statuses.filter((s) => s !== 200).length
    if (n <= 5 || n % 50 === 0 || n > CALLS - 5) {
      if (skipped) console.log(dim("   …"))
      skipped = false
      console.log(
        `   chamada ${String(n).padStart(3)}  ${ATIVOS[n % ATIVOS.length]}  HTTP 200  debitado ${brl(receipt.debited)}  saldo ${brl(receipt.balance).padStart(9)}  ${dim(receipt.transaction)}`,
      )
    } else {
      skipped = true
    }
    if (n === CALLS) lastVoucher = lastSignature
  }
  check(extraStatuses === 0, `${extraStatuses} respostas não-200 nas chamadas 2..${CALLS}`)
  check(depositCharges.length === 1, "houve Pix além do depósito inicial")
  check(
    receipts.at(-1)?.balance === "0",
    `saldo após a chamada ${CALLS}: ${receipts.at(-1)?.balance}`,
  )
  console.log(`   ${CALLS - 1} chamadas, nenhum 402, nenhum Pix novo; saldo zerado`)

  header(`Chamada ${CALLS + 1}: saldo insuficiente — 402 credit_insufficient, recarga, 200`)
  verbose = true
  const topUp = await call(CALLS + 1)
  check(statuses.includes(402), `a chamada ${CALLS + 1} não recebeu 402`)
  check(topUp.creditId === creditId, "a recarga caiu em outro crédito")
  check(topUp.balance === String(DEPOSIT - PRICE), `saldo após a recarga: ${topUp.balance}`)
  say(`mesmo creditId (${short(creditId, 20)}): a recarga somou no mesmo crédito`)

  header(`Replay: reenviando a PAYMENT-SIGNATURE da chamada ${CALLS} sem mudar nada`)
  check(lastVoucher !== undefined, `sem PAYMENT-SIGNATURE da chamada ${CALLS}`)
  const replay = await logged(
    new Request(lastVoucher.url, { headers: { [HEADER_PAYMENT_SIGNATURE]: lastVoucher.header } }),
  )
  await replay.arrayBuffer()
  const replayHeader = replay.headers.get(HEADER_PAYMENT_RESPONSE)
  const replayFailure: SettlementResponse | undefined = replayHeader
    ? decodeSettlementResponse(replayHeader)
    : undefined
  check(
    replay.status === 402 && replayFailure?.errorReason === "credit_proof_replayed",
    `replay respondeu HTTP ${replay.status} ${replayFailure?.errorReason ?? ""}`,
  )
  say("recusado: cada nonce debita no máximo uma vez")

  header("Extrato do facilitator (GET /credit/:creditId)")
  const statementResponse = await fetch(`${facilitatorUrl}/credit/${creditId}`, {
    headers: { authorization: `Bearer ${token}` },
  })
  const statement = CreditStatementSchema.parse(await statementResponse.json())
  const count = (kind: string) => statement.entries.filter((e) => e.kind === kind).length
  const sum = statement.entries.reduce((total, e) => total + Number(e.amount), 0)
  const paidCharges = depositCharges.filter((id) => mock.peek(id)?.status === "PAID").length
  show("extrato (resumo)", {
    creditId: statement.creditId,
    saldo: statement.balance,
    congelado: statement.frozen,
    expiraEm: statement.expiresAt,
    depositos: count("deposit"),
    debitos: count("debit"),
    estornos: count("reversal"),
    somaDosLancamentos: sum,
  })
  check(count("deposit") === 2, `${count("deposit")} depósitos`)
  check(count("debit") === CALLS + 1, `${count("debit")} débitos`)
  check(count("reversal") === 0, `${count("reversal")} estornos`)
  check(String(sum) === statement.balance, "Σ lançamentos difere do saldo")
  check(statement.balance === String(DEPOSIT - PRICE), `saldo final ${statement.balance}`)
  check(mock.calls.createCharge === 2 && paidCharges === 2, "esperava exatamente 2 cobranças Pix")
  check(paidFetch.spent === 2 * DEPOSIT, `spent do comprador: ${paidFetch.spent}`)
  check(handlerRuns === CALLS + 1, `o handler rodou ${handlerRuns} vezes`)

  say(
    `${count("deposit")} depósitos, ${count("debit")} débitos; Σ lançamentos = saldo = ${statement.balance} (${brl(statement.balance)})`,
  )
  console.log(
    `   cobranças Pix no PSP: ${mock.calls.createCharge} (pagas: ${paidCharges}); gasto do comprador: ${brl(paidFetch.spent)}`,
  )
  console.log(
    `   por chamada seriam ${CALLS + 1} cobranças Pix de no mínimo R$ 1,00 cada (${brl((CALLS + 1) * 100)}) para ${brl((CALLS + 1) * PRICE)} de serviço`,
  )
} catch (error) {
  console.error(error)
  process.exitCode = 1
} finally {
  sellerServer.stop(true)
  facilitatorServer.stop(true)
}
