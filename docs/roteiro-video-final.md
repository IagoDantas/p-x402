# Roteiro — vídeo da entrega final p-x402

**Duração:** até 3:00 (limite do regulamento, item 7) · **Trilha:** Pagamentos & finanças · **Formato:** gravação de tela da demo pública (`demo-web`); quem fala cada cena ainda vai ser definido · **Idioma:** português

**O que o regulamento pede:** o problema em uma frase e, depois, o projeto em uso. Não é pitch de negócio. O vídeo conta para o critério de comunicação.

**Ideia central:** a pessoa conecta a IA dela a um saldo Pix, pede uma tarefa, e a IA paga sozinha as APIs que usa. O vídeo é quase todo a tela da demo mostrando isso.

> Roteiro adaptado à demo como ela está na `main` em 30/11 à noite: aba **"Crédito pré-pago"** (a primeira, aberta por padrão), com conversa roteirizada e uma tarefa fixa (acompanhar a PETR4 e avisar quando ela cruzar o preço de referência). Os nomes de botões e as falas da IA abaixo são os da tela. Se a demo mudar antes da gravação, confira.

---

## 1. Problema · 0:00–0:12

> "As IAs já conseguem trabalhar sozinhas, mas quando uma API cobra, elas travam: precisam de cadastro, cartão e chave de acesso. E o padrão de pagamento entre máquinas, o x402, não aceita Pix. O p-x402 resolve isso. Olha ele funcionando."

_Corte para a tela._

## 2. A demo · 0:12–0:25

_Tela: demo pública, aba "Crédito pré-pago", passo **1 · Conectar sua IA ao p-x402**._

> "Essa demo simula uma IA conectada ao p-x402. A tarefa dela é acompanhar uma ação numa API de cotações que cobra 5 centavos por consulta, pagando com um saldo Pix.
> A única coisa que eu escolho é o que ela faz quando o saldo acabar: aqui, me pedir aprovação antes de recarregar."

_Ação: escolher **"Pede aprovação"** e clicar em **"Conectar e pedir a tarefa"**. O pedido aparece no chat: acompanhar a PETR4 numa API que cobra R$ 0,05 por consulta._

## 3. Primeira chamada: o 402 e o depósito · 0:25–1:05

_Tela: o chat ("A API respondeu **402** …") e, ao lado, abrir **"Ver as trocas HTTP decodificadas"** na primeira troca: o 402 com o header `PAYMENT-REQUIRED` decodificado._

> "Quando a IA faz a primeira consulta, ela ainda não tem saldo nenhum. Então a API responde **402, pagamento necessário**, e diz como quer receber: 5 centavos por consulta, mas antes um depósito de 5 reais por Pix, que vira saldo."

> "A IA não sai pagando qualquer coisa. Antes, ela confere se o depósito cabe no limite que eu defini e se quem está cobrando é mesmo a API que ela chamou. Tudo certo, ela paga o Pix."

_Tela: "Pix de R$ 5,00 confirmado (simulado)"; do lado de quem vende, R$ 5,00 recebidos via Pix._

> "O banco do vendedor, aqui o AbacatePay em modo de teste, confirma o Pix para o **facilitador**, o serviço do p-x402 que conversa com o banco. Os 5 reais caem direto na conta do vendedor, e o facilitador só registra que essa IA tem 5 reais de saldo com essa API."

## 4. As consultas: uma assinatura em vez de um Pix · 1:05–1:40

_Tela: o contador de consultas subindo e o saldo descendo. Abrir uma troca decodificada de uma consulta: o `PAYMENT-SIGNATURE` (o voucher) no pedido e o `PAYMENT-RESPONSE` (o recibo) na resposta._

> "Com o saldo aberto, as próximas consultas não precisam de Pix. Mas a API precisa saber que é mesmo essa IA pedindo, e não outra pessoa tentando usar o saldo dela.
> Por isso, ao fazer o depósito, a IA criou uma chave só dela, e o saldo ficou preso a essa chave. Em cada consulta, ela manda junto um **voucher assinado** com essa chave: um comprovante que diz 'pode tirar até 5 centavos do meu saldo por esta consulta'."

> "A API leva o voucher ao facilitador, que confere a assinatura e desconta os 5 centavos. Só então a API responde **200**, com a cotação e um **recibo** mostrando quanto foi debitado e quanto sobrou.
> E cada voucher vale uma vez só: se alguém tentar mandar o mesmo de novo, é recusado."

_Tela: a IA dando a cotação e avisando quando a PETR4 cruza o preço de referência._

## 5. Recarga e resumo · 1:40–2:05

_Tela: o saldo acaba. No chat: "Seu saldo com a API de cotações acabou. Posso recarregar R$ 5,00 por Pix?"._

> "Quando o saldo acaba, a API responde 402 de novo, agora com saldo insuficiente e uma nova cobrança de recarga. Como eu pedi aprovação, a IA me pergunta antes de pagar."

_Ação: clicar em **"Sim, recarregar R$ 5,00"**. Quando o saldo acabar de novo, clicar em **"Não"**: a IA termina com o resumo e o extrato._

_Tela: "**2 taxas de Pix** para N consultas. Cobrando um Pix por consulta, seriam N taxas."_

> "Duzentas consultas, dois Pix. Cobrando um Pix por consulta, seriam duzentas taxas. É isso que torna viável vender dados por centavos."

_Ajustar os números da fala ao que aparecer na tela._

## 6. Para quem desenvolve · 2:05–2:35

_Tela: rolar até **"Use no seu projeto"**: o cartão "Quem vende" e o cartão "Quem compra"._

> "Pra quem vende, cobrar numa rota é uma linha: o preço e, se quiser saldo, o valor do depósito. Pra quem compra, uma função no lugar do `fetch`, que paga sozinha dentro dos limites.
> Tudo segue o x402 versão 2, com o Pix como meio de pagamento, e tem SDK em TypeScript e Python. O código e a documentação estão no GitHub."

_O pagamento é simulado no modo de teste do PSP, como pede o regulamento. A tela já avisa "Pix simulado" e "conversa ilustrativa"; não precisa falar._

## 7. Fechamento · 2:35–2:55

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
- [ ] Cronometrar: se passar de 3:00, encurtar primeiro a cena 6 e a segunda fala da cena 3
- [ ] Vídeo acessível sem login (YouTube não listado, Loom ou Drive público)

## Lembretes

- Termos técnicos: "voucher assinado" (não "token"), "facilitador" (o serviço do projeto que fala com o PSP e guarda o razão do saldo, sem guardar dinheiro), "recibo" (o header `PAYMENT-RESPONSE`).
- Não chamar o produto de "Pix". O certo é "p-x402, que usa Pix" (a marca é do BCB).
- O saldo é **com cada API** (cada vendedor), não um saldo único para qualquer API. Não dizer "um saldo paga tudo".
- O saldo que sobra não é devolvido pelo protocolo. Não prometer devolução.
- A conversa da IA é ilustrativa; não dizer que é o Claude, o ChatGPT ou outra IA real conectada.
- O crédito pré-pago não está no SDK Python. "SDK em TypeScript e Python" está certo para o Pix por chamada; não dizer que o Python tem saldo.
