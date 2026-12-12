# demo-web: o p-x402 ao vivo, num link público

Demo do protocolo para quem abre o link: um **agente de IA** compra `GET /relatorio` de uma **API de relatórios** por R$ 5,00 e paga com Pix, sem cadastro e sem chave de API. Sem login e sem instalar nada. Cada compra roda o fluxo x402 v2 de verdade: 402 → cobrança Pix → pagamento → nova tentativa com `PAYMENT-SIGNATURE` → verify → handler → settle → 200 com `PAYMENT-RESPONSE`.

A página é feita para quem nunca ouviu falar de x402 e tem dois minutos:

- uma frase no topo diz o que é e o que a pessoa vai ver, com um botão principal ("Ver a compra acontecer") e um secundário ("Fazer passo a passo");
- um quadro diz o que é real e o que é simulado, e qual PSP está ativo;
- as duas partes (quem compra e quem vende) ficam lado a lado, com os saldos, e o valor atravessa de uma para a outra quando o PSP confirma o Pix. No celular essa faixa fica fixa no topo;
- a compra aparece em quatro momentos (a API pede pagamento, a cobrança Pix aparece, o Pix é pago, a API entrega), cada um com uma frase simples e, embaixo, o detalhe técnico: status, header e JSON decodificado. No fim aparecem o relatório recebido e o recibo;
- depois de uma compra, "Reenviar o mesmo comprovante" mostra a API recusando o mesmo pagamento (`402 charge_already_consumed`);
- "Por que isso importa" e "Para quem desenvolve" (trechos de código, quem envia cada header e o registro completo de cada chamada) ficam abaixo.

Com `DEMO_CREDIT=on` (ligado na demo pública), a página abre na aba "Crédito pré-pago" (`#credito`), e "Pagar por chamada" (`#chamada`) fica em segundo. Sem a variável, só existe a aba por chamada, como antes.

- **Crédito pré-pago** mostra o scheme `credit` como a cena do vídeo: a pessoa conecta a IA dela a um saldo Pix (modo de recarga, limite de R$ 10,00, R$ 20,00 ou R$ 50,00, depósito inicial de R$ 5,00) e pede para acompanhar a PETR4. Uma conversa roteirizada, sem modelo de IA por trás e marcada como ilustrativa, acompanha a execução real: o 402, o Pix simulado, cada `GET /consulta` (R$ 0,05, sem Pix novo) com a cotação que a rota devolveu, a recarga (a IA pede aprovação ou recarrega sozinha até o limite) e, no fim, o extrato do facilitador como resumo. Os números da conversa vêm todos dos eventos; ao lado ficam o contador, o saldo e, a um clique, as trocas decodificadas. Limites e rotas estão abaixo; o protocolo, em [Crédito pré-pago](../../docs/prepaid-credit.md). No terminal, `bun run demo:credit` mostra o mesmo com o PSP mock.
  A aba abre com **três pedidos prontos** (`POST /api/credito` com `{ "cenario": … }`), cada um mostrando um motivo para usar o p-x402:

  | Pedido (`cenario`) | O que a IA faz | Limite |
  |---|---|---|
  | `acompanhar`: "Acompanhe a PETR4 e me avise quando passar de R$ 36,50" | consulta a PETR4 até o limite; avisa quando passa do alvo | R$ 10,00 (2 depósitos, ~200 consultas) |
  | `carteira`: "Monitore minha carteira de 5 ações o dia todo" | consulta PETR4, VALE3, ITUB4, BBDC4 e WEGE3 em rodízio; para quando você recusa a recarga | R$ 10,00 |
  | `comparar`: "Compare PETR4, VALE3 e ITUB4 agora" | 3 consultas e termina (`status: "concluida"`), com saldo sobrando | R$ 5,00 |

  Em todos, **cada depósito espera o visitante**, inclusive o primeiro: a página mostra um painel de pagamento Pix (QR, copia e cola, valor, cobrança e vencimento) com **"Já paguei"** e **"Recusar"**. "Já paguei" chama a mesma rota de aprovação (`/api/credito/aprovar`) e o pagamento é simulado no PSP de teste; o painel mostra "enviado", "verificando com o PSP" e "✓ Pix confirmado", e este último só aparece com a confirmação do PSP (cada estado fica no mínimo 0,8 s na tela, para ser lido). A espera pelo clique é de 3 minutos, sem contador na tela, para dar tempo de narrar uma gravação. A conversa ganhou formato de agente: o pedido aparece digitado, as linhas "Ferramenta · p-x402" vêm dos eventos reais do protocolo (402, voucher, saldo) e as falas da IA, roteirizadas, aparecem aos poucos. As cotações são de exemplo: a rota `GET /consulta?ativo=` devolve um preço base por ativo mais uma variação por chamada. Sem `cenario`, `POST /api/credito` funciona como antes (`recarga` e `limite`).
