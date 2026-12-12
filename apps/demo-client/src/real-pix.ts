import { tmpdir } from "node:os"
import { join } from "node:path"
import { type PixPayer, simulatePayer, terminalPayer, wrapFetch } from "@p-x402/client"
import { defaultFetch, isPx402Error } from "@p-x402/core"
import { brl, loggingFetch, say, show } from "./log"

// `bun run demo:real`: buys GET /relatorio from a local demo-server and a person pays the Pix.
// PX402_RUN=real      the person pays the code with their bank app: REAL MONEY.
// PX402_RUN=rehearsal same flow against AbacatePay test mode; "paguei" triggers simulate-payment.
const run = process.env.PX402_RUN?.trim()
if (run !== "real" && run !== "rehearsal") {
  console.error("demo:real: set PX402_RUN=real or PX402_RUN=rehearsal")
  process.exit(1)
}
const real = run === "real"
const serverUrl = process.env.DEMO_SERVER_URL ?? "http://localhost:4021/relatorio"
const facilitatorUrl = process.env.PX402_FACILITATOR_URL ?? "http://localhost:4020"
const maxCentavos = Number(process.env.PX402_MAX_CENTAVOS ?? "100")
if (!Number.isInteger(maxCentavos) || maxCentavos < 1) {
  console.error("demo:real: PX402_MAX_CENTAVOS must be a positive integer")
  process.exit(1)
}

const banner = real
  ? "\x1b[1;41;97m REAL MONEY — um Pix de verdade, pago por você \x1b[0m"
  : "\x1b[1;43;30m ENSAIO — AbacatePay modo teste, pagamento SIMULADO, sem dinheiro real \x1b[0m"
console.log(banner)
console.log(`recurso: ${serverUrl}   limite: ${brl(maxCentavos)}`)

async function saveQr(dataUrl: string): Promise<string> {
  const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1)
  const path = join(tmpdir(), `px402-qr-${Date.now()}.png`)
  await Bun.write(path, Buffer.from(base64, "base64"))
  if (process.platform === "darwin") Bun.spawn(["open", path])
  return path
}

const terminal = terminalPayer({
  label: real ? "REAL MONEY" : "ENSAIO (simulado)",
  ask: async (text) => prompt(text) ?? "",
  saveQr,
})

let payer: PixPayer = terminal
if (!real) {
  // AbacatePay test-mode codes are not valid EMV, so the rehearsal skips the BR Code check, and
  // "paguei" asks the facilitator (started with PX402_DEV_SIMULATE=1) to simulate the payment.
  // The dev simulate route needs the merchant token, the same one the demo-server uses.
  const token = process.env.PX402_MERCHANT_TOKEN
  if (!token) {
    console.error(
      "demo:real: the rehearsal needs PX402_MERCHANT_TOKEN (the facilitator's merchant token)",
    )
    process.exit(1)
  }
  const simulate = simulatePayer({ facilitatorUrl, token })
  payer = {
    paysBrCode: false,
    async pay(charge) {
      console.log('ENSAIO: não pague nada; "paguei" aciona o simulate-payment do modo teste.')
      await terminal.pay(charge)
      await simulate.pay(charge)
    },
  }
}

const fetchPaid = wrapFetch(loggingFetch(defaultFetch), {
  payer,
  policy: {
    maxPerRequest: maxCentavos,
    maxTotal: maxCentavos,
    allowedOrigins: [new URL(serverUrl).origin],
  },
  onPayment: (event) => say(`pagamento informado; aguardando o PSP confirmar ${event.chargeId}`),
  retry: { maxWaitMs: 15 * 60_000 },
})

try {
  const response = await fetchPaid(serverUrl)
  say(`resultado: HTTP ${response.status}`)
  show("corpo", await response.json())
  if (response.status !== 200) process.exitCode = 1
} catch (error) {
  process.exitCode = 1
  if (!isPx402Error(error)) throw error
  console.error(`falhou: ${error.code} — ${error.message}`)
  const details = error.details ?? {}
  if (typeof details.chargeId === "string") console.error(`cobrança: ${details.chargeId}`)
  if (typeof details.paymentSignature === "string") {
    console.error("se o Pix já foi pago, retome com este PAYMENT-SIGNATURE:")
    console.error(details.paymentSignature)
  }
} finally {
  console.log(banner)
}
