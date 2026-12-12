# Início rápido

> **p-x402** é a implementação open source do protocolo x402 v2 com Pix: APIs cobram em reais por chamada e agentes de IA pagam com Pix, sem cadastro nem chave de API. SDKs em TypeScript e Python. Depois, veja a [referência do protocolo](https://p-x402.com/docs/protocolo/).

Como cobrar por uma rota e como pagar por ela, em TypeScript e em Python. Tudo roda na sua máquina com o PSP mock: nenhuma conta, nenhuma chave, nenhum dinheiro real.

O que cada header e cada código significa está na [referência do protocolo](https://p-x402.com/docs/protocolo.md). Variáveis e opções do facilitator estão em [Operar um facilitator](https://p-x402.com/docs/facilitator.md).

**Antes de começar**

- [Bun](https://bun.sh) 1.3 ou mais novo.
- Para a parte em Python: Python 3.9 ou mais novo.
- Os pacotes não estão publicados no npm nem no PyPI. Tudo roda a partir de um clone deste repositório:

```bash
git clone https://github.com/IagoDantas/p-x402.git
```

```bash
cd p-x402 && bun install
```

As portas usadas abaixo: facilitator em 4020, API em TypeScript em 4021, API em Python em 4022.

---

## 1. Suba um facilitator com o PSP mock

O facilitator é o serviço que fala com o PSP. A API que cobra só conversa com ele. Num terminal:

```bash
PX402_PROVIDER=mock PX402_MERCHANT_TOKEN=tok-local PX402_DEV_SIMULATE=1 PX402_DB_PATH= bun apps/facilitator/src/index.ts
```

Saída esperada:

```
facilitator: PX402_MERCHANT_TOKEN is shorter than 16 characters; fine on localhost, use openssl rand -hex 32 anywhere else
facilitator: PX402_DB_PATH not set; charges are kept in memory only
facilitator: PX402_DEV_SIMULATE=1, the merchant token can mark charges as paid
p-x402 facilitator (mock) on http://localhost:4020
```

- `PX402_MERCHANT_TOKEN` é o segredo que a sua API manda ao facilitator.
- `PX402_DEV_SIMULATE=1` liga a rota que finge um pagamento, que também pede o token. Só em desenvolvimento.
- Se você tem um `.env` na raiz, o Bun o lê; as variáveis da linha de comando valem mais.

Deixe esse terminal aberto.

---

## 2. Vender em TypeScript

### Proteja uma rota

Os pacotes resolvem dentro do workspace, então crie o arquivo numa pasta que já depende de `@p-x402/server` e `hono`. Salve como `apps/demo-server/src/minha-api.ts`:

```ts
import { type Px402Variables, pixPaywall } from "@p-x402/server/hono"
import { Hono } from "hono"

const app = new Hono<{ Variables: Px402Variables }>()

const pix = pixPaywall({
  facilitatorUrl: process.env.PX402_FACILITATOR_URL ?? "http://localhost:4020",
  token: process.env.PX402_MERCHANT_TOKEN ?? "",
})

// R$ 5,00 por chamada. O valor é sempre em centavos.
app.get("/relatorio", pix({ amount: "500", description: "Relatório de vendas" }), (c) => {
  const pagamento = c.get("px402") // { chargeId, amount }
  return c.json({ relatorio: "conteúdo pago", pagoCom: pagamento.chargeId })
})

export default { port: 4021, fetch: app.fetch }
```

É um arquivo novo, fora do controle do Git; apague quando terminar. Noutro terminal:

```bash
PX402_MERCHANT_TOKEN=tok-local bun apps/demo-server/src/minha-api.ts
```

Saída esperada: `Started development server: http://localhost:4021`.

Peça a rota sem pagar:

```bash
curl -si localhost:4021/relatorio | head -3
```

A resposta é `HTTP/1.1 402 Payment Required` com o header `PAYMENT-REQUIRED`, que traz a cobrança Pix em base64. Para ver o JSON:

```bash
curl -s localhost:4021/relatorio | bun -e 'console.log(JSON.stringify(JSON.parse(await Bun.stdin.text()), null, 2))'
```

(O corpo do 402 é o mesmo objeto do header.) O que a rota faz a partir daí:

- sem `PAYMENT-SIGNATURE`: cria uma cobrança no facilitator e responde `402`;
- com um `PAYMENT-SIGNATURE` pago: chama `/verify`, roda o seu handler e, se ele respondeu 2xx, chama `/settle` e acrescenta o recibo `PAYMENT-RESPONSE`;
- se o seu handler falhar, nada é cobrado e o cliente pode repetir com o mesmo pagamento.

Opções úteis de `pixPaywall`:

| Opção | Para quê |
|---|---|
| `publicOrigin` | a origem pública (`https://api.exemplo.com.br`) quando a API está atrás de um proxy; a URL cobrada usa essa origem |
| `getClientIp` | como ler o IP do comprador. Fora do Bun, ou atrás de um proxy, é obrigatório para o limite de 10 cobranças por minuto por IP funcionar. Leia só um header que o seu proxy define |
| `ipRateLimit` | outro limite por IP |
| `settlementPendingRetryAfterSeconds` | o `Retry-After` de `settlement_pending` (padrão 2) |
| `facilitatorTimeoutMs` | timeout de cada chamada ao facilitator (padrão 15000); um `/settle` que falha é repetido até 2 vezes |

E de cada rota: `amount` (centavos), `description` (até 140 caracteres), `mimeType`, e `credit` para o [crédito pré-pago](https://p-x402.com/docs/prepaid-credit.md).

**Sem Hono.** O núcleo `createPaywall` de `@p-x402/server` recebe um `Request` e devolve uma resposta pronta ou um resultado "pago" com `finalize(response)`. O adapter Hono (`packages/server/src/hono.ts`, cerca de 80 linhas) mostra como ligar a outro framework.

### Troque o mock pelo AbacatePay em modo de teste

Pare o facilitator (Ctrl+C) e suba de novo com a chave de **teste** (`abc_dev_…`) do AbacatePay. Para a chave não ficar no histórico do shell (zsh):

```bash
read -rs "ABACATEPAY_API_KEY?Chave de teste do AbacatePay: " && export ABACATEPAY_API_KEY && echo
```

```bash
PX402_PROVIDER=abacatepay PX402_DEV_SIMULATE=1 PX402_MERCHANT_TOKEN=tok-local PX402_DB_PATH=./p-x402.sqlite bun apps/facilitator/src/index.ts
```

A API não muda. As cobranças passam a ser criadas no AbacatePay e aparecem no painel em modo de teste. O pagamento continua simulado (`simulate-payment` do AbacatePay). O cliente vê um ou dois `settlement_pending`, porque o sandbox leva alguns segundos para marcar `PAID`. Webhook é opcional: veja [Operar um facilitator](https://p-x402.com/docs/facilitator.md).

Este passo foi feito pelo time contra o sandbox do AbacatePay e é o modo da demo pública; não foi refeito nesta revisão da documentação.

---

## 3. Comprar em TypeScript

Salve como `apps/demo-client/src/meu-agente.ts` (essa pasta já depende de `@p-x402/client`):

```ts
import { simulatePayer, wrapFetch } from "@p-x402/client"

const pagar = wrapFetch(fetch, {
  // Em desenvolvimento: pede ao facilitator para marcar a cobrança como paga.
  payer: simulatePayer({ facilitatorUrl: "http://localhost:4020", token: "tok-local" }),
  policy: {
    maxPerRequest: 1000, // no máximo R$ 10,00 por chamada
    maxTotal: 5000, // no máximo R$ 50,00 no total
    allowedOrigins: ["localhost:4021"], // só paga para esta API
  },
  onPayment: (e) => console.log("pagou", e.amount, "centavos, cobrança", e.chargeId),
})

const resposta = await pagar("http://localhost:4021/relatorio")
console.log(resposta.status, await resposta.json())
console.log("recibo:", resposta.headers.get("PAYMENT-RESPONSE"))
console.log("gasto até agora:", pagar.spent, "centavos")
```

Com o facilitator e a API do passo 2 rodando:

```bash
bun apps/demo-client/src/meu-agente.ts
```

Saída esperada (o id da cobrança muda):

```
pagou 500 centavos, cobrança pix_char_mock_3b5a7ed5_0002
200 {
  relatorio: "conteúdo pago",
  pagoCom: "pix_char_mock_3b5a7ed5_0002",
}
recibo: eyJzdWNjZXNzIjp0cnVlLCJ0cmFuc2FjdGlvbiI6InBpeF9jaGFyX21vY2tfM2I1YTdlZDVfMDAwMiIsIm5ldHdvcmsiOiJwaXg6YnIiLCJhbW91bnQiOiI1MDAifQ==
gasto até agora: 500 centavos
```

`pagar` é um `fetch` comum. Quando a resposta é `402` com uma cobrança Pix, ele confere a política de gasto e o BR Code, chama o pagador, repete a requisição com `PAYMENT-SIGNATURE` e espera enquanto o PSP não confirma. Quando ele não paga, lança `Px402Error` com um `code` estável (por exemplo `policy_exceeded`, com `details.reason` igual a `max_per_request`). A lista completa está na [referência](https://p-x402.com/docs/protocolo.md).

**A política de gasto está sempre ligada.** Sem `policy`, os limites são R$ 10,00 por chamada e R$ 50,00 no total, para qualquer origem.

**Pagadores.** O pagador é quem move o dinheiro. Existem dois:

| Pagador | O que faz |
|---|---|
| `simulatePayer({ facilitatorUrl, token })` | chama `POST /dev/charges/:id/simulate-payment` no facilitator, com o token do vendedor. Só funciona com `PX402_DEV_SIMULATE=1` |
| `terminalPayer({ ask })` | mostra o Pix copia e cola e espera a pessoa digitar `paguei` depois de pagar no app do banco |

Um pagador seu é um objeto com `pay(cobranca)`, que recebe `{ chargeId, amount, brCode, expiresAt, resourceUrl }` e nunca deve pagar mais que `amount`. Não existe pagador que pague por API bancária.

**Retomar um pagamento.** `onPayment` recebe `paymentSignature`. Se o processo cair depois de pagar, mande a mesma requisição com esse valor no header `PAYMENT-SIGNATURE`: o `wrapFetch` não paga de novo, só repete. Uma cobrança paga vale por 24 h.

---

## 4. Vender em Python

Instale o SDK num ambiente virtual, junto com a FastAPI e o uvicorn. (O extra `fastapi` do SDK, `./sdks/python[fastapi]`, instala só o Starlette; com a FastAPI instalada ele não é necessário.)

```bash
python3 -m venv .venv && . .venv/bin/activate
```

```bash
pip install ./sdks/python fastapi uvicorn
```

Salve como `minha_api.py`:

```python
import os

from fastapi import Depends, FastAPI

from px402.server.fastapi import Payment, PixPaywall

app = FastAPI()
pix = PixPaywall(
    os.environ.get("PX402_FACILITATOR_URL", "http://localhost:4020"),
    token=os.environ["PX402_MERCHANT_TOKEN"],
)
pix.install(app)  # um middleware (liquida depois do handler) e um exception handler


@app.get("/relatorio")
async def relatorio(pagamento: Payment = Depends(pix.require(amount=500, description="Relatório de vendas"))):
    return {"relatorio": "conteúdo pago", "pagoCom": pagamento.charge_id}
```

Com o facilitator do passo 1 rodando:

```bash
PX402_MERCHANT_TOKEN=tok-local uvicorn minha_api:app --port 4022
```

`curl -si localhost:4022/relatorio` responde `402`. O comportamento é o do SDK TypeScript, com o mesmo facilitator. Diferenças estão na [referência](https://p-x402.com/docs/protocolo.md). Atrás de um proxy, passe `public_origin="https://api.exemplo.com.br"` e `client_ip=` com uma função que lê o header do seu proxy. Outras opções de `PixPaywall` (repassadas a `px402.server.Paywall`): `ip_rate_limit` como `(quantidade, segundos)`, padrão `(10, 60)`; `facilitator_timeout` em segundos, padrão 15; `http_client` para um `httpx.AsyncClient` seu.

O SDK Python não tem crédito pré-pago.

---

## 5. Comprar em Python

No mesmo ambiente virtual, salve como `comprar.py`:

```python
import px402

pagador = px402.SimulatePayer("http://localhost:4020", token="tok-local")  # só em desenvolvimento
politica = px402.SpendingPolicy(
    max_per_request=1000,  # R$ 10,00 por chamada
    max_total=5000,  # R$ 50,00 no total
    allowed_origins=["localhost:4021"],
)

with px402.Px402Client(pagador, policy=politica) as cliente:
    resposta = cliente.get("http://localhost:4021/relatorio")
    print(resposta.status_code, resposta.json())
    recibo = px402.decode_settlement_response(resposta.headers["PAYMENT-RESPONSE"])
    print("recibo:", recibo.success, recibo.transaction, recibo.amount)
    print("gasto:", cliente.spent, "centavos")
```

```bash
python comprar.py
```

Saída esperada (o id muda):

```
200 {'relatorio': 'conteúdo pago', 'pagoCom': 'pix_char_mock_3b5a7ed5_0003'}
recibo: True pix_char_mock_3b5a7ed5_0003 500
gasto: 500 centavos
```

Para comprar da API em Python, troque as duas ocorrências de `localhost:4021` por `localhost:4022`.

- `Px402Client` é um `httpx.Client`. Existe também `AsyncPx402Client`, e os transports `Px402Transport` e `AsyncPx402Transport` para pôr num cliente `httpx` que você já tem.
- Pagadores: `SimulatePayer` e `TerminalPayer` (que mostra o copia e cola e espera Enter; `n` cancela, diferente do `paguei` do TypeScript). Um pagador seu é um objeto com `pay(charge)` (e, no assíncrono, opcionalmente `async apay(charge)`).
- Quando não paga, lança `px402.Px402Error` com `code`, `reason` e `details`, com os mesmos códigos do TypeScript.

Mais exemplos: [`sdks/python/README.md`](https://p-x402.com/docs/python-sdk.md) e `sdks/python/examples/`.

---

## Para ver tudo de uma vez

| Comando | O que mostra |
|---|---|
| `bun run demo:local` | facilitator, API e comprador num processo só, imprimindo cada header |
| `bun run demo:credit` | crédito pré-pago: um depósito de R$ 20,00 paga 400 chamadas de R$ 0,05 |
| `bun run interop` | cliente e API em Python e TypeScript, nas três combinações |
| `bun run demo:web` | a demo da página pública, em http://localhost:4030 |
