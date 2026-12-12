# Operar um facilitator

> **p-x402** é a implementação open source do protocolo x402 v2 com Pix: APIs cobram em reais por chamada e agentes de IA pagam com Pix, sem cadastro nem chave de API. SDKs em TypeScript e Python. Comece pelo [início rápido](https://p-x402.com/docs/inicio-rapido/).

O facilitator é o único serviço que tem a chave do PSP. Ele cria as cobranças Pix, confere os pagamentos, impede que um pagamento seja usado duas vezes e recebe os webhooks. No p-x402 quem vende roda o próprio facilitator, com a própria conta no PSP: o Pix cai direto na conta dele.

Endpoints e respostas estão na [referência do protocolo](https://p-x402.com/docs/protocolo.md). Como subir um para testar está no [início rápido](https://p-x402.com/docs/inicio-rapido.md).

## Duas formas de rodar

**O app pronto** (`apps/facilitator/src/index.ts`), configurado por variáveis de ambiente. Atende **uma** loja. Usa `Bun.serve` e, com `PX402_DB_PATH`, `bun:sqlite`, então precisa do Bun.

```bash
PX402_PROVIDER=mock PX402_MERCHANT_TOKEN=tok-local PX402_DEV_SIMULATE=1 PX402_DB_PATH= bun apps/facilitator/src/index.ts
```

Saída esperada: avisos sobre memória e simulação, e `p-x402 facilitator (mock) on http://localhost:4020`. `bun run dev:facilitator` roda o mesmo arquivo com `--watch`.

O Bun lê sozinho um `.env` na raiz do repositório. Variáveis passadas na linha de comando valem mais que o `.env`; `PX402_DB_PATH=` vazio desliga um caminho que esteja no `.env`.

**Como biblioteca** (`createFacilitator` de `apps/facilitator/src/app.ts`), que devolve um app Hono. Aceita várias lojas e opções que o app pronto não expõe:

```ts
import { createFacilitator } from "@p-x402/facilitator"
import { bunSqliteStore } from "@p-x402/facilitator/stores/bun-sqlite"
import { createAbacatePayProvider } from "@p-x402/psp"

const app = createFacilitator({
  provider: createAbacatePayProvider({
    apiKey: process.env.ABACATEPAY_API_KEY ?? "",
    webhookSecret: process.env.ABACATEPAY_WEBHOOK_SECRET,
  }),
  store: bunSqliteStore("p-x402.sqlite"),
  merchants: [{ id: "loja1", token: process.env.PX402_MERCHANT_TOKEN ?? "", payTo: "loja1" }],
})

Bun.serve({ port: 4020, fetch: app.fetch })
```

`@p-x402/facilitator` é um pacote do workspace (privado, não publicado no npm). Fora deste repositório, copie `apps/facilitator`.

## Variáveis de ambiente do app pronto

Lidas em `apps/facilitator/src/config.ts`. Um valor inválido faz o processo sair com `facilitator: <motivo>`; a mensagem nunca contém segredo. `PORT` é a exceção: não é conferida.

| Variável | Padrão | Para quê |
|---|---|---|
| `PX402_MERCHANT_TOKEN` | obrigatório | token que a API paga manda em `Authorization: Bearer`. Segredo. Use um valor longo e aleatório (`openssl rand -hex 32`). O placeholder do `.env.example` é recusado; com `PX402_REAL_MONEY=1`, um token com menos de 16 caracteres também; fora disso um token curto só gera um aviso |
| `PX402_MERCHANT_ID` | `loja1` | id da loja; vai nos metadados da cobrança no PSP |
| `PX402_PAY_TO` | o id da loja | valor de `payTo` nos requisitos |
| `PX402_PROVIDER` | `mock` | `mock` (PSP em memória) ou `abacatepay` |
| `ABACATEPAY_API_KEY` | | chave da API do AbacatePay; obrigatória com `abacatepay`. Segredo. Uma chave que não começa com `abc_dev_` gera um aviso |
| `ABACATEPAY_WEBHOOK_SECRET` | | segredo do webhook. Sem ele, `/webhooks/pix` responde `404` e o pagamento é confirmado só por consulta. Segredo |
| `PX402_DB_PATH` | memória | arquivo SQLite. Sem ele, tudo some quando o processo para |
| `PX402_CHARGE_TTL_SECONDS` | 300 | validade de cada cobrança, de 1 a 3600; nunca fica abaixo do mínimo do PSP (300) |
| `PX402_DEV_SIMULATE` | desligado | `1` liga `POST /dev/charges/:id/simulate-payment`, que pede o token do vendedor. **Quem tem o token** pode então marcar as cobranças dele como pagas. Só em desenvolvimento |
| `PX402_CREDIT` | `0` | `1` liga o crédito pré-pago (`/credit/*`); veja [`prepaid-credit.md`](https://p-x402.com/docs/prepaid-credit.md) |
| `PX402_REAL_MONEY` | `0` | `1` é o modo de dinheiro real, com travas; veja [Dinheiro real](#dinheiro-real) |
| `PORT` | 4020 | porta HTTP |

## Opções de `createFacilitator`

Em `FacilitatorOptions` (`apps/facilitator/src/app.ts`):

| Opção | Padrão | Para quê |
|---|---|---|
| `provider` | obrigatório | um `PixProvider` |
| `store` | obrigatório | um `ChargeStore` (e `CreditLedger`, para crédito) |
| `merchants` | obrigatório | `[{ id, token, payTo }]`; ids e tokens únicos e não vazios |
| `chargeTtlSeconds` | 300 | validade das cobranças, elevada ao mínimo do PSP |
| `paidGraceSeconds` | 86400 | quanto tempo uma cobrança paga continua utilizável |
| `merchantRateLimit` | 60 por 60 s | cobranças por loja |
| `maxAmount` | 100000 | maior cobrança, em centavos (R$ 1.000,00) |
| `devSimulate` | `false` | a rota de simulação de pagamento |
| `pspCacheMs` | 1000 | por quanto tempo o `/verify` reaproveita uma resposta "não pago" do PSP |
| `credit` | desligado | `{}` liga o crédito pré-pago |
| `now` | `Date.now` | relógio (os testes usam um falso) |

## Stores

| Store | Import | Quando usar |
|---|---|---|
| `memoryStore()` | `@p-x402/facilitator/stores/memory` | testes e demos. Perde tudo ao reiniciar |
| `bunSqliteStore(path)` | `@p-x402/facilitator/stores/bun-sqlite` | um processo só, com arquivo em disco. Usa WAL e `busy_timeout` de 5 s |

Os dois implementam `ChargeStore` e `CreditLedger` (`apps/facilitator/src/store.ts`). Outro banco entra implementando essas interfaces. Não existe teste de contrato exportado para isso; os testes de `apps/facilitator/test/store.test.ts` são o modelo.

**Uma instância só.** O SQLite é um arquivo local, e o limite por loja fica em memória. Não rode dois facilitators sobre o mesmo arquivo.

## AbacatePay

O adapter (`packages/psp/src/abacatepay.ts`) usa a API v2 em `https://api.abacatepay.com/v2`:

| Ação | Chamada |
|---|---|
| criar cobrança | `POST /transparents/create` com `method: "PIX"` |
| consultar | `GET /transparents/check?id=…` |
| simular pagamento (modo de teste) | `POST /transparents/simulate-payment?id=…` |

Cada chamada tem 5 s de timeout, nunca segue redirecionamento (a chave iria junto) e nunca põe a chave numa mensagem de erro. Só o status `PAID` conta como pago.

**Modo de teste (chave `abc_dev_…`).** Testado pelo time: criar, consultar e simular pagamento funcionam, e a demo pública roda assim. Dois detalhes:

- o status leva alguns segundos para virar `PAID` depois do `simulate-payment`, então o cliente vê um ou dois `settlement_pending`;
- o BR Code devolvido não é um Pix válido (o CRC está errado). Um pagador que paga o BR Code o recusa; o `simulatePayer` não confere porque nunca o paga.

Para subir com o AbacatePay em modo de teste sem gravar a chave em arquivo (zsh):

```bash
read -rs "ABACATEPAY_API_KEY?Chave de teste do AbacatePay: " && export ABACATEPAY_API_KEY && echo
```

```bash
PX402_PROVIDER=abacatepay PX402_DEV_SIMULATE=1 PX402_MERCHANT_TOKEN=tok-local PX402_DB_PATH=./p-x402.sqlite bun apps/facilitator/src/index.ts
```

Esse caminho não foi refeito nesta revisão da documentação.

## Webhook do AbacatePay

O webhook não é obrigatório: o facilitator consulta o PSP a cada `/verify` e `/settle`, e essa resposta é a verdade. O webhook faz a confirmação chegar antes e avisa de disputas e estornos.

Para ligar:

1. Crie um segredo com pelo menos 32 caracteres. Quem escolhe é você; o AbacatePay só o repete em cada entrega:

   ```bash
   openssl rand -hex 32
   ```

2. Suba o facilitator com `ABACATEPAY_WEBHOOK_SECRET=<segredo>`.
3. Exponha o facilitator na internet. Para testar, um túnel rápido do cloudflared serve (`cloudflared tunnel --url http://localhost:4020`), mas a URL muda a cada reinício.
4. Cadastre o webhook no painel do AbacatePay (Integração → Webhooks → Criar, versão v2) com o endereço `https://<seu-host>/webhooks/pix`, o mesmo segredo e os eventos `transparent.completed`, `transparent.disputed` e `transparent.refunded`. Pela API:

   ```bash
   curl -s -X POST https://api.abacatepay.com/v2/webhooks/create -H "authorization: Bearer $ABACATEPAY_API_KEY" -H "content-type: application/json" -d '{"name":"p-x402","endpoint":"https://<seu-host>/webhooks/pix","secret":"<segredo>","events":["transparent.completed","transparent.disputed","transparent.refunded"]}'
   ```

5. Pague uma cobrança com `simulate-payment`. Em um ou dois segundos o facilitator responde `{"ok":true,"applied":true}` ao AbacatePay.

Webhooks não podem ser editados no AbacatePay. Para mudar o endereço, crie outro e apague o antigo (`POST /v2/webhooks/delete`).

O que o facilitator confere em cada entrega (`packages/psp/src/webhook.ts`):

- o `X-Webhook-Secret`, comparado em tempo constante, que prova a origem;
- o `X-Webhook-Signature` (HMAC-SHA256 do corpo com a chave pública fixa do AbacatePay), que prova que o corpo não mudou;
- o tamanho do corpo, até 64 KB;
- o `id` do evento, para descartar repetições (guardado por 7 dias).

Depois disso ele **consulta o PSP** e grava o que o PSP diz. O conteúdo do evento nunca decide sozinho.

Este caminho foi testado pelo time no sandbox com um túnel do cloudflared (veja [`guia-mvp.md`](https://github.com/IagoDantas/p-x402/blob/main/docs/guia-mvp.md#54-webhook-precisa)); não foi refeito nesta revisão. Disputas não têm simulação no modo de teste, então `transparent.disputed` só foi exercitado contra o mock.

## Limites

| Limite | Valor | Onde mudar |
|---|---|---|
| Valor por cobrança | de 100 (mínimo do PSP) a 100 000 centavos | `maxAmount` (o mínimo vem do PSP) |
| Cobranças por loja | 60 por minuto | `merchantRateLimit` |
| Validade da cobrança | 300 s | `PX402_CHARGE_TTL_SECONDS` ou `chargeTtlSeconds` |
| Uso de uma cobrança paga | 24 h | `paidGraceSeconds` |
| Corpo das requisições | 64 KB | fixo |
| Lojas no app pronto | 1 | use `createFacilitator` para mais |
| Instâncias | 1 por arquivo SQLite | |

Taxas do AbacatePay, segundo a documentação deles: R$ 0,80 por Pix recebido, cobrança mínima de R$ 1,00. Por isso o fluxo por chamada serve para valores de alguns reais; abaixo disso, use o [crédito pré-pago](https://p-x402.com/docs/prepaid-credit.md).

## Dados pessoais

O p-x402 não guarda dado de quem paga.

**O que o facilitator grava:**

| Tabela | Campos | Por quanto tempo |
|---|---|---|
| `charges` | id da cobrança, loja, `payTo`, valor, URL do recurso, descrição, PSP, BR Code, vencimento, horários de criação, pagamento, disputa, estorno e consumo, `Idempotency-Key` do settle | uma cobrança nunca paga, consumida, contestada, estornada nem creditada é apagada 7 dias depois de criada e vencida; as outras ficam |
| `webhook_events` | id do evento e horário | 7 dias |
| `credits` (crédito) | id do crédito, loja, chave pública Ed25519 do cliente, horário | sem limpeza automática |
| `credit_entries` (crédito) | lançamentos: tipo, valor, cobrança ou nonce, saldo depois, horário | sem limpeza; só aceita inserção |
| `credit_nonces` (crédito) | nonce, horário da prova, resultado | janela da prova mais 5 minutos |

**O que vai para o PSP:** valor, validade, a descrição da rota, um id aleatório (`externalId`) e o id da loja nos metadados.

**O que é descartado:** o AbacatePay devolve nome e CPF mascarado de quem pagou nas respostas e nos webhooks. O parser lê só os campos que usa, então esses dados nunca saem dele. Há testes para isso em `packages/psp/test/abacatepay.test.ts`. O campo `payer` do recibo x402 nunca é preenchido.

**IPs:** o facilitator não vê o IP do comprador. O SDK do vendedor usa o IP só como chave do limite de taxa, em memória.

**Logs:** erros saem no console com o id da cobrança e o código do erro. A chave do PSP não aparece em erro nenhum.

## Dinheiro real

`PX402_REAL_MONEY=1` liga um modo com travas para um teste com Pix de verdade. O facilitator se recusa a subir sem `PX402_PROVIDER=abacatepay`, sem uma chave `abc_prod_…`, sem `PX402_DB_PATH`, ou com `PX402_DEV_SIMULATE`; e nesse modo o provider não tem simulação. O passo a passo está em [`real-pix-test.md`](https://github.com/IagoDantas/p-x402/blob/main/docs/real-pix-test.md).

**Nunca foi executado com dinheiro real.** As travas têm testes (`apps/facilitator/test/config.test.ts`), mas nenhum Pix de verdade passou pelo p-x402.

## Antes de expor um facilitator

Checklist de produção. Cada linha diz o que mudar e o que a trava faz.

| Variável | Para produção | O que a trava faz |
|---|---|---|
| `PX402_MERCHANT_TOKEN` | longo e aleatório (`openssl rand -hex 32`), fora do repositório | o facilitator não sobe com o placeholder do `.env.example`; com `PX402_REAL_MONEY=1` também recusa token com menos de 16 caracteres; fora disso um token curto só gera aviso (`apps/facilitator/src/config.ts`) |
| `PX402_DEV_SIMULATE` | `0` ou ausente (o padrão, e o valor do `.env.example`) | com `1`, liga `POST /dev/charges/:id/simulate-payment`, que ainda exige o token da loja e só marca cobranças dessa loja |
| `PX402_REAL_MONEY` | `1` só para o teste guardado em [`real-pix-test.md`](https://github.com/IagoDantas/p-x402/blob/main/docs/real-pix-test.md) | recusa subir com o PSP mock, com `PX402_DEV_SIMULATE`, com chave que não seja `abc_prod_…`, sem `PX402_DB_PATH` ou com token curto, e tira a simulação do provider. **Sem essa variável, uma chave de produção só gera um aviso**: o facilitator sobe sem essas travas |
| `ABACATEPAY_API_KEY` | chave de teste (`abc_dev_…`) enquanto não houver teste com dinheiro real | — |
| `ABACATEPAY_WEBHOOK_SECRET` | longo e aleatório (recomendado: 32 caracteres ou mais; não é imposto) | sem ela, `/webhooks/pix` não existe e o pagamento é confirmado só consultando o PSP |
| `PX402_DB_PATH` | um disco que sobrevive a reinícios | sem ela, as cobranças ficam só na memória |

Além das variáveis:

- HTTPS na frente: o token da loja vai em cada chamada.
- Nunca commite `.env`, chaves ou tokens.
- Uma instância por arquivo SQLite: travas e limites de taxa ficam na memória do processo.

**Webhook.** Cada entrega precisa do segredo em `X-Webhook-Secret` (comparado em tempo constante) e de um `X-Webhook-Signature` que bata com o HMAC-SHA256 do corpo (`packages/psp/src/webhook.ts`). O id do evento é gravado para descartar repetições; o conteúdo do evento nunca decide nada: o facilitator consulta o PSP de novo e grava o que ele diz. Se essa consulta falha, o id é esquecido e a resposta é `503 webhook_retry`, para o PSP reenviar.

**A demo pública** (`apps/demo-web`) recusa chave de produção do AbacatePay (`apps/demo-web/src/config.ts`), gera um token da loja aleatório por processo quando `PX402_MERCHANT_TOKEN` não é definido (`apps/demo-web/src/app.ts`) e não expõe a rota de simulação nem a loja na internet.

### Falhas e latência do PSP

O que existe hoje:

- **Tempo limite.** Cada chamada ao AbacatePay tem 5 s (`timeoutMs`); qualquer falha vira `psp_error`, sem a chave na mensagem.
- **Criar a cobrança.** Se o PSP falha, `POST /pix/charges` responde `502 psp_error`, e o paywall do vendedor responde `502 facilitator_error` ao comprador, sem cobrança e sem nada pago.
- **Conferir o pagamento.** Se a consulta ao PSP falha em `/verify` ou `/settle`, a resposta é `settlement_pending`, nunca "pago". O vendedor devolve `402` com `Retry-After` (2 s por padrão), e o `wrapFetch` do comprador tenta de novo com espera crescente (0,5 s dobrando até 5 s, por até 10 min).
- **Carga no PSP.** Consultas simultâneas da mesma cobrança viram uma chamada só, e a resposta fica guardada por 1 s (`pspCacheMs`).
- **Liquidar.** O paywall chama o facilitator com 15 s por tentativa e repete `/settle` até 2 vezes, na hora, com a mesma `Idempotency-Key`; o facilitator responde a repetição com o mesmo resultado.

O que não existe: circuit breaker, nova tentativa do facilitator ao PSP dentro da mesma requisição, e espera entre as tentativas de `/settle`.
