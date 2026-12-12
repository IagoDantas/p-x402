import { defaultFetch, type FetchLike, Px402Error } from "@p-x402/core"
import type { PixPayer } from "./types"

export type SimulatePayerOptions =
  | {
      facilitatorUrl: string
      /** Merchant bearer token: the facilitator lets only the merchant that owns a charge simulate it. */
      token: string
      fetch?: FetchLike
    }
  | { simulate: (chargeId: string) => Promise<void> }

/**
 * Dev-only payer: marks the charge paid instead of moving money.
 * It never pays the BR Code, so the client skips the BR Code check for it (sandbox codes, such as
 * AbacatePay dev mode's, are not valid EMV).
 * Either calls the facilitator's `POST /dev/charges/:id/simulate-payment` with the merchant token
 * (development only: the buyer and the merchant are the same person) or a function you provide.
 */
export function simulatePayer(options: SimulatePayerOptions): PixPayer {
  if ("simulate" in options) {
    const simulate = options.simulate
    return { paysBrCode: false, pay: (charge) => simulate(charge.chargeId) }
  }
  const fetchImpl = options.fetch ?? defaultFetch
  const base = options.facilitatorUrl.replace(/\/+$/, "")
  const authorization = `Bearer ${options.token}`
  return {
    paysBrCode: false,
    async pay(charge) {
      const url = `${base}/dev/charges/${encodeURIComponent(charge.chargeId)}/simulate-payment`
      const response = await fetchImpl(
        new Request(url, { method: "POST", headers: { authorization } }),
      )
      await response.body?.cancel().catch(() => undefined)
      if (!response.ok) {
        throw new Px402Error("payer_failed", `simulate-payment returned HTTP ${response.status}`, {
          chargeId: charge.chargeId,
          status: response.status,
        })
      }
    },
  }
}

export interface TerminalPayerOptions {
  /** Waits for the person's answer to `prompt` and resolves with the line they typed. */
  ask: (prompt: string) => Promise<string>
  /** Prints one line for the person. Default console.log. */
  write?: (line: string) => void
  /** Shown above the charge, e.g. "REAL MONEY". */
  label?: string
  /** Saves the QR code image (a data URL) and returns where, so the person can open it. */
  saveQr?: (dataUrl: string) => Promise<string>
}

/** The word the person types once the Pix has been paid. */
export const TERMINAL_PAYER_CONFIRM_WORD = "paguei"

function formatBrl(centavos: string): string {
  return `R$ ${(Number(centavos) / 100).toFixed(2).replace(".", ",")}`
}

/**
 * A person pays: prints the Pix copy-and-paste code (and the QR image path, when `saveQr` is set),
 * then waits until they type "paguei". Any other answer cancels without paying.
 *
 * It accepts dynamic BR Codes (`checksDynamicAmount`) because the person checks the amount their
 * bank app shows before paying; the prompt tells them to refuse anything above the advertised amount.
 * It moves no money itself and calls no simulate route.
 */
export function terminalPayer(options: TerminalPayerOptions): PixPayer {
  const write = options.write ?? ((line: string) => console.log(line))
  return {
    paysBrCode: true,
    checksDynamicAmount: true,
    async pay(charge) {
      const amount = formatBrl(charge.amount)
      if (options.label) write(`=== ${options.label} ===`)
      write(`Cobrança Pix ${charge.chargeId}: ${amount}, vence em ${charge.expiresAt}`)
      write("Pix copia e cola:")
      write(charge.brCode)
      if (charge.brCodeBase64 && options.saveQr) {
        write(`QR code salvo em: ${await options.saveQr(charge.brCodeBase64)}`)
      }
      const answer = await options.ask(
        `Pague no app do banco e confira que ele mostra ${amount}; se mostrar outro valor, não pague. Depois de pagar, digite "${TERMINAL_PAYER_CONFIRM_WORD}" e Enter (qualquer outra coisa cancela): `,
      )
      if (answer.trim().toLowerCase() !== TERMINAL_PAYER_CONFIRM_WORD) {
        throw new Px402Error("payer_failed", "payment cancelled at the terminal", {
          chargeId: charge.chargeId,
        })
      }
    },
  }
}
