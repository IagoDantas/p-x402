# Arquitetura

> **p-x402** é a implementação open source do protocolo x402 v2 com Pix: APIs cobram em reais por chamada e agentes de IA pagam com Pix, sem cadastro nem chave de API. SDKs em TypeScript e Python. Comece pelo [início rápido](https://p-x402.com/docs/inicio-rapido/).

As peças do p-x402, como se ligam e a sequência de cada fluxo. Campos e códigos estão na [referência do protocolo](https://p-x402.com/docs/protocolo.md); configuração do facilitator, em [Operar um facilitator](https://p-x402.com/docs/facilitator.md).

## As peças

```mermaid
flowchart LR
  subgraph Comprador
    C["App ou agente<br/>@p-x402/client (wrapFetch)<br/>ou px402 (Python)"]
    PAY["Pagador<br/>simulatePayer, terminalPayer<br/>ou o seu"]
  end
  subgraph Vendedor
    S["API paga<br/>@p-x402/server (+ /hono)<br/>ou px402.server (FastAPI)"]
  end
  subgraph Operador["Facilitator (do vendedor)"]
    F["apps/facilitator<br/>/pix/charges /verify /settle<br/>/supported /webhooks/pix /credit/*"]
    DB[("ChargeStore<br/>memória ou bun:sqlite")]
  end
  PSP["PSP<br/>AbacatePay ou mock<br/>@p-x402/psp"]

  C -- "HTTP: 402, PAYMENT-SIGNATURE, 200" --> S
  C --> PAY
  PAY -. "paga o Pix" .-> PSP
  S -- "HTTP + token da loja" --> F
  F --> DB
  F -- "chave do PSP" --> PSP
  PSP -. "webhook" .-> F
```

| Peça | Pasta | Papel | Guarda estado? |
|---|---|---|---|
| `@p-x402/core` | `packages/core` | tipos e schemas Zod v4, codec dos headers, `Px402Error` e códigos, leitura do BR Code, comparação de requisitos, crédito (Ed25519) | não |
| `@p-x402/psp` | `packages/psp` | interface `PixProvider`, adapter AbacatePay (API v2), PSP mock em memória, parser do webhook | não (o mock guarda em memória) |
| `@p-x402/server` | `packages/server` | paywall sem framework (`createPaywall`) e adapter Hono (`@p-x402/server/hono`) | travas e limite por IP, em memória |
| `@p-x402/client` | `packages/client` | `wrapFetch` com política de gasto; `simulatePayer` e `terminalPayer` | o total gasto e as chaves de crédito, em memória |
| `@p-x402/facilitator` | `apps/facilitator` | app Hono com as rotas do facilitator; stores `memoryStore` e `bunSqliteStore` | cobranças, eventos de webhook, ledger de crédito |
| `px402` | `sdks/python` | cliente (`httpx`) e servidor (paywall + FastAPI/Starlette) em Python, sem crédito pré-pago | igual às versões TypeScript |
| demos | `apps/demo-*`, `examples/interop` | API de exemplo, comprador de exemplo, demo web pública, teste cruzado Python × TypeScript | |
| vetores | `spec/test-vectors` | casos de teste neutros de linguagem gerados do código TypeScript | |

Três regras de desenho:

- **Só o facilitator conhece o PSP.** A API paga só sabe a URL do facilitator e o token da loja. A chave do PSP fica num lugar só.
- **O dinheiro não passa pelo p-x402.** O Pix cai direto na conta do vendedor no PSP. No MVP, o vendedor roda o próprio facilitator; não existe modo hospedado.
- **As bibliotecas usam só padrões web** (`fetch`, `Request`, `Response`, WebCrypto). Só os apps usam APIs do Bun (`Bun.serve`, `bun:sqlite`). O `bun run typecheck` confere as bibliotecas sem os tipos do Bun. Ninguém rodou as bibliotecas em Node, Deno ou Workers.

## Fluxo 1: compra por chamada

```mermaid
sequenceDiagram
  autonumber
  participant C as Cliente (wrapFetch)
  participant S as API paga
  participant F as Facilitator
  participant P as PSP
  C->>S: GET /relatorio
  S->>F: POST /pix/charges (token)
  F->>P: cria cobrança Pix
  P-->>F: id + BR Code
  F-->>S: paymentRequirements (grava a cobrança)
  S-->>C: 402 + PAYMENT-REQUIRED
  Note over C: confere origem, BR Code e política de gasto
  C->>P: paga o Pix (pagador)
  C->>S: GET /relatorio + PAYMENT-SIGNATURE {chargeId}
  S->>F: POST /verify
  F->>P: status da cobrança?
  alt ainda não pago
    P-->>F: PENDING
    F-->>S: isValid false, settlement_pending
    S-->>C: 402, mesma cobrança, Retry-After: 2
    Note over C: espera e repete o mesmo PAYMENT-SIGNATURE
  else pago
    P-->>F: PAID
    F-->>S: isValid true
    S->>S: roda o handler
    S->>F: POST /settle (Idempotency-Key)
    F->>P: status da cobrança?
    P-->>F: PAID
    F->>F: marca consumida (atômico)
    F-->>S: success
    S-->>C: 200 + recurso + PAYMENT-RESPONSE
  end
```

## Fluxo 2: o handler falha depois do pagamento

```mermaid
sequenceDiagram
  autonumber
  participant C as Cliente
  participant S as API paga
  participant F as Facilitator
  C->>S: GET /relatorio + PAYMENT-SIGNATURE
  S->>F: POST /verify
  F-->>S: isValid true
  S->>S: handler responde 500
  S-->>C: 500 (sem /settle)
  Note over F: a cobrança continua paga e não consumida
  C->>S: GET /relatorio + o mesmo PAYMENT-SIGNATURE
  S->>F: POST /verify
  F-->>S: isValid true
  S->>S: handler responde 200
  S->>F: POST /settle
  F-->>S: success
  S-->>C: 200 + PAYMENT-RESPONSE
```

O `wrapFetch` devolve o `500` a quem chamou; repetir com o mesmo `PAYMENT-SIGNATURE` não paga de novo.

## Fluxo 3: reuso do mesmo pagamento

```mermaid
sequenceDiagram
  autonumber
  participant C as Cliente
  participant S as API paga
  participant F as Facilitator
  Note over C: já recebeu 200 com este PAYMENT-SIGNATURE
  C->>S: GET /relatorio + o mesmo PAYMENT-SIGNATURE
  S->>F: POST /verify
  F-->>S: isValid false, charge_already_consumed
  S-->>C: 402 {"error":"charge_already_consumed"} + PAYMENT-RESPONSE
```

## Fluxo 4: webhook, disputa e estorno

```mermaid
sequenceDiagram
  autonumber
  participant P as PSP (AbacatePay)
  participant F as Facilitator
  participant S as API paga
  P->>F: POST /webhooks/pix (X-Webhook-Secret, X-Webhook-Signature)
  F->>F: confere segredo e assinatura; descarta id de evento repetido
  F->>P: consulta a cobrança (o webhook é só um aviso)
  P-->>F: PAID, UNDER_DISPUTE ou REFUNDED
  F->>F: grava pago, contestada ou estornada (marcas nunca apagadas)
  F-->>P: 200 {"ok":true,"applied":true}
  Note over S,F: depois disso, /verify e /settle de uma cobrança contestada ou estornada respondem charge_disputed ou charge_refunded
```

Sem webhook o fluxo funciona igual: o facilitator consulta o PSP a cada `/verify` e `/settle`. O webhook só faz a confirmação chegar antes.

## Fluxo 5: crédito pré-pago

Desligado por padrão. Contrato completo em [`prepaid-credit.md`](https://p-x402.com/docs/prepaid-credit.md).

```mermaid
sequenceDiagram
  autonumber
  participant C as Cliente (wrapFetch com credit)
  participant S as API paga (rota com credit)
  participant F as Facilitator (PX402_CREDIT=1)
  participant P as PSP
  C->>S: GET /cotacao
  S->>F: POST /pix/charges (depósito, ex.: R$ 20,00)
  F->>P: cria cobrança
  S-->>C: 402, accepts: credit (amount 5, extra.deposit = Pix do depósito)
  C->>P: paga o depósito
  C->>S: GET /cotacao + PAYMENT-SIGNATURE {type: deposit, publicKey, chargeId, assinatura Ed25519}
  S->>F: POST /credit/settle
  F->>P: depósito pago?
  F->>F: uma transação: consome a cobrança, +2000, -5
  F-->>S: success, saldo 1995
  S->>S: roda o handler
  S-->>C: 200 + PAYMENT-RESPONSE (saldo)
  loop chamadas seguintes, sem 402 e sem Pix
    C->>S: GET /cotacao + PAYMENT-SIGNATURE {type: voucher, nonce novo, assinatura}
    S->>F: POST /credit/settle (débito)
    F-->>S: success, saldo menor
    S->>S: handler (se falhar, POST /credit/reverse devolve o débito)
    S-->>C: 200 + recibo
  end
  Note over C,S: saldo menor que o preço: 402 credit_insufficient com nova cobrança de depósito, paga com a mesma chave
```