- **Pagar por chamada** mostra o fluxo `exact`: um Pix por compra, descrito acima.
- **Use no seu projeto**, no fim da página, traz um exemplo de quem vende e um de quem compra, copiados do [início rápido](../../docs/inicio-rapido.md), e links para a documentação.

![Resumo da IA no fim de uma execução de crédito, no celular](screenshots/credito-resumo.png)

![Compra concluída e reenvio recusado](screenshots/fluxo.png)

## Rodar localmente

```bash
bun run demo:web
```

Abra http://localhost:4030. Sem `ABACATEPAY_API_KEY`, o PSP é o mock em memória e nada precisa de segredo.

## Como funciona

Um processo Bun só (`src/index.ts`) com o agente, a loja, o facilitator e a página:

- **O agente roda no servidor.** Ele usa o `wrapFetch` de `@p-x402/client`, com política de R$ 10,00 por compra e R$ 50,00 no total. A loja é o `pixPaywall` de `@p-x402/server` e o facilitator é o de `apps/facilitator`, todos chamados dentro do processo. A chave do PSP e a rota `simulate-payment` nunca ficam expostas.
- **A página só desenha.** Ela inicia compras e recebe os eventos da própria sessão por Server-Sent Events, sem polling. Os eventos trazem os headers decodificados de cada passo, o id da cobrança, o BR Code, que vira QR, e o resultado do settle.
- **Sessões sem login.** O navegador gera um id aleatório e o guarda no `localStorage`. Cobranças, eventos, saldos e o gasto do agente pertencem a essa sessão, e cada visitante só vê a própria.
- **Dois modos.**
  - "Ver a compra acontecer" roda a compra inteira. Em "Mais opções" (no registro do protocolo) ficam "banco lento", para mostrar o `settlement_pending`, e "3 compras em paralelo".
  - "Fazer passo a passo" para o agente antes de pagar e antes de tentar de novo. O botão do próximo passo aparece dentro do momento que espera o clique e recebe o foco do teclado.

  Uma compra parada termina quando a cobrança vence (300 s) ou quando a página fica 15 s sem conexão. A vaga dela é liberada e a página mostra "Esta compra expirou" no momento em que parou, com um botão para começar outra.
- **Reenvio do mesmo comprovante.** `POST /api/passos` com `{ "acao": "reusar" }` manda de novo à loja o `PAYMENT-SIGNATURE` que já recebeu um 200 nesta sessão (o da compra `compra`, ou o da última). A loja e o facilitator decidem como decidiriam para qualquer cliente: a resposta esperada é `402` com `charge_already_consumed`, e nenhum saldo muda. O reenvio conta nos mesmos limites de uma compra, e uma sessão só reenvia os próprios comprovantes; o reinício da sessão os esquece.
- **Latência.** O momento 3 e o registro mostram "Pix pago → confirmado": o tempo no servidor, do envio do Pix até o facilitator gravar `PAID` (pelo webhook ou consultando o PSP). A entrega do SSE ao navegador não entra na conta. O relógio do navegador é alinhado com o do servidor pelo `/health`, para os tempos do registro.
- **O pagamento é simulado nos dois modos.**
  - No mock, o PSP em memória marca a cobrança como paga.
  - No AbacatePay, a demo usa o `simulate-payment` do modo de teste.

  Os saldos são fictícios e só mudam quando o PSP confirma a cobrança. A página mostra qual modo está ativo.
- **Sem dependências externas na página.** Ela usa as mesmas fontes da landing page, copiadas em `src/web/fonts` (licença SIL OFL, ver `NOTICE.txt`) e embutidas no CSS pelo bundler do Bun, e não carrega nada de terceiros; o QR é gerado no navegador.
- **Dados do pagador.** O webhook do PSP traz nome e CPF do pagador. O parser descarta esses campos e nada disso é guardado ou exibido; um teste garante isso.

