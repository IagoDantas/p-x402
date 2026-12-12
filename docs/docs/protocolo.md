# Referência do protocolo

> **p-x402** é a implementação open source do protocolo x402 v2 com Pix: APIs cobram em reais por chamada e agentes de IA pagam com Pix, sem cadastro nem chave de API. SDKs em TypeScript e Python. Comece pelo [início rápido](https://p-x402.com/docs/inicio-rapido/).

Como o p-x402 fala x402 v2 com Pix: os três headers, cada campo, os endpoints do facilitator, os códigos de erro e as regras do fluxo. Tudo aqui vem do código (`packages/core`, `packages/server`, `packages/client`, `apps/facilitator`) e dos vetores em [`spec/test-vectors/`](https://p-x402.com/docs/test-vectors.md). Quando este texto e os vetores discordarem, valem os vetores.

Este documento cobre o fluxo por chamada (scheme `exact`). O crédito pré-pago (scheme `credit`) tem o próprio contrato em [`prepaid-credit.md`](https://p-x402.com/docs/prepaid-credit.md).

Sumário:

- [Valores fixos](#valores-fixos)
- [Os três headers](#os-três-headers)
- [Uma troca completa](#uma-troca-completa)
- [Campos](#campos)
- [Respostas da API paga](#respostas-da-api-paga)
- [Endpoints do facilitator](#endpoints-do-facilitator)
- [Códigos de erro](#códigos-de-erro)
- [Regras do fluxo](#regras-do-fluxo)
- [O que o cliente confere antes de pagar](#o-que-o-cliente-confere-antes-de-pagar)

---

## Valores fixos

| Nome | Valor | Onde |
|---|---|---|
| `x402Version` | `2` | `packages/core/src/constants.ts` |
| `scheme` | `exact` (por chamada) ou `credit` (crédito pré-pago) | idem |
| `network` | `pix:br` | idem |
| `asset` | `BRL` | idem |
| `amount` | centavos, inteiro positivo em texto: `"500"` é R$ 5,00 | `AtomicAmountSchema` em `schemas.ts` |
| `extra.paymentFlow` | `upfront`: o Pix é liquidado antes de o recurso ser entregue | `constants.ts` |
| `extra.assetTransferMethod` | `pix-charge` | idem |
| Validade da cobrança | 300 s por padrão (`CHARGE_TTL_SECONDS`, também o mínimo do AbacatePay) | idem |
| Prazo de uso de uma cobrança paga | 24 h (`PAID_GRACE_SECONDS`) | idem |
| `Retry-After` de `settlement_pending` | 2 s por padrão | idem |

---

## Os três headers

| Header | Quem manda | Em qual resposta ou requisição | Conteúdo |
|---|---|---|---|
| `PAYMENT-REQUIRED` | API paga | `402` | `PaymentRequired`: o que pagar |
| `PAYMENT-SIGNATURE` | cliente | a repetição da requisição | `PaymentPayload`: os requisitos aceitos e o `chargeId` pago |
| `PAYMENT-RESPONSE` | API paga | `200` (recibo) e respostas de recusa | `SettlementResponse`: sucesso ou motivo da falha |

**Codificação.** O valor de cada header é o base64 padrão (RFC 4648 seção 4, alfabeto `A-Z a-z 0-9 + /`, com `=`) dos bytes UTF-8 do JSON compacto do objeto. O decodificador:

- aceita espaços em volta e base64 sem `=`;
- recusa o alfabeto URL-safe, UTF-8 inválido e valores com mais de 16 384 caracteres (`MAX_HEADER_BYTES` em `codec.ts`);
- responde `invalid_header` em qualquer falha.

Detalhes byte a byte (ordem das chaves, acentos sem `\uXXXX`) estão em [`spec/test-vectors/README.md`](https://p-x402.com/docs/test-vectors.md).

---

## Uma troca completa

Capturada de uma execução real dos pacotes, com o PSP mock, a API em `http://localhost:4021` e o facilitator em `http://localhost:4020`. O BR Code é o do mock: um Pix válido de R$ 5,00, mas fictício. A rota da captura declarava `mimeType: "application/json"` e o mock foi criado sem prefixo de id. No [início rápido](https://p-x402.com/docs/inicio-rapido.md) a troca é a mesma, mas sem `mimeType` e com ids como `pix_char_mock_3b5a7ed5_0001`, porque o facilitator pronto põe um prefixo aleatório por processo.

**1. O cliente pede o recurso.**

```http
GET /relatorio HTTP/1.1
Host: localhost:4021
```

**2. A API cria uma cobrança no facilitator** (`POST /pix/charges`, veja [Endpoints](#endpoints-do-facilitator)) **e responde 402.** O mesmo objeto vai no corpo JSON e no header `PAYMENT-REQUIRED`:

```json
{
  "x402Version": 2,
  "error": "payment_required",
  "resource": {
    "url": "http://localhost:4021/relatorio",
    "description": "Relatório de vendas",
    "mimeType": "application/json"
  },
  "accepts": [
    {
      "scheme": "exact",
      "network": "pix:br",
      "amount": "500",
      "asset": "BRL",
      "payTo": "loja1",
      "maxTimeoutSeconds": 300,
      "extra": {
        "paymentFlow": "upfront",
        "assetTransferMethod": "pix-charge",
        "provider": "mock",
        "resourceUrl": "http://localhost:4021/relatorio",
        "chargeId": "pix_char_mock_0001",
        "brCode": "00020101021226450014br.gov.bcb.pix0123mock-pix_char_mock_000152040000530398654045.005802BR5911P-X402 MOCK6009SAO PAULO62220518pix_char_mock_0001630481E7",
        "expiresAt": "2026-11-30T17:22:02.264Z"
      }
    }
  ]
}
```

**3. O cliente paga o Pix** (o `brCode` é o "copia e cola") e repete a requisição com `PAYMENT-SIGNATURE`. Decodificado:

```json
{
  "x402Version": 2,
  "resource": {
    "url": "http://localhost:4021/relatorio",
    "description": "Relatório de vendas",
    "mimeType": "application/json"
  },
  "accepted": {
    "scheme": "exact",
    "network": "pix:br",
    "amount": "500",
    "asset": "BRL",
    "payTo": "loja1",
    "maxTimeoutSeconds": 300,
    "extra": {
      "paymentFlow": "upfront",
      "assetTransferMethod": "pix-charge",
      "provider": "mock",
      "resourceUrl": "http://localhost:4021/relatorio",
      "chargeId": "pix_char_mock_0001",
      "brCode": "00020101021226450014br.gov.bcb.pix0123mock-pix_char_mock_000152040000530398654045.005802BR5911P-X402 MOCK6009SAO PAULO62220518pix_char_mock_0001630481E7",
      "expiresAt": "2026-11-30T17:22:02.264Z"
    }
  },
  "payload": { "chargeId": "pix_char_mock_0001" }
}
```

`accepted` é a entrada de `accepts` copiada sem mudança. `payload.chargeId` é a prova: o Pix não tem assinatura portátil, então a prova é o id da cobrança que o facilitator criou e que o PSP confirma como paga.

**4. Se o PSP ainda não confirmou**, a resposta é `402` com a **mesma** cobrança, `Retry-After: 2` e, no `PAYMENT-RESPONSE`:

```json
{ "success": false, "errorReason": "settlement_pending", "transaction": "pix_char_mock_0001", "network": "pix:br" }
```

O `PAYMENT-REQUIRED` dessa resposta repete a cobrança com `"error": "settlement_pending"`. O cliente espera e repete o mesmo `PAYMENT-SIGNATURE`.

**5. Quando o PSP confirma**, a API chama `/verify`, roda o handler, chama `/settle` e responde `200` com o recurso. O header da troca acima, inteiro:

```http
HTTP/1.1 200 OK
PAYMENT-RESPONSE: eyJzdWNjZXNzIjp0cnVlLCJ0cmFuc2FjdGlvbiI6InBpeF9jaGFyX21vY2tfMDAwMSIsIm5ldHdvcmsiOiJwaXg6YnIiLCJhbW91bnQiOiI1MDAifQ==
```

Decodificado:

```json
{ "success": true, "transaction": "pix_char_mock_0001", "network": "pix:br", "amount": "500" }
```

**6. Reenviar o mesmo `PAYMENT-SIGNATURE`** dá `402` com corpo `{"error":"charge_already_consumed"}`, sem `PAYMENT-REQUIRED`, e:

```json
{ "success": false, "errorReason": "charge_already_consumed", "transaction": "pix_char_mock_0001", "network": "pix:br" }
```

---

## Campos

Os schemas estão em `packages/core/src/schemas.ts` (Zod v4). "Texto" quer dizer string JSON.

### `PaymentRequired` (header `PAYMENT-REQUIRED` e corpo do 402)

| Campo | Tipo | Regra |
|---|---|---|
| `x402Version` | número | sempre `2` |
| `error` | texto, opcional | `payment_required` num 402 novo, `settlement_pending` enquanto o PSP não confirma; no crédito, `credit_insufficient`, `credit_expired` ou `credit_not_found` |
| `resource` | `ResourceInfo` | o recurso pedido |
| `accepts` | lista de requisitos, pelo menos 1 | no fluxo por chamada, uma entrada `exact`; o cliente usa a primeira entrada Pix válida |
| `extensions` | objeto, opcional | não usado no fluxo por chamada |

### `ResourceInfo`

| Campo | Tipo | Regra |
|---|---|---|
| `url` | texto | URL absoluta `http` ou `https`, sem `#fragmento`, até 2048 caracteres |
| `description` | texto, opcional | até 500 caracteres (o SDK do vendedor limita a descrição da rota a 140) |
| `mimeType` | texto, opcional | até 200 caracteres |

### Requisitos de pagamento em `pix:br` (`PixPaymentRequirements`)

| Campo | Tipo | Regra |
|---|---|---|
| `scheme` | texto | `exact` |
| `network` | texto | `pix:br` |
| `amount` | texto | centavos, `^[1-9][0-9]{0,15}$`. O facilitator só cria cobranças entre o mínimo do PSP (100, R$ 1,00, no AbacatePay e no mock) e 100 000 (R$ 1.000,00) |
| `asset` | texto | `BRL` |
| `payTo` | texto | 1 a 128 caracteres. O `payTo` da loja no facilitator (por padrão, o id da loja) |
| `maxTimeoutSeconds` | inteiro positivo | a validade da cobrança em segundos; o facilitator exige o valor que ele mesmo usa |
| `extra.paymentFlow` | texto | `upfront` |
| `extra.assetTransferMethod` | texto | `pix-charge`; se faltar, vale `pix-charge` |
| `extra.provider` | texto | nome do PSP: `abacatepay` ou `mock` |
| `extra.resourceUrl` | texto | a URL que a cobrança paga, igual a `resource.url` |
| `extra.chargeId` | texto | id da cobrança no PSP, até 128 caracteres (`pix_char_…`) |
| `extra.brCode` | texto | o Pix "copia e cola" (EMV), até 1024 caracteres |
| `extra.brCodeBase64` | texto, opcional | imagem do QR. O facilitator nunca o envia, para o header não crescer |
| `extra.expiresAt` | texto | data ISO 8601 com fuso; a cobrança vence nesse instante se não for paga |

### `PaymentPayload` (header `PAYMENT-SIGNATURE`)

| Campo | Tipo | Regra |
|---|---|---|
| `x402Version` | número | `2` |
| `resource` | `ResourceInfo`, opcional | o cliente TypeScript copia o do 402 |
| `accepted` | requisitos | a entrada de `accepts` escolhida, sem mudança |
| `payload.chargeId` | texto | 1 a 128 caracteres; igual a `accepted.extra.chargeId` |
| `extensions` | objeto, opcional | não usado no fluxo por chamada |

### `SettlementResponse` (header `PAYMENT-RESPONSE`)

| Campo | Tipo | Regra |
|---|---|---|
| `success` | booleano | `true` só no `200` que entregou o recurso |
| `errorReason` | texto, opcional | um [código de erro](#códigos-de-erro) quando `success` é `false` |
| `transaction` | texto | o `chargeId`; `""` quando não há cobrança legível |
| `network` | texto | `pix:br` |
| `amount` | texto, opcional | centavos liquidados, no sucesso |
| `payer` | texto, opcional | existe no x402, mas o p-x402 nunca preenche (LGPD) |
| `extensions` | objeto, opcional | usado só pelo crédito pré-pago |

---

## Respostas da API paga

O que o SDK do vendedor em TypeScript (`packages/server`) responde. Os códigos do corpo são da [tabela de erros](#códigos-de-erro). O SDK Python (`px402.server`) responde igual, com duas diferenças: não tem a resposta `414`, e uma resposta 3xx do handler é liquidada e entregue em vez de virar `500`.

| Status | Quando | Headers | Corpo |
|---|---|---|---|
| `200` | pagamento válido, handler respondeu 2xx, settle aceito | `PAYMENT-RESPONSE` (sucesso) | o do handler |
| `402` | requisição sem `PAYMENT-SIGNATURE` | `PAYMENT-REQUIRED` | o mesmo `PaymentRequired` |
| `402` | pagamento ainda não confirmado (`settlement_pending`), ou outra requisição com a mesma cobrança está em andamento | `PAYMENT-REQUIRED` (mesma cobrança), `PAYMENT-RESPONSE`, `Retry-After` | `PaymentRequired` com `error: "settlement_pending"` |
| `402` | pagamento recusado (cobrança usada, vencida, de outro valor, em disputa…) | só `PAYMENT-RESPONSE` | `{"error": "<código>"}`. Nenhuma cobrança nova é oferecida: para pagar de novo, faça a requisição sem `PAYMENT-SIGNATURE` |
| `402` | `HEAD` ou `OPTIONS` numa rota paga | nenhum | `{"error": "method_not_payable"}`; nenhuma cobrança é criada. O framework pode responder `OPTIONS` antes (o Hono dá `404` numa rota só `GET`) |
| `400` | `PAYMENT-SIGNATURE` ilegível (`invalid_header`) ou não é um pagamento Pix do p-x402 (`invalid_payload`) | `PAYMENT-RESPONSE` | `{"error": "<código>"}` |
| `414` | a URL pedida não cabe num `ResourceInfo` (mais de 2048 caracteres, por exemplo) | nenhum | `{"error": "invalid_request"}` |
| `429` | limite de cobranças por IP (10 por minuto por padrão) ou por loja no facilitator (60 por minuto) | `Retry-After` | `{"error": "rate_limited"}` |
| `500` | o facilitator recusou o token da loja | nenhum | `{"error": "unauthorized"}` |
| `500` | o facilitator recusou o pedido de cobrança (valor fora dos limites, por exemplo) | nenhum | `{"error": "invalid_request"}` |
| `500` | o handler pago respondeu 3xx (não é liquidado e o `Location` não sai) | nenhum | `{"error": "unexpected_error"}` |
| `502` | o facilitator não respondeu ou respondeu algo inutilizável | `PAYMENT-RESPONSE` quando já havia um pagamento | `{"error": "facilitator_error"}` |
| 4xx/5xx do handler | o handler falhou depois de um pagamento válido | os do handler | o do handler. Nada é liquidado: o mesmo `PAYMENT-SIGNATURE` funciona de novo |

---

## Endpoints do facilitator

Código: `apps/facilitator/src/app.ts`. Todos os corpos são JSON. Corpos acima de 64 KB recebem `413 {"error":"invalid_request","message":"body too large"}`.

**Autenticação.** As rotas marcadas com "token" exigem `Authorization: Bearer <token da loja>`. Sem token válido: `401 {"error":"unauthorized"}`. O token é comparado em tempo constante com o de cada loja configurada.

| Rota | Auth | Para quê |
|---|---|---|
| `GET /supported` | não | o que o facilitator aceita |
| `POST /pix/charges` | token | cria uma cobrança Pix para um recurso |
| `POST /verify` | token | confere um pagamento sem gravar nada |
| `POST /settle` | token | confere de novo e marca a cobrança como consumida |
| `POST /webhooks/pix` | segredo do webhook | avisos do PSP. Com o AbacatePay, só existe com `ABACATEPAY_WEBHOOK_SECRET` (senão `404`); com o mock, existe sempre e recusa entregas sem o segredo do mock |
| `POST /dev/charges/:id/simulate-payment` | token | marca a cobrança como paga no modo de teste; só existe com `PX402_DEV_SIMULATE=1` e um PSP que simula (senão `404`); só o vendedor dono da cobrança |
| `POST /credit/settle`, `POST /credit/reverse`, `GET /credit/:creditId` | token | crédito pré-pago, só com `PX402_CREDIT=1`; veja [`prepaid-credit.md`](https://p-x402.com/docs/prepaid-credit.md) |

### `GET /supported`

```json
{"kinds":[{"x402Version":2,"scheme":"exact","network":"pix:br","extra":{"paymentFlow":"upfront","assetTransferMethod":"pix-charge","provider":"mock"}}],"extensions":[],"signers":{}}
```

Com crédito ligado, `kinds` ganha `{"x402Version":2,"scheme":"credit","network":"pix:br","extra":{"paymentFlow":"upfront","proofWindowSeconds":60}}`.

### `POST /pix/charges`

Requisição (o SDK do vendedor monta):

```json
{ "resource": { "url": "http://localhost:4021/relatorio", "description": "Relatório de vendas", "mimeType": "application/json" }, "amount": "500", "description": "Relatório de vendas" }
```

`description` é opcional, até 140 caracteres; sem ela, vale `resource.description`. Ela vai para o PSP como descrição da cobrança.

| Status | Corpo |
|---|---|
| `200` | `{"paymentRequirements": <requisitos Pix>}`, com `payTo` e validade definidos pelo facilitator |
| `400` | `{"error":"invalid_request","message":…}`: JSON inválido, schema, ou valor fora de [mínimo do PSP, 100 000] |
| `429` | `{"error":"rate_limited"}` com `Retry-After`: mais de 60 cobranças por minuto para essa loja |
| `502` | `{"error":"psp_error"}`: o PSP falhou ou devolveu uma cobrança inutilizável |
| `500` | `{"error":"unexpected_error"}`: a cobrança foi criada no PSP mas não pôde ser gravada |

O facilitator grava a cobrança com a loja, o `payTo`, o valor, a URL do recurso, o PSP, o BR Code e o vencimento. É contra esse registro que `/verify` e `/settle` conferem.

### `POST /verify` e `POST /settle`

Mesmo corpo nos dois:

```json
{ "x402Version": 2, "paymentPayload": <PaymentPayload do cliente>, "paymentRequirements": <requisitos que o vendedor exige agora> }
```

O SDK do vendedor monta `paymentRequirements` com o valor da rota e a URL do pedido, e copia do `accepted` do cliente só os campos que mudam por cobrança (`payTo`, `provider`, `maxTimeoutSeconds`, `chargeId`, `brCode`, `expiresAt`); o facilitator confere todos contra o registro.

`/verify` responde `200 {"isValid":true}` ou `{"isValid":false,"invalidReason":"<código>"}`. Não grava nada, nem o horário do pagamento.

`/settle` responde:

```json
{ "success": true, "transaction": "pix_char_mock_0001", "network": "pix:br", "amount": "500" }
```

ou `{"success":false,"errorReason":"<código>","transaction":"<chargeId>","network":"pix:br"}`.

- Recusas são `200`. Só um envelope ilegível (sem `x402Version`, `paymentPayload` ou `paymentRequirements`) dá `400` com `invalid_payload`.
- `/settle` aceita o header opcional `Idempotency-Key` (`^[A-Za-z0-9_-]{1,128}$`; fora disso, `400` com `{"success":false,"errorReason":"invalid_request","transaction":"","network":"pix:br"}`). Repetir o settle que consumiu a cobrança, com a mesma chave, devolve o mesmo sucesso. Com outra chave, `charge_already_consumed`.

As verificações, na ordem em que rodam (`apps/facilitator/src/checks.ts`); a primeira que falha responde:

1. `x402Version` é 2 no corpo e no `paymentPayload` (`invalid_x402_version`).
2. O corpo tem o formato x402 (`invalid_payload`, status 400).
3. Os dois lados são `exact` em `pix:br` (`unsupported_scheme`, `unsupported_network`) e seguem o perfil Pix (`invalid_payment_requirements`).
4. `payload.chargeId` e `accepted.extra.chargeId` são o `chargeId` exigido (`requirements_mismatch`).
5. `accepted` e os requisitos batem campo a campo: valor (`amount_mismatch`), `payTo` (`pay_to_mismatch`), `scheme`, `network`, `asset`, `maxTimeoutSeconds` (`requirements_mismatch`), `extra.resourceUrl` (`resource_mismatch`) e as demais chaves de `extra`, exceto `chargeId`, `brCode`, `brCodeBase64` e `expiresAt`. O PSP tem de ser o do facilitator.
6. A cobrança existe no banco (`charge_not_found`), é da loja do token (`merchant_mismatch`) e o valor, o `payTo`, a URL, o BR Code, o vencimento e a validade batem com o registro.
7. Não foi consumida (`charge_already_consumed`), estornada (`charge_refunded`) nem contestada (`charge_disputed`).
8. Não passou de 24 h depois do vencimento (`charge_expired`, sem consultar o PSP).
9. O PSP, consultado na hora, diz `PAID` (veja [Regras do fluxo](#regras-do-fluxo)).

No `/settle`, se tudo passa, a cobrança é marcada como consumida numa escrita atômica (`UPDATE … WHERE consumed_at IS NULL`). Se duas liquidações chegam juntas, só uma ganha.

### `POST /webhooks/pix`

Recebe os eventos do AbacatePay (`transparent.completed`, `transparent.disputed`, `transparent.refunded`). Conferências e configuração estão em [Operar um facilitator](https://p-x402.com/docs/facilitator.md). Respostas:

| Status | Corpo | Quando |
|---|---|---|
| `200` | `{"ok":true,"applied":true}` | evento de uma cobrança conhecida; o facilitator consultou o PSP e gravou o estado |
| `200` | `{"ok":true,"duplicate":true}` | o `id` do evento já foi processado |
| `200` | `{"ok":true,"ignored":true}` | evento sem cobrança, ou de uma cobrança desconhecida |
| `401` | `{"error":"invalid_webhook_secret"}` | segredo errado |
| `400` | `{"error":"invalid_webhook_payload"}` | assinatura errada, corpo grande demais ou ilegível |
| `503` | `{"error":"webhook_retry"}` | falhou ao consultar o PSP; o evento não fica gravado, para a nova entrega ser processada |

### `POST /dev/charges/:id/simulate-payment`

Só para desenvolvimento. Pede o token do vendedor, como `/pix/charges`. Responde `200 {"ok":true,"chargeId":"…"}`, `401 {"error":"unauthorized"}` sem token válido, `404` se a rota estiver desligada ou a cobrança não existir ou for de outro vendedor, `502 {"error":"psp_error"}` se o PSP falhar. Com ela ligada, **quem tem o token do vendedor** marca as cobranças dele como pagas.

---

## Códigos de erro

A lista é API pública: um código nunca é renomeado nem reaproveitado (`packages/core/src/errors.ts`). A fonte de verdade, com o texto em inglês de cada um, é [`spec/test-vectors/error-codes.json`](https://github.com/IagoDantas/p-x402/blob/main/spec/test-vectors/error-codes.json); o SDK Python tem a mesma lista em `sdks/python/src/px402/errors.py`.

Onde aparecem: `errorReason` no `PAYMENT-RESPONSE`; `invalidReason` e `errorReason` nas respostas do facilitator; `error` nos corpos JSON de erro; e `code` do `Px402Error` que o SDK cliente lança. Os códigos do grupo "cliente" nunca vão pela rede. Um cliente que recebe um código que não conhece o trata como `payment_rejected`.

"Pagou?" diz se o cliente já pode ter pago quando recebe o código. Se pagou, guarde o `PAYMENT-SIGNATURE`: com ele dá para retomar sem pagar de novo.

### Protocolo e entrada

| Código | Significa | O que o cliente faz |
|---|---|---|
| `invalid_header` | um header de pagamento não é base64 de JSON UTF-8, ou não segue o schema | corrigir a codificação; não repetir igual |
| `invalid_payload` | o corpo ou o `PAYMENT-SIGNATURE` é legível, mas não é um pagamento Pix do p-x402 | montar o payload como em [Campos](#campos) |
| `invalid_payment_requirements` | os requisitos são x402 mas quebram o perfil Pix. No cliente: o BR Code não passou na conferência (o `reason` diz qual) | não pagar; avisar quem opera a API |
| `invalid_x402_version` | `x402Version` não é 2 | usar 2 |
| `unsupported_scheme` | `scheme` não é `exact` | usar `exact` (ou `credit` numa rota de crédito) |
| `unsupported_network` | `network` não é `pix:br` | usar `pix:br` |
| `invalid_request` | pedido malformado ao facilitator ou à rota paga | corrigir o pedido |
| `method_not_payable` | `HEAD` e `OPTIONS` nunca criam nem liquidam cobrança | usar `GET`, `POST` etc. |

### Verify e settle

| Código | Significa | Pagou? | O que o cliente faz |
|---|---|---|---|
| `charge_not_found` | o facilitator não tem cobrança com esse `chargeId` | talvez | conferir se mandou o `PAYMENT-SIGNATURE` à API certa |
| `merchant_mismatch` | a cobrança é de outra loja | talvez | idem |
| `amount_mismatch` | o valor aceito difere do exigido ou do registro | talvez | pedir o recurso de novo, sem `PAYMENT-SIGNATURE`, e pagar a cobrança nova |
| `pay_to_mismatch` | o recebedor difere do exigido ou do registro | talvez | idem |
| `resource_mismatch` | a URL paga difere da pedida ou do registro (pagou o recurso de R$ 1 e pediu o de R$ 50) | talvez | mandar o `PAYMENT-SIGNATURE` só na URL que ele pagou |
| `requirements_mismatch` | outro campo difere (scheme, network, asset, validade, chave de `extra`, `chargeId`) | talvez | mandar `accepted` sem mudança |
| `settlement_pending` | o Pix ainda não foi confirmado | sim | esperar `Retry-After` e repetir o mesmo `PAYMENT-SIGNATURE` |
| `charge_expired` | venceu sem pagamento, ou foi paga há mais de 24 h | depende | pedir de novo sem `PAYMENT-SIGNATURE` |
| `charge_failed` | o PSP diz que a cobrança foi cancelada ou falhou | não | pedir de novo |
| `charge_disputed` | o pagamento está em disputa (MED) | sim | nada a fazer pelo protocolo |
| `charge_refunded` | o pagamento foi estornado | sim, e voltou | pedir de novo e pagar |
| `charge_already_consumed` | a cobrança paga já liberou uma requisição | sim | pedir de novo e pagar; cada Pix libera uma requisição |

### Infraestrutura

| Código | Significa | O que o cliente faz |
|---|---|---|
| `unauthorized` | o token da loja que chegou ao facilitator falta ou está errado | problema do vendedor; a API responde 500 |
| `rate_limited` | cobranças demais para esse IP ou loja | esperar `Retry-After` |
| `psp_error` | o PSP falhou ou respondeu algo inutilizável | tentar mais tarde |
| `facilitator_error` | a API não conseguiu uma resposta útil do facilitator | tentar mais tarde; se já pagou, repetir com o mesmo `PAYMENT-SIGNATURE` |
| `unexpected_error` | erro interno sem código mais específico | tentar mais tarde |

### Webhook (entre o PSP e o facilitator)

| Código | Significa |
|---|---|
| `invalid_webhook_secret` | segredo ou assinatura do webhook errados |
| `invalid_webhook_payload` | corpo do webhook ilegível |
| `webhook_retry` | o webhook era válido mas não pôde ser processado agora; o PSP deve reenviar |

### Cliente (lançados pelo SDK, nunca pela rede)

No Python as chaves de `details` usam snake_case: `payment_signature`, `error_reason`. Nos dois SDKs, o `PAYMENT-SIGNATURE` vem em `details` em qualquer erro depois do pagamento, não só em `payer_failed`.

| Código | Significa | O que fazer |
|---|---|---|
| `policy_exceeded` | a política de gasto ou uma conferência de segurança recusou pagar; `details.reason` diz qual (`max_per_request`, `max_total`, `origin_not_allowed`, `resource_origin_mismatch`, `redirected`; no crédito, `max_deposit`, `max_credit_per_call`, `resource_url_mismatch`) | nada foi pago; ajustar a política se o valor for esperado |
| `no_supported_requirements` | o 402 não oferece nenhuma opção Pix válida | nada foi pago |
| `payment_timeout` | o cliente desistiu de esperar a confirmação | pagou: repetir depois com `details.paymentSignature` |
| `payer_failed` | o pagador lançou exceção | talvez tenha pago: `details.paymentSignature` permite retomar |
| `payment_rejected` | a API recusou com um motivo que não é um código do p-x402 | ler `details.errorReason` |

### Crédito pré-pago

`credit_not_found`, `credit_insufficient`, `credit_frozen`, `credit_expired`, `credit_proof_invalid`, `credit_proof_expired`, `credit_proof_replayed`. Significado e tratamento em [`prepaid-credit.md`](https://p-x402.com/docs/prepaid-credit.md).

---

## Regras do fluxo

### Verify, handler, settle

A API paga faz, nesta ordem:

1. `/verify`: todas as verificações, sem gravar nada.
2. O handler da rota.
3. `/settle`, só se o handler respondeu 2xx.

Consequências:

- **Handler falhou (4xx, 5xx ou exceção):** nada é liquidado. A cobrança continua paga e não usada, e o mesmo `PAYMENT-SIGNATURE` funciona de novo.
- **Handler respondeu 3xx:** não é liquidado, e a API responde `500 unexpected_error` sem o `Location`. Senão o redirecionamento entregaria o recurso de graça, uma vez atrás da outra. Rotas pagas entregam com 2xx.
- **Resposta em streaming:** o settle acontece quando o handler devolve a `Response`. Um corpo que falha depois disso já foi liquidado.
- **Settle sem resposta:** a API repete o `/settle` até 2 vezes (erro de rede, timeout ou 5xx) com a mesma `Idempotency-Key`, e o facilitator devolve o mesmo sucesso. Cada chamada ao facilitator tem 15 s de timeout por padrão.

### `settlement_pending`

O facilitator só aceita um pagamento quando o PSP, consultado na hora, responde `PAID`. O webhook só acelera. Respostas do PSP:

| Estado no PSP | Resultado |
|---|---|
| `PAID` | válido, se dentro do prazo de 24 h |
| `PENDING` ou desconhecido, antes do vencimento | `settlement_pending` |
| `PENDING` ou desconhecido, depois do vencimento | `charge_expired` |
| `EXPIRED` | `charge_expired` |
| `CANCELLED`, `FAILED` | `charge_failed` |
| `UNDER_DISPUTE` | `charge_disputed` |
| `REFUNDED` | `charge_refunded` |
| erro ao consultar | `settlement_pending` (um erro nunca conta como pago) |

No AbacatePay, só o status `PAID` conta como pago (`packages/psp/src/abacatepay.ts`).

A API também responde `settlement_pending` quando outra requisição com a mesma cobrança está entre o `/verify` e o settle: uma trava por cobrança faz o handler rodar uma vez só. A trava vale por processo; com várias instâncias da API, use roteamento fixo por cobrança ou handlers que podem rodar duas vezes.

O `/verify` reaproveita por até 1 s uma resposta "não pago" do PSP, para não consultar o PSP a cada repetição.

### Replay

Cada cobrança libera uma requisição. A marcação de consumo é atômica. Um segundo uso recebe `charge_already_consumed`. A exceção é o próprio vendedor repetindo o settle com a mesma `Idempotency-Key`, que recebe o mesmo sucesso, porque a primeira resposta pode ter se perdido.

### Validade

- Uma cobrança vence em `maxTimeoutSeconds` (300 s por padrão; o facilitator aceita de 1 a 3600 em `PX402_CHARGE_TTL_SECONDS`, e nunca menos que o mínimo do PSP, 300 no AbacatePay e no mock).
- Não paga até o vencimento: `charge_expired`. Uma requisição nova gera outra cobrança.
- Paga: pode ser usada até 24 h depois do pagamento, mesmo depois do vencimento. O prazo conta do menor entre o horário de pagamento informado pelo PSP, o horário em que o facilitator viu o pagamento e o vencimento.
- Passadas 24 h do vencimento, o facilitator recusa sem consultar o PSP, para que um `PAYMENT-SIGNATURE` antigo não o faça chamar o PSP.

### Disputa (MED) e estorno

- O facilitator grava "contestada" ou "estornada" quando o PSP diz `UNDER_DISPUTE` ou `REFUNDED`, seja numa consulta, seja depois de um webhook (sempre confirmado com uma consulta nova ao PSP). As marcas nunca são apagadas.
- Uma cobrança contestada ou estornada nunca é consumida: `/settle` responde `charge_disputed` ou `charge_refunded`, mesmo se a marca chegar durante o settle.
- Uma cobrança já consumida que depois é contestada não muda nada: o recurso já foi entregue. O protocolo não devolve dinheiro; estorno é feito no PSP.
- O pagador não é bloqueado.

### Limites de taxa

| Onde | Padrão | Configuração |
|---|---|---|
| SDK do vendedor, cobranças por IP do cliente | 10 por minuto (IPv6 contado por /64) | `ipRateLimit` |
| Facilitator, cobranças por loja | 60 por minuto | `merchantRateLimit` em `createFacilitator` |

Os dois ficam em memória, por processo. Acima deles, `429` com `Retry-After` e nenhuma cobrança criada.

---

## O que o cliente confere antes de pagar

O `wrapFetch` (`packages/client/src/wrap-fetch.ts`) e o cliente Python fazem estas conferências, nesta ordem, antes de chamar o pagador. Qualquer falha lança erro e nada é pago:

1. O 402 não veio de um redirecionamento (`policy_exceeded`, `redirected`).
2. Existe uma entrada Pix válida em `accepts` (`no_supported_requirements`).
3. `extra.resourceUrl` é igual a `resource.url` e tem a origem da requisição (`policy_exceeded`, `resource_origin_mismatch`).
4. A origem está em `allowedOrigins`, se definido (`policy_exceeded`, `origin_not_allowed`).
5. O BR Code é válido, não é ambíguo e pede exatamente `amount` (`invalid_payment_requirements`). Um BR Code dinâmico (com URL de location) é recusado, a não ser que o pagador declare `checksDynamicAmount: true`. O `simulatePayer` pula esta conferência porque nunca paga o BR Code.
6. `amount` cabe em `maxPerRequest` (padrão 1000, R$ 10,00) e `spent + amount` cabe em `maxTotal` (padrão 5000, R$ 50,00) (`policy_exceeded`).

O valor conta como gasto assim que o pagador é chamado. Depois de pagar:

- o cliente repete com `PAYMENT-SIGNATURE` e espera `max(Retry-After, backoff)` a cada `settlement_pending` (backoff de 0,5 s, dobrando até 5 s);
- nunca segue um redirecionamento com o `PAYMENT-SIGNATURE`;
- outra recusa lança o código recebido;
- qualquer resposta que não seja 402 (inclusive 5xx) volta para quem chamou.

**Diferenças do Python.** O cliente Python não recusa BR Code dinâmico (o item 5 confere só a validade e o valor da tag 54).

**Quanto tempo espera.** O TypeScript espera até 10 minutos a partir do primeiro envio pago (`retry.maxWaitMs`), mesmo depois do `expiresAt`, porque uma cobrança paga vale por 24 h. O Python para no `expiresAt` da cobrança e lança `payment_timeout`.

**Retomar.** Mande a mesma requisição com o header `PAYMENT-SIGNATURE` já preenchido (o do `onPayment`, ou o `details.paymentSignature` de um erro). O cliente não paga de novo; só repete.
