# Roteiro — vídeo da entrega final p-x402

**Duração:** até 3:00 (limite do regulamento, item 7) · **Trilha:** Pagamentos & finanças · **Formato:** gravação de tela da demo pública (`demo-web`); quem fala cada cena ainda vai ser definido · **Idioma:** português

**O que o regulamento pede:** o problema em uma frase e, depois, o projeto em uso. Não é pitch de negócio. O vídeo conta para o critério de comunicação.

**Ideia central:** a pessoa conecta a IA dela a um saldo Pix, pede uma tarefa, e a IA paga sozinha as APIs que usa. O vídeo é quase todo a tela da demo mostrando isso.

> Roteiro adaptado à demo como ela está na `main` em 30/11 à noite: aba **"Crédito pré-pago"** (a primeira, aberta por padrão), com conversa roteirizada e uma tarefa fixa (acompanhar a PETR4 e avisar quando ela cruzar o preço de referência). Os nomes de botões e as falas da IA abaixo são os da tela. Se a demo mudar antes da gravação, confira.

---

## 1. Problema · 0:00–0:15

> "As IAs já conseguem trabalhar sozinhas, mas quando uma API cobra, elas travam: precisam de cadastro, cartão e chave de acesso. E o padrão mundial de pagamento entre máquinas, o x402, não aceita Pix."
>
> "O p-x402 resolve isso. Olha ele funcionando."

_Corte para a tela._

## 2. Conectar a IA · 0:15–0:35

_Tela: demo pública, aba "Crédito pré-pago", título "Conecte sua IA a um saldo Pix. Ela paga a API sozinha." e o passo **1 · Conectar sua IA ao p-x402**._

> "Aqui eu conecto a minha IA a um saldo Pix. Ela vai usar uma API de cotações que cobra 5 centavos por consulta.
> Eu escolho o que ela faz quando o saldo acabar: me pede aprovação, ou recarrega sozinha até um limite que eu defino."

_Ação: escolher **"Pede aprovação"**. Clicar em **"Conectar e pedir a tarefa"**._

## 3. A IA paga sozinha · 0:35–1:25

_Tela: passo **2 · Pedir e deixar pagar**. Acima do chat, a tarefa: "acompanhar a cotação da PETR4 numa API que cobra R$ 0,05 por consulta". O pedido aparece no chat: "Acompanhe a PETR4 pra mim na API de cotações, dentro do limite que eu defini. Me avise toda vez que ela cruzar o preço de agora, pra cima ou pra baixo."_

> "Eu peço a tarefa, e a IA vai sozinha."

_Tela: a IA responde "Combinado. Essa API cobra R$ 0,05 por consulta, então vou pagar do saldo que você me deu." e depois "A API respondeu **402**: pede um depósito de R$ 5,00 por Pix, que vira saldo para as consultas."_

> "A API responde 402, pagamento necessário, e pede um depósito de 5 reais por Pix. Pagar um Pix por consulta de 5 centavos não compensa, a tarifa do Pix sai mais cara que a consulta.
> Então a IA faz um Pix só, e ele vira saldo nessa API…"

_Tela: "Pix de R$ 5,00 confirmado (simulado)". Ao lado, em "O que aconteceu por baixo": o contador de consultas subindo e o saldo na API descendo. Do lado de quem vende, R$ 5,00 recebidos via Pix._

> "…e daí em diante cada consulta só desconta do saldo, sem Pix novo e sem me perguntar nada."

_Tela: a IA dá o preço de referência ("PETR4 agora: R$ …") e avisa quando a cotação cruza esse valor._

## 4. Recarga e resumo · 1:25–1:55

_Tela: o saldo acaba. No chat: "Seu saldo com a API de cotações acabou. Posso recarregar R$ 5,00 por Pix?" com **"Sim, recarregar R$ 5,00"** e **"Não"**._

> "Quando o saldo acaba, ela me pede pra recarregar, porque foi assim que eu configurei. No outro modo, ela recarregava sozinha até o limite."

_Ação: clicar em **"Sim, recarregar R$ 5,00"**. Deixar rodar até o saldo acabar de novo e clicar em **"Não"**: a IA termina sozinha._

_Tela: o resumo da IA ("Terminei: … Fiz N consultas, vi N cruzamentos do preço de referência e gastei R$ …, com 2 Pix de R$ 5,00"), o extrato da execução e a frase: "**2 taxas de Pix** para 200 consultas. Cobrando um Pix por consulta, seriam 200 taxas."_

> "Duzentas consultas, dois Pix. É isso que torna viável cobrar centavos."

_Os números da fala precisam bater com os da tela. Ajuste a fala ao que aparecer na gravação._

## 5. Por baixo e para quem desenvolve · 1:55–2:35

_Tela: clicar em **"Ver as trocas HTTP decodificadas (402, assinatura, recibo)"** e mostrar uma troca: o 402 com a cobrança Pix e um recibo com débito e saldo._

> "Por baixo, é o padrão x402 com o Pix como meio de pagamento. A API responde 402 com a cobrança, a IA confere o valor e o limite que eu dei, paga, e cada consulta leva uma assinatura que desconta do saldo, com recibo.
> O dinheiro cai direto na conta de quem vende. O p-x402 não guarda dinheiro de ninguém."

_Tela: rolar até **"Use no seu projeto"** e mostrar os cartões "Quem vende: cobre por uma rota" e "Quem compra: pague sem cadastro"._

> "Pra quem vende, são poucas linhas pra cobrar numa rota. Pra quem compra, uma função que paga sozinha dentro de um limite. Tem SDK em TypeScript e em Python."

_Opcional, se sobrar tempo: um corte rápido da aba **"Pagar por chamada"**, para APIs mais caras, um Pix por pedido._

_O pagamento é simulado no modo de teste do PSP, como pede o regulamento. A tela já avisa "Pix simulado" e "conversa ilustrativa"; não precisa falar._

## 6. Fechamento · 2:35–2:55

> "O mundo já decidiu como as máquinas vão pagar."
> "A gente quer que o Brasil pague com Pix."
> "Esse é o p-x402. Testa a demo no link aqui embaixo."

_Tela final (5 s):_ **p-x402-demo.fly.dev** · **p-x402.com** · **github.com/IagoDantas/p-x402**

---

## Checklist antes de gravar

- [ ] Conferir na demo pública se as falas e os botões ainda são os deste roteiro (o time ainda está corrigindo erros)
- [ ] Gravar a tela primeiro, com a demo pública em sessão limpa (botão **"Começar de novo"**, ao lado de Conectar), e encaixar as falas depois
- [ ] Cada sessão deposita no máximo R$ 50 e cada endereço roda o crédito no máximo 10 vezes por hora: evite muitos ensaios na mesma rede logo antes da gravação final
- [ ] Conferir os números da cena 4 na gravação e ajustar a fala
- [ ] Cronometrar: se passar de 3:00, cortar primeiro a fala sobre o x402 (cena 5)
- [ ] Vídeo acessível sem login (YouTube não listado, Loom ou Drive público)

## Lembretes

- Não chamar o produto de "Pix". O certo é "p-x402, que usa Pix" (a marca é do BCB).
- O saldo é **com cada API** (cada vendedor), não um saldo único para qualquer API. Não dizer "um saldo paga tudo".
- O saldo que sobra não é devolvido pelo protocolo. Não prometer devolução.
- A conversa da IA é ilustrativa; não dizer que é o Claude, o ChatGPT ou outra IA real conectada.
- O crédito pré-pago não está no SDK Python. "SDK em TypeScript e Python" está certo para o Pix por chamada; não dizer que o Python tem saldo.