### Rotas públicas

| Rota | O quê |
|---|---|
| `GET /` | a página |
| `GET /health` | `{ ok, provider, store, time }`, para o health check e o relógio da página |
| `GET /api/estado` | estado da sessão (header `x-px402-sessao` ou `?sessao=`) |
| `GET /api/eventos?sessao=` | SSE com os eventos da sessão |
| `POST /api/compras` | compra de um clique; corpo `{ "lento": true }` é opcional |
| `POST /api/passos` | modo passo a passo; corpo `{ "acao": "pedir" \| "pagar" \| "tentar" }`, ou `{ "acao": "reusar", "compra"?: runId }` para reenviar o comprovante de uma compra paga |
| `POST /api/sessao/reiniciar` | zera a sessão do visitante |
| `POST /api/admin/reset` | zera todas as sessões; exige `Authorization: Bearer $DEMO_ADMIN_SECRET` (sem o segredo, responde 404) |
| `POST /facilitator/webhooks/pix` | webhook do PSP |
| `GET /facilitator/supported` | capacidades do facilitator |
| `POST /api/credito` | só com `DEMO_CREDIT=on`: começa o crédito pré-pago; corpo `{ "recarga": "aprovar" \| "auto", "limite"?: centavos }` (múltiplo de 500, de 500 a 5000), ou `{ "cenario": "acompanhar" \| "carteira" \| "comparar" }` para um pedido pronto |
| `POST /api/credito/aprovar`, `/recusar`, `/parar` | só com `DEMO_CREDIT=on`: aprova ou recusa a recarga pedida, ou para o agente |

O resto do facilitator (inclusive `/dev/charges/:id/simulate-payment`) e a loja não têm rota pública.

### Limites contra abuso

Não há login. No lugar dele:

- **Compras por IP:** `DEMO_RUNS_PER_IP_PER_HOUR`, padrão 30 por hora. Cada reenvio de comprovante conta como uma compra.
- **Compras simultâneas por sessão:** no máximo 3.
- **Cobranças por IP:** o limite do `pixPaywall`, `DEMO_CHARGES_PER_IP_PER_MINUTE`, padrão 20 por minuto.
- **Cobranças da loja:** o limite do facilitator, compartilhado por todos, `DEMO_MERCHANT_CHARGES_PER_MINUTE`, padrão 60 por minuto.
- **Gasto do agente:** R$ 50,00 por sessão.
- **Reinício diário:** às 04:00 de Brasília (`DEMO_RESET_UTC_HOUR=7`), mais o reset manual por segredo.

Com `DEMO_CREDIT=on`, o crédito pré-pago tem limites próprios, além dos de cima (uma execução de crédito conta como uma compra):

- **Execuções de crédito por IP:** `DEMO_CREDIT_RUNS_PER_IP_PER_HOUR`, padrão 10 por hora.
- **Uma execução de crédito por sessão**, que ocupa uma das 3 vagas simultâneas.
- **Depósitos:** R$ 5,00 cada, no máximo R$ 50,00 por sessão até o reset (dez cobranças pagas e uma oferta recusada no máximo por execução). O agente nunca deposita além do limite escolhido.
- **Chamadas por execução:** no máximo o limite dividido por R$ 0,05, mais 5.
- **Aprovação:** uma recarga parada esperando o clique termina em 60 s e libera a vaga. Sem a página aberta, a execução termina depois de 15 s.

O reset apaga sessões, saldos e limites. Uma execução de crédito em andamento para. Os lançamentos de crédito ficam no SQLite (o razão só cresce), mas a chave que gastaria cada crédito vive só na memória da execução e some com ela. Os registros de cobrança continuam no SQLite, porque o facilitator precisa deles para reenvios e para expirar cobranças.

## Variáveis de ambiente

