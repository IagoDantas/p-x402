# p-x402

> **p-x402 is x402 v2 with Pix:** APIs charge per call in Brazilian reais and AI agents pay with Pix, no sign-up or API key. TypeScript and Python SDKs, open source (Apache-2.0).
> In English: [p-x402 for AI agents](https://p-x402.com/docs/for-agents/) · [site](https://p-x402.com/en/) · [`llms.txt`](https://p-x402.com/llms.txt).

O p-x402 implementa o protocolo [x402](https://x402.org/) v2 com o **Pix** como meio de pagamento: uma API responde `402 Payment Required` com uma cobrança Pix, o cliente (uma pessoa ou um agente de IA) paga e repete a requisição, e recebe `200` com o conteúdo e um recibo. Não precisa de cadastro nem de chave de API. Quem vende roda o próprio facilitator com a própria conta no PSP, então o Pix cai direto na conta dele: o p-x402 nunca guarda dinheiro.

Site: **https://p-x402.com** ([English](https://p-x402.com/en/)) · documentação: **https://p-x402.com/docs/** · para agentes de IA: [`llms.txt`](https://p-x402.com/llms.txt).

Hack Brasil 2026, trilha *Pagamentos & finanças*. Problema e motivação: [`docs/README.MD`](docs/README.MD). Vídeo da entrega final (30/11): https://youtu.be/RXWZk_abAOA · vídeo da entrega do rascunho (29/11): https://youtu.be/HQqExYAyf_4

---

## Demo ao vivo

**https://p-x402-demo.fly.dev**

A página abre na aba **Crédito pré-pago**, com três pedidos prontos para uma IA: acompanhar a PETR4, monitorar uma carteira de 5 ações ou comparar 3 ações. Cada depósito é um Pix de R$ 5,00 numa API de cotações que você confirma num painel de pagamento ("Já paguei" ou "Recusar"); cada `GET /consulta` desconta R$ 0,05 do saldo, sem Pix novo. Quando o saldo acaba, a API responde `402` e a IA pede a recarga; se você recusa, ela para. As cotações são de exemplo, não dados de mercado. A conversa com a IA é roteirizada, sem modelo de IA por trás, e segue os eventos reais; ao lado ficam o `402`, os depósitos, os débitos, os recibos e, no fim, o extrato do facilitator. Cada sessão do navegador deposita no máximo R$ 50,00; "Começar de novo" zera.

Na aba **Pagar por chamada**, um agente compra `GET /relatorio` por R$ 5,00 com um Pix por compra, em quatro momentos: `402` com a cobrança Pix, o Pix pago, a nova tentativa e o `200` com o recibo, cada um com o header e o JSON decodificados. "Reenviar o mesmo comprovante" mostra a API recusando o mesmo pagamento (`charge_already_consumed`). No fim da página, "Use no seu projeto" leva à documentação. Detalhes: [`apps/demo-web/README.md`](apps/demo-web/README.md).

## O que é real e o que é simulado

| | Na demo ao vivo |
|---|---|
| **Real** | As chamadas HTTP e o protocolo x402 v2 (os três headers, verify, settle; no crédito, os vouchers assinados e o razão do facilitator). A cobrança Pix, de compra ou de depósito, criada no AbacatePay, em **modo de teste**. A confirmação do pagamento vinda do PSP. A recusa de um pagamento reusado. |
| **Simulado** | O ato de pagar: em vez de abrir o app do banco, a demo chama o `simulate-payment` do modo de teste do AbacatePay. Nenhum dinheiro se move, e os saldos em banco na tela são fictícios (os saldos e débitos de crédito são os do facilitator). A conversa com a IA é roteirizada: não há modelo de IA por trás. |

A página diz qual PSP está ativo. Se o AbacatePay sair do ar, a demo pode ser trocada para o PSP mock em memória, e a página passa a dizer isso.

**Nunca foi feito:** um pagamento com dinheiro real. Existe um modo com travas e um roteiro para um Pix de R$ 1,00 ([`docs/real-pix-test.md`](docs/real-pix-test.md)), mas ele não foi executado.

## Rodar localmente

Com o [Bun](https://bun.sh) 1.3 ou mais novo, na raiz do repositório:

```bash
bun install && bun run demo:local
```

Sobe o facilitator e uma API de exemplo num processo só, com o PSP mock (sem chave, sem rede, sem dinheiro), e faz uma compra de R$ 5,00 imprimindo cada passo: o `402` com a cobrança, o pagamento, um `402 settlement_pending` enquanto o PSP não confirma e o `200` com o `PAYMENT-RESPONSE`. Leva uns 3 segundos. A saída é longa (cada header decodificado); a prova de que deu certo é o passo `6. resultado final: HTTP 200`, seguido do relatório com `pagoCom`.

Outros comandos que rodam sozinhos:

| Comando | O que mostra |
|---|---|
| `bun run demo:credit` | crédito pré-pago: um depósito de R$ 20,00 paga 400 chamadas de R$ 0,05, a 401ª recarrega, um replay é recusado |
| `bun run interop` | cliente e API em Python e TypeScript contra o mesmo facilitator, nas três combinações (precisa de `python3`) |
| `bun run demo:web` | a página da demo ao vivo, em http://localhost:4030; sem `ABACATEPAY_API_KEY` no ambiente, usa o PSP mock |
| `bun test` | os testes TypeScript (mais de 880), inclusive os vetores do protocolo |
| `bun run test:python` | os testes do SDK Python (mais de 200), que rodam os mesmos vetores |
| `bun run site` | gera a documentação do site (`docs/docs/`), o `llms.txt` e o `llms-full.txt` publicados e o `sitemap.xml`; precisa do Bun 1.3.8 ou mais novo (usa `Bun.markdown`) |

## O que está pronto

| Parte | Estado | Onde |
|---|---|---|
| Pix por chamada (scheme `exact` em `pix:br`) | pronto; testado com o PSP mock e com o AbacatePay em modo de teste | [protocolo](docs/protocolo.md) |
| Facilitator com AbacatePay e PSP mock, webhook, stores em memória e SQLite | pronto | [operar](docs/facilitator.md) |
| SDK do vendedor em TypeScript (núcleo sem framework + Hono) | pronto | `packages/server` |
| SDK do comprador em TypeScript (`wrapFetch` com política de gasto) | pronto | `packages/client` |
| Crédito pré-pago (scheme `credit`): um depósito Pix, muitas chamadas com voucher Ed25519 | pronto em TypeScript, desligado por padrão; testes com o PSP mock e a aba da demo ao vivo, com o AbacatePay em modo de teste | [crédito](docs/prepaid-credit.md) |
| Vetores de teste do protocolo, neutros de linguagem | pronto; gerados do código, o `bun test` falha se ficarem velhos | [`spec/test-vectors`](spec/test-vectors/README.md) |
| SDK Python, cliente (`httpx`) e servidor (FastAPI/Starlette) | pronto, sem crédito pré-pago | [`sdks/python`](sdks/python/README.md) |
| Interoperabilidade Python × TypeScript | pronto | `examples/interop` |
| Modo de dinheiro real com travas | pronto, **nunca executado** | [`docs/real-pix-test.md`](docs/real-pix-test.md) |

**Planejado, não existe ainda:** um pagamento com dinheiro real; um pagador que paga por API bancária (hoje há o simulado e o de terminal, em que uma pessoa paga); facilitator hospedado como serviço; outros PSPs; SDKs em Java, PHP, Go e C#; pacotes publicados no npm e no PyPI; crédito pré-pago no SDK Python; JSON Schema e OpenAPI exportados; um servidor MCP para agentes. As bibliotecas usam só padrões web, mas só foram rodadas no Bun.

### Limites conhecidos

- Nenhum pagamento com dinheiro real foi feito, nem por chamada nem de crédito.
- A trava por cobrança e os limites de taxa ficam em memória, por processo; o facilitator roda numa instância só (SQLite).
- Uma resposta em streaming que falha depois de começar já foi liquidada.
- As bibliotecas só foram rodadas no Bun.

### Produção: travas e resiliência

- O facilitator não sobe com o token de exemplo do `.env.example`.
- A rota que simula pagamento fica desligada por padrão (`PX402_DEV_SIMULATE=0`) e, ligada, ainda exige o token da loja.
- `PX402_REAL_MONEY=1` recusa o PSP mock, a simulação e chaves que não sejam de produção. Sem essa variável, uma chave de produção só gera um aviso. Esse modo nunca rodou com dinheiro real.
- A demo pública recusa chave de produção e, sem `PX402_MERCHANT_TOKEN`, gera um token aleatório por processo.
- Webhook: segredo e HMAC conferidos, evento repetido descartado, e o PSP é sempre consultado de novo antes de gravar.
- PSP lento ou fora do ar: tempo limite de 5 s; nunca vira "pago", só `settlement_pending`, que o cliente repete com espera crescente; `/settle` é repetido com a mesma `Idempotency-Key`. Não há circuit breaker.

O checklist completo está em [Operar um facilitator](docs/facilitator.md#antes-de-expor-um-facilitator).

## Como se encaixa no x402 v2

O p-x402 não cria um protocolo novo. Ele define como o Pix cabe no x402 v2, que já prevê redes que não são blockchain.

| Campo x402 v2 | No p-x402 |
|---|---|
| `scheme` | `exact` (e `credit`, para o crédito pré-pago) |
| `network` | `pix:br` |
| `asset` | `BRL` |
| `amount` | centavos em texto: `"500"` é R$ 5,00 |
| `extra.paymentFlow` | `upfront`: liquida antes de entregar |
| `extra` | a cobrança deste 402: `chargeId`, `brCode` (o "copia e cola"), `expiresAt` |
| `payload` | `{ "chargeId": "…" }`: a prova é a cobrança paga, não uma assinatura |

O que muda em relação ao x402 com cripto:

| No Pix | Consequência |
|---|---|
| Quem paga inicia a transferência (*push*); não existe autorização assinada para o vendedor capturar depois | O `payload` leva o id de uma cobrança já paga, e o facilitator confirma com o PSP |
| Cada pagamento precisa de uma cobrança nova, com BR Code próprio | O facilitator ganha `POST /pix/charges`, chamado a cada 402 |
| Tarifa fixa por Pix (AbacatePay: R$ 0,80, mínimo R$ 1,00) | O Pix por chamada serve a partir de alguns reais; abaixo disso, o crédito pré-pago |
| Existe o MED (devolução por fraude) | O facilitator acompanha disputas e estornos e recusa cobranças contestadas |

Os headers são os do transporte HTTP do x402 v2: `PAYMENT-REQUIRED`, `PAYMENT-SIGNATURE` e `PAYMENT-RESPONSE`. Os endpoints `/verify`, `/settle` e `/supported` do facilitator usam os formatos de corpo do x402 v2. Ninguém testou o p-x402 contra o SDK oficial do x402.

## Documentação

A documentação também está publicada em **https://p-x402.com/docs/**, cada página em HTML e em Markdown (troque a barra final por `.md`). Para agentes de IA: [`llms.txt`](https://p-x402.com/llms.txt) (índice) e [`llms-full.txt`](https://p-x402.com/llms-full.txt) (tudo num arquivo só). Os arquivos `.md` deste repositório são a fonte; o site é gerado com `bun run site`.

**Publicação:** todo push na `main` publica p-x402.com sozinho (Cloudflare Workers Builds, a partir de `docs/` e do `wrangler.jsonc`), em poucos minutos. Antes, o GitHub Actions ([`ci.yml`](.github/workflows/ci.yml)) roda lint, tipos e os testes TypeScript e Python. Então só vai para a `main` o que pode ir para o ar: rode `bun run site` e confira o resultado antes.

| Para | Leia |
|---|---|
| entender o problema | [`docs/README.MD`](docs/README.MD) |
| integrar em minutos | [Início rápido](docs/inicio-rapido.md): vender e comprar em TypeScript e em Python |
| cada header, campo, endpoint e código de erro | [Referência do protocolo](docs/protocolo.md) |
| as peças e a sequência de cada fluxo | [Arquitetura](docs/arquitetura.md) |
| subir um facilitator | [Operar um facilitator](docs/facilitator.md) |
| pagar centavos por chamada | [Crédito pré-pago](docs/prepaid-credit.md) (em inglês) |
| outro SDK falar o mesmo protocolo | [Vetores de teste](spec/test-vectors/README.md) (em inglês) |
| agentes de IA | [`llms.txt`](llms.txt), [`docs/for-agents.md`](docs/for-agents.md) e, para quem mexe no código, [`AGENTS.md`](AGENTS.md) (em inglês) |
| a história do MVP e os testes manuais com curl | [`docs/guia-mvp.md`](docs/guia-mvp.md) |

## Layout do repositório

Monorepo com workspaces do Bun. As bibliotecas (`packages/*`) usam só `fetch`, `Request`, `Response` e WebCrypto; os apps podem usar APIs do Bun.

```
packages/core       tipos e schemas Zod v4, codec dos headers, Px402Error, BR Code, crédito
packages/psp        interface PixProvider, adapter AbacatePay, PSP mock
packages/server     paywall sem framework + adapter Hono (@p-x402/server/hono)
packages/client     wrapFetch com política de gasto, simulatePayer, terminalPayer
apps/facilitator    /pix/charges, /verify, /settle, /supported, /webhooks/pix, /credit/*
apps/demo-server    API de exemplo: GET /relatorio por R$ 5,00
apps/demo-client    compradores de exemplo e as demos de terminal
apps/demo-web       a demo ao vivo
apps/site           gera a documentação de p-x402.com a partir dos .md (bun run site)
sdks/python         SDK Python (pacote p-x402, import px402)
examples/interop    Python × TypeScript
spec/test-vectors   vetores de teste do protocolo
docs/               documentação e o site p-x402.com (landing em pt-BR e /en/, docs/docs/ gerado)
```

Stack: Bun, Hono, Zod v4, Biome, TypeScript. Python 3.9+ com `httpx`.

## Time

- Iago Dantas
- Rafael Marcondes
- Henrique Sanches

## Licença

O código do p-x402, inclusive o SDK Python, é [Apache-2.0](LICENSE). As fontes em `docs/fonts/` são da SIL Open Font License (veja `docs/fonts/NOTICE.txt`). As skills em `.claude/skills/` foram copiadas de terceiros (`emilkowalski/skills` e `cesaroeduardo/antiwebslop` no GitHub, versões em `skills-lock.json`) e seguem as licenças desses repositórios; não fazem parte do p-x402.
