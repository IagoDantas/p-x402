# Teste com Pix real (privado)

Um único Pix de R$ 1,00, pago por uma pessoa do time com o app do próprio banco, passando por uma execução **local** do p-x402. Não é a demo pública: `https://p-x402-demo.fly.dev` continua em modo teste e não é tocada por nada aqui.

**Status:** nunca executado. Nem a execução real nem o ensaio contra o modo de teste do AbacatePay foram feitos; o fluxo foi ensaiado só com o PSP mock e tem testes de unidade.

O que sai do bolso: a AbacatePay cobra **R$ 0,80** por Pix recebido. Os R$ 1,00 entram na conta do próprio time, então o custo do teste é a taxa, R$ 0,80. Um reembolso devolve o R$ 1,00 inteiro a quem pagou, mas **a taxa não volta** e o reembolso sai do saldo da conta. Fontes: [preços](https://www.abacatepay.com/pricing), [taxas](https://docs.abacatepay.com/pages/comecar/taxas), [reembolsos](https://docs.abacatepay.com/pages/vender/reembolsos).

## 1. Pré-requisitos

- **Conta AbacatePay em modo produção, verificada.** A AbacatePay só atende pessoa jurídica (CNPJ, MEI e ME aceitos). A verificação leva até 3 dias úteis. Fonte: [conta e verificação](https://docs.abacatepay.com/pages/comecar/conta-e-verificacao).
- **Uma chave de produção** (`abc_prod_…`), criada no painel em modo produção. Ela precisa da permissão `TRANSPARENT:CREATE`, e também de `REFUND:CREATE` se for reembolsar pela API. Para o ensaio, use uma chave de teste (`abc_dev_…`).
- Bun instalado e `bun install` rodado na raiz do repositório.
- Três abas de terminal, todas na raiz do repositório.

Nenhum webhook é necessário: o facilitator pergunta o status à AbacatePay a cada nova tentativa do cliente. **Não registre webhook de produção.**

## 2. Ensaio em modo teste (sempre antes)

São os mesmos comandos da execução real. Só mudam a chave, a troca de `PX402_DEV_SIMULATE=1` por `PX402_REAL_MONEY=1` e `PX402_RUN`.

**Aba A, facilitator.** O `read -rs` pede a chave sem mostrar nada na tela e sem gravar no histórico:

```bash
mkdir -p ~/.px402-real-pix && unset ABACATEPAY_WEBHOOK_SECRET
```

```bash
read -rs "ABACATEPAY_API_KEY?Chave de TESTE AbacatePay: " && export ABACATEPAY_API_KEY && echo
```

```bash
PX402_PROVIDER=abacatepay PX402_DEV_SIMULATE=1 PX402_MERCHANT_TOKEN=local-real-pix-token PX402_CHARGE_TTL_SECONDS=600 PX402_DB_PATH=$HOME/.px402-real-pix/rehearsal.sqlite bun apps/facilitator/src/index.ts
```

**Aba B, vendedor (R$ 1,00):**

```bash
PX402_MERCHANT_TOKEN=local-real-pix-token DEMO_PRICE_CENTAVOS=100 bun apps/demo-server/src/index.ts
```

**Aba C, comprador:**

```bash
PX402_RUN=rehearsal PX402_MERCHANT_TOKEN=local-real-pix-token bun run demo:real
```

O que aparece na aba C:

1. A faixa amarela `ENSAIO — … pagamento SIMULADO`.
2. `GET /relatorio` responde `402`, com `amount: "100"` e `provider: "abacatepay"`.
3. A cobrança `pix_char_…` e o código copia e cola. Não pague nada. (O QR não aparece: o facilitator não repassa a imagem do QR, então o pagador de terminal só tem o copia e cola.)
4. Digite `paguei` e Enter. O cliente chama o simulate-payment do modo teste.
5. O cliente repete a requisição com `PAYMENT-SIGNATURE`, recebe `200` com `PAYMENT-RESPONSE` (`success: true`, `amount: "100"`) e o relatório.

Pare as abas A e B com Ctrl+C.

## 3. Execução real

**Aba A**, agora com a chave de produção:

```bash
read -rs "ABACATEPAY_API_KEY?Chave de PRODUCAO AbacatePay: " && export ABACATEPAY_API_KEY && echo
```

```bash
PX402_REAL_MONEY=1 PX402_PROVIDER=abacatepay PX402_MERCHANT_TOKEN=local-real-pix-token PX402_CHARGE_TTL_SECONDS=600 PX402_DB_PATH=$HOME/.px402-real-pix/real.sqlite bun apps/facilitator/src/index.ts
```

A aba A mostra a faixa vermelha `REAL MONEY — AbacatePay production key, simulated payments disabled`. O facilitator **se recusa a subir** se:

- `PX402_PROVIDER` não for `abacatepay` (sem cair no mock por padrão);
- a chave não começar com `abc_prod_`;
- `PX402_DEV_SIMULATE` estiver ligado;
- faltar `PX402_DB_PATH`.

Em modo real o provedor não tem simulate-payment, e a rota `/dev/.../simulate-payment` responde 404.

**Aba B**, igual ao ensaio:

```bash
PX402_MERCHANT_TOKEN=local-real-pix-token DEMO_PRICE_CENTAVOS=100 bun apps/demo-server/src/index.ts
```

**Aba C:**

```bash
PX402_RUN=real bun run demo:real
```

O que aparece na aba C:

1. A faixa vermelha `REAL MONEY`.
2. O `402` com `amount: "100"`.
3. A cobrança e o copia e cola. Pague com o app do banco, pela opção copia e cola, e **confira que ele mostra R$ 1,00**; se mostrar outro valor, não pague e digite qualquer coisa para cancelar.
4. Depois de pagar, digite `paguei` e Enter.
5. O cliente repete a requisição. Enquanto o PSP não confirma, a resposta é `402 settlement_pending`. Quando `/transparents/check` diz `PAID`, vêm o settle e o `200` com o recibo.

Limites de segurança no cliente:

- Recusa qualquer cobrança acima de R$ 1,00 (`PX402_MAX_CENTAVOS`, padrão 100).
- Só fala com a origem do vendedor.
- Recusa um BR Code inválido. Um facilitator em modo teste por engano falha aqui, antes de mostrar o código.
- Espera a confirmação por até 15 minutos; a cobrança vence em 10.

Se o cliente desistir depois do pagamento, ele imprime o `PAYMENT-SIGNATURE`. Para retomar, rode `curl -H "PAYMENT-SIGNATURE: <valor>" http://localhost:4021/relatorio`. Uma cobrança paga continua válida por 24 h.

Os dados de quem pagou (nome, CPF mascarado) não são guardados nem impressos: o adaptador descarta esses campos nas respostas e nos webhooks, e há testes para isso.

## 4. Reembolso (opcional)

Só quem tem acesso ao painel faz. Pelo painel da AbacatePay, na cobrança `pix_char_…`. Pela API:

```bash
curl -X POST https://api.abacatepay.com/v2/transparents/refund -H "Authorization: Bearer $ABACATEPAY_API_KEY" -H "content-type: application/json" -d '{"id":"<pix_char_...>","reason":"teste p-x402"}'
```

- Só reembolso total.
- A cobrança precisa estar `PAID` e sem disputa.
- **O reembolso sai do saldo.** Depois do teste o saldo é R$ 0,20 (R$ 1,00 menos a taxa), então o reembolso de R$ 1,00 falha com "Saldo insuficiente" se a conta não tiver pelo menos mais R$ 0,80 de outras vendas.
- A taxa de R$ 0,80 não volta em nenhum caso.
- O dinheiro chega a quem pagou em até 10 dias úteis.

## 5. Voltar ao normal

Na aba A, Ctrl+C e depois:

```bash
unset ABACATEPAY_API_KEY
```

```bash
rm -rf ~/.px402-real-pix
```

Depois:

- Feche as três abas.
- Confira que a chave não ficou em nenhum arquivo: `.env`, notas, histórico.
- Se não for usar a chave de produção de novo, apague-a no painel da AbacatePay.

A demo pública na Fly não muda em nenhum momento.