| Variável | Padrão | Para quê |
|---|---|---|
| `DEMO_WEB_PORT` | `4030` | porta HTTP (`8080` no `fly.toml`) |
| `NODE_ENV` | | `development` liga o hot reload da página, só para mexer na interface |
| `PX402_PROVIDER` | automático | `abacatepay` ou `mock`. Sem a variável, usa o AbacatePay se `ABACATEPAY_API_KEY` existir e o mock caso contrário |
| `ABACATEPAY_API_KEY` | | **chave do modo de teste (dev mode)** do AbacatePay. Segredo |
| `ABACATEPAY_WEBHOOK_SECRET` | | segredo do webhook, com pelo menos 32 caracteres. Sem ele, a rota do webhook fica desligada. Segredo |
| `PX402_DB_PATH` | memória | arquivo SQLite das cobranças, por exemplo `/data/p-x402.sqlite` num volume |
| `PX402_MERCHANT_TOKEN` | aleatório | token interno entre a loja e o facilitator. Segredo, opcional |
| `DEMO_ALLOWED_ORIGINS` | nenhuma | origens liberadas no CORS, separadas por vírgula. Só é preciso se a página for servida de outra origem |
| `DEMO_ADMIN_SECRET` | | liga o `POST /api/admin/reset`; pelo menos 32 caracteres. Segredo |
| `DEMO_CLIENT_IP_HEADER` | IP do socket | header com o IP real do visitante, posto pelo proxy (`fly-client-ip` na Fly.io) |
| `DEMO_RUNS_PER_IP_PER_HOUR` | `30` | compras por IP por hora |
| `DEMO_CHARGES_PER_IP_PER_MINUTE` | `20` | cobranças por IP por minuto (`pixPaywall`) |
| `DEMO_MERCHANT_CHARGES_PER_MINUTE` | `60` | cobranças por minuto da loja inteira (facilitator) |
| `DEMO_STEP_TIMEOUT_SECONDS` | até a cobrança vencer | tempo máximo de uma compra passo a passo parada, de 1 a 300 |
| `DEMO_RESET_UTC_HOUR` | `7` | hora UTC do reinício diário (`7` = 04:00 em Brasília); `off` desliga |
| `DEMO_CREDIT` | `off` | `on` mostra a aba "Crédito pré-pago" (a primeira, aberta por padrão) e liga as rotas `/api/credito*`, a rota de crédito da loja (`GET /consulta`, R$ 0,05) e o razão de crédito do facilitator. Desligado, nada disso existe |
| `DEMO_CREDIT_RUNS_PER_IP_PER_HOUR` | `10` | execuções de crédito por IP por hora |

Um valor inválido derruba a subida com o nome da variável na mensagem.

Para trocar de modo durante o congelamento do código, sem mudar código:

- `fly secrets set PX402_PROVIDER=mock` passa para o mock;
- `fly secrets unset PX402_PROVIDER` volta para o AbacatePay.

## Pôr no ar (passos do time)

O passo a passo com comandos exatos, quem roda cada um, a saída esperada e como desfazer está em [DEPLOY-CHECKLIST.md](DEPLOY-CHECKLIST.md). Depois de cada mudança, `bun run demo:web:smoke <endereço> [mock|abacatepay]` confere a demo de ponta a ponta.

A demo está no ar em https://p-x402-demo.fly.dev, com o AbacatePay em modo de teste e o webhook cadastrado nesse endereço. O domínio `demo.p-x402.com` (passo 5) não foi configurado, por falta de acesso ao DNS: onde os passos abaixo dizem `demo.p-x402.com`, o endereço em uso é `p-x402-demo.fly.dev`. O desenho é um serviço só, servindo a página e a API na mesma origem, sem CORS.

1. **Conta e CLI.** Crie a conta na Fly.io, instale o `flyctl` (`brew install flyctl`) e rode `fly auth login`.
2. **App e volume.** Da raiz do repositório:

   ```bash
   fly apps create p-x402-demo
   ```

   ```bash
   fly volumes create px402_data --app p-x402-demo --region gru --size 1
   ```

   Se o nome `p-x402-demo` estiver ocupado, escolha outro e troque `app` em `apps/demo-web/fly.toml`.
3. **Segredos.** Gere cada segredo com `openssl rand -hex 32`. Use a chave do **modo de teste** do AbacatePay, nunca a de produção:

   ```bash
   fly secrets set --app p-x402-demo ABACATEPAY_API_KEY=<chave dev> ABACATEPAY_WEBHOOK_SECRET=<segredo 1> DEMO_ADMIN_SECRET=<segredo 2> PX402_MERCHANT_TOKEN=<segredo 3>
   ```

