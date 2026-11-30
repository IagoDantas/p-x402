import type { FetchLike } from "@p-x402/core"
import { type Px402Variables, pixPaywall } from "@p-x402/server/hono"
import { Hono } from "hono"

export interface DemoServerOptions {
  facilitatorUrl: string
  token: string
  fetch?: FetchLike
  /** Public origin when behind a proxy, e.g. https://api.loja.com.br */
  publicOrigin?: string
  /** Price of GET /relatorio in centavos, a positive integer string. Default "500" (R$ 5,00). */
  price?: string
}

/** Formats centavos as "R$ 1,00". */
export function brl(centavos: string): string {
  return `R$ ${(Number(centavos) / 100).toFixed(2).replace(".", ",")}`
}

/** Demo seller API with one paid route: GET /relatorio, R$ 5,00 unless `price` says otherwise. */
export function createDemoServer(options: DemoServerOptions) {
  const price = options.price ?? "500"
  if (!/^[1-9]\d*$/.test(price)) {
    throw new Error("demo-server: price must be a positive integer number of centavos")
  }
  const app = new Hono<{ Variables: Px402Variables }>()
  const pix = pixPaywall({
    facilitatorUrl: options.facilitatorUrl,
    token: options.token,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.publicOrigin ? { publicOrigin: options.publicOrigin } : {}),
  })

  app.get("/", (c) => c.json({ rotas: { "GET /relatorio": `${brl(price)} via Pix (x402)` } }))

  app.get(
    "/relatorio",
    pix({ amount: price, description: "Relatório de vendas", mimeType: "application/json" }),
    (c) => {
      const payment = c.get("px402")
      return c.json({
        titulo: "Relatório de vendas — novembro de 2026",
        itens: [
          { produto: "Café especial 250 g", unidades: 312, receita: "R$ 12.168,00" },
          { produto: "Moedor manual", unidades: 41, receita: "R$ 7.339,00" },
        ],
        pagoCom: payment.chargeId,
      })
    },
  )

  return app
}
