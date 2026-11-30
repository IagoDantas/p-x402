# Roteiro — vídeo da entrega final p-x402

**Duração:** ~3–4 min · **Trilha:** Pagamentos & finanças · **Formato:** time na câmera + gravação de tela da demo (`demo-web`)

**Diferença em relação ao rascunho:** agora tem demo funcionando, e ela é o centro do vídeo. O rascunho mostrou a visão de **saldo pré-pago** ("um Pix de R$ 30 vira saldo"). O MVP entrega os dois: **uma cobrança Pix por chamada** (scheme `exact`) e o **crédito pré-pago** (scheme `credit`), que entrou no SDK TypeScript (PR #12) e na aba "Crédito pré-pago" da demo pública (PR #18, com Pix simulado no modo de teste do AbacatePay). Ver a [issue #7](https://github.com/IagoDantas/p-x402/issues/7).

---

## 1. Abertura · 0:00–0:20 · Henrique

_Tela: só a pessoa falando._

> "No rascunho a gente mostrou o problema: as IAs já conseguem pagar pela internet com o x402, mas só em cripto, e o Brasil paga com Pix.
> Hoje a gente não vai prometer. Vamos mostrar funcionando."

## 2. Problema · 0:20–0:40 · Rafael

_Tela: os números aparecem em destaque._

> "O Pix está em **89% da população adulta**. Mesmo assim, o padrão mundial de pagamento entre máquinas não aceita Pix.
> Pra uma IA comprar um dado de uma API brasileira hoje, ela precisa de conta, cartão e chave de acesso, coisas que só um humano cria."

## 3. Demo · 0:40–2:10 · Iago

_Tela: gravação do `demo-web`, com a linha do tempo dos passos visível._

> "Esse é o p-x402 rodando. O agente quer um relatório que custa R$ 5,00.
> Ele pede, e a API responde **402**: pagamento necessário. Junto vem uma cobrança Pix, com o QR Code e o valor.
> O agente confere o valor, confere se está dentro do teto de gasto que o dono definiu, e paga.
> _(Aqui o pagamento é simulado no sandbox do PSP, como manda o regulamento do hackathon.)_
> Agora vou ligar o 'banco lento'. Olha: o Pix ainda não foi confirmado, a API responde 'pagamento pendente', e o agente espera e tenta de novo sozinho.
> Confirmou: **200**. O relatório chega, com um recibo, e o vendedor vê o dinheiro entrar.
> Sem cadastro, sem chave de API e sem cartão."

_Sugestão de corte: gravar a tela primeiro, depois encaixar a fala por cima._

## 4. O que existe por trás · 2:10–2:50 · Rafael

_Tela: terminal rodando `bun run interop` (as três combinações OK) e o README._

> "Isso não é só a tela. Tem um SDK em **TypeScript e Python**: aqui um cliente em Python compra de uma API em TypeScript, e o contrário também.
> Segue o padrão x402 versão 2, com o Pix como rede de pagamento.
> O agente tem teto de gasto ligado por padrão e confere o valor do QR Code antes de pagar. Passamos por quatro rodadas de revisão de segurança e são mais de 600 testes.
> E o dinheiro cai direto na conta do vendedor: o p-x402 nunca guarda saldo de ninguém."

## 5. Próximos passos e fechamento · 2:50–3:30 · todos

_Tela: os três juntos, ou em sequência rápida._

> **Henrique:** "O saldo pré-pago que a gente mostrou no rascunho já funciona, na demo e no SDK TypeScript: um Pix para um vendedor paga centenas de chamadas, e isso deixa viável cobrar centavos.
> Depois vêm um PSP em produção e o Pix Automático."
>
> **Henrique:** "O mundo já decidiu como as máquinas vão pagar."
> **Rafael:** "A gente quer que o Brasil pague com Pix."
> **Iago:** "Esse é o p-x402."

_Tela final:_ **link da demo** · **github.com/IagoDantas/p-x402** · `bun run demo:local`

---

## Checklist antes de gravar

- [ ] PRs #1 a #6 mergeados na `main`, `bun test` verde
- [ ] `demo-web` publicada com HTTPS (link na tela final e no README)
- [ ] README sem "planejado": como rodar, link da demo, link do vídeo
- [ ] Gravar a tela da demo (fluxo normal + "banco lento") antes das falas
- [ ] Gravar `bun run interop` no terminal

## Lembretes

- Não chamar o produto de "Pix". O certo é "p-x402, que usa Pix" (a marca é do BCB).
- **Crédito pré-pago:** está no SDK TypeScript, em `bun run demo:credit` e na aba "Crédito pré-pago" da demo pública. Não está no SDK Python. Vale só para um vendedor e o saldo não usado não é devolvido. Não dizer que um saldo paga qualquer API.
- Os três aparecem na câmera.
- Se passar do tempo, corte primeiro o trecho do Rafael sobre testes e revisões.