4. **Deploy**, da raiz do repositório:

   ```bash
   fly deploy . --config apps/demo-web/fly.toml --dockerfile apps/demo-web/Dockerfile --ha=false
   ```

   `--ha=false` mantém uma máquina só: as sessões vivem na memória do processo, e duas máquinas dividiriam os pedidos de um visitante entre dois estados. Confira em `https://p-x402-demo.fly.dev/health`: a resposta deve ser `"ok":true`, com `"provider":"abacatepay"` e `"store":"sqlite"`.
5. **Domínio.** Rode `fly certs add demo.p-x402.com --app p-x402-demo`. No DNS do `p-x402.com` (Cloudflare), crie o registro que o comando pedir. Normalmente é um `CNAME demo → p-x402-demo.fly.dev` com o proxy **desligado** (nuvem cinza), para a Fly emitir o certificado e o SSE não passar por outro proxy. Espere `fly certs show demo.p-x402.com` indicar o certificado emitido e abra https://demo.p-x402.com/health.
6. **Webhook do AbacatePay.** Faça este passo só depois que `https://demo.p-x402.com` responder, porque **um webhook não pode ser editado depois de criado**. Para mudar o endereço, é preciso criar outro e apagar o antigo.
   - Endereço: `https://demo.p-x402.com/facilitator/webhooks/pix`
   - Eventos: `transparent.completed`, `transparent.disputed`, `transparent.refunded`
   - Segredo: o mesmo valor de `ABACATEPAY_WEBHOOK_SECRET` do passo 3. O AbacatePay o repete em cada entrega e o facilitator confere.

   Pelo painel (Integração → Webhooks → Criar, versão v2, com a conta em modo de teste) ou pela API:

   ```bash
   curl -s -X POST https://api.abacatepay.com/v2/webhooks/create -H "authorization: Bearer $ABACATEPAY_API_KEY" -H "content-type: application/json" -d '{"name":"p-x402 demo","endpoint":"https://demo.p-x402.com/facilitator/webhooks/pix","secret":"<segredo 1>","events":["transparent.completed","transparent.disputed","transparent.refunded"]}'
   ```

   Apague os webhooks antigos que apontam para túneis do `trycloudflare.com` com `POST /v2/webhooks/delete`. Teste o endereço: `curl -s -o /dev/null -w "%{http_code}" -X POST https://demo.p-x402.com/facilitator/webhooks/pix` deve responder `401`, porque a entrega veio sem o segredo. Responder `404` quer dizer que o segredo não chegou ao serviço.
7. **Teste de ponta a ponta.** Em https://demo.p-x402.com:
   - faça uma compra em "Ver a compra acontecer" e outra em "Fazer passo a passo";
   - confirme "PSP agora: AbacatePay, modo de teste" no quadro "Real / Simulado";
   - confirme que o momento 3 diz "o PSP confirmou em" menos de 1 s, sinal de que o webhook chega.

   Depois rode o reset manual:

   ```bash
   curl -s -X POST -H "Authorization: Bearer <segredo 2>" https://demo.p-x402.com/api/admin/reset
   ```

8. **Link na landing.** Acrescente em https://p-x402.com o link **"Ver demo ao vivo" → https://demo.p-x402.com**.

### Durante o congelamento

- O serviço não desliga sozinho (`auto_stop_machines = "off"`, `min_machines_running = 1`). A Fly reinicia a máquina se o `/health` falhar.
- Se o AbacatePay sair do ar ou recusar a chave, `fly secrets set --app p-x402-demo PX402_PROVIDER=mock` põe a demo no mock sem mudar código. A página passa a mostrar "PSP agora: simulado em memória (modo de contingência)" e explica no quadro "Real / Simulado" que o PSP também é simulado.
- Logs: `fly logs --app p-x402-demo`.
- Crédito pré-pago: `fly secrets set --app p-x402-demo DEMO_CREDIT=on` liga a aba; `fly secrets unset --app p-x402-demo DEMO_CREDIT` desliga. Cada mudança reinicia a máquina e derruba as execuções em andamento.

### Página em outro host (opcional)

Se a página precisar ficar fora do serviço, por exemplo em `p-x402.com/demo`:

```bash
DEMO_API_URL=https://demo.p-x402.com bun run demo:web:build
```

Isso gera `apps/demo-web/dist/`, com o endereço da API gravado na página. Publique a pasta e acrescente a origem da página em `DEMO_ALLOWED_ORIGINS`.
