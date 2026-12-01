# Roteiro — vídeo da entrega final p-x402

**Duração:** até 3:00 (limite do regulamento, item 7) · **Trilha:** Pagamentos & finanças · **Formato:** gravação de tela da demo pública (`demo-web`); quem fala cada cena ainda vai ser definido · **Idioma:** português

**O que o regulamento pede:** o problema em uma frase e, depois, o projeto em uso. Não é pitch de negócio. O vídeo conta para o critério de comunicação.

**Ideia central:** a pessoa conecta a IA dela a um saldo Pix, pede uma tarefa, e a IA paga sozinha as APIs que usa. O vídeo é quase todo a tela da demo mostrando isso.

> ⚠️ As cenas 2 a 4 dependem da aba **"Sua IA + p-x402"** (chat simulado), planejada na [issue #7](https://github.com/IagoDantas/p-x402/issues/7), item 3. Ela ainda não existe. A cena 5 também usa o guia "Use no seu código", do mesmo item. Se o chat não ficar pronto, use o **plano B** no fim deste arquivo.

---

## 1. Problema · 0:00–0:15

> "As IAs já conseguem trabalhar sozinhas, mas quando uma API cobra, elas travam: precisam de cadastro, cartão e chave de acesso. E o padrão mundial de pagamento entre máquinas, o x402, não aceita Pix."
>
> "O p-x402 resolve isso. Olha ele funcionando."

_Corte para a tela._

## 2. Conectar a IA · 0:15–0:40

_Tela: demo pública, aba "Sua IA + p-x402", cartão "Conecte o p-x402 à sua IA"._

> "Aqui eu conecto o p-x402 à minha IA. Escolho quanto ela pode gastar, no máximo R$ 20, e se ela pode recarregar sozinha ou precisa me pedir.
> Pronto: minha IA agora tem uma carteira com limite, paga com Pix."

_Ação na tela: escolher teto R$ 20 e "pede aprovação". Clicar em conectar._

## 3. Pedir uma tarefa · 0:40–1:30

_Tela: o chat, com as frases sugeridas acima do campo de texto._

> "Agora eu só peço o que preciso."

_Ação: clicar na sugestão **"Usando a API de cotações, acompanhe a PETR4 por 1 minuto e me avise se passar de R$ 36,50"**._

> "Essa API cobra 5 centavos por consulta. Um Pix por consulta não compensa, a tarifa custa mais que a consulta.
> Então a IA faz um Pix de 5 reais, que vira saldo com essa API…"

_Tela: a IA responde "Vou abrir um saldo de R$ 5,00 por Pix". No painel "O que aconteceu por baixo": o 402, o Pix simulado, o saldo de R$ 5,00._

> "…e daí em diante cada consulta só desconta do saldo. Sem me perguntar nada."

_Tela: o contador de chamadas subindo, o saldo descendo, recibos passando no painel. A IA responde com os preços e o aviso quando passar de R$ 36,50._

## 4. Recarga · 1:30–1:55

_Tela: o saldo chega a zero. No chat, a IA pergunta: "Seu saldo com a API de cotações acabou. Posso recarregar R$ 5?" com os botões Sim e Não._

> "Quando o saldo acaba, ela me pede pra recarregar, porque foi assim que eu configurei. Se eu quisesse, ela recarregava sozinha até o limite de 20 reais."

_Ação: clicar em **Sim**. A IA continua e termina com o resumo:_ **"Fiz 120 consultas, gastei R$ 6,00, com 2 Pix."**

> "Cento e vinte consultas, dois Pix. É isso que deixa viável cobrar centavos."

_Os números da fala precisam bater com os da tela na hora de gravar. Ajuste a fala ao que aparecer._

## 5. Por baixo e para quem desenvolve · 1:55–2:35

_Tela: rolar o painel "O que aconteceu por baixo" e abrir uma troca decodificada (o 402 com a cobrança Pix, o recibo com débito e saldo)._

> "Por baixo, é o padrão x402 versão 2 com o Pix como meio de pagamento. A API responde 402 com uma cobrança Pix, o agente confere o valor e o teto de gasto, paga, e cada chamada leva uma assinatura que desconta do saldo.
> O dinheiro cai direto na conta de quem vende. O p-x402 não guarda dinheiro de ninguém."

_Tela: o guia "Use no seu código", primeiro o cartão de quem vende, depois o de quem compra._

> "Pra quem vende, são poucas linhas pra cobrar numa rota. Pra quem compra, é o mesmo código que a IA acabou de rodar. Tem SDK em TypeScript e em Python."

_Aqui o pagamento é simulado no modo de teste do PSP, como pede o regulamento. A tela já mostra o aviso "Pix simulado"; não precisa falar._

## 6. Fechamento · 2:35–2:55

> "O mundo já decidiu como as máquinas vão pagar."
> "A gente quer que o Brasil pague com Pix."
> "Esse é o p-x402. Testa a demo no link aqui embaixo."

_Tela final (5 s):_ **p-x402-demo.fly.dev** · **p-x402.com** · **github.com/IagoDantas/p-x402**

---

## Plano B (se o chat não ficar pronto)

Mesma estrutura, trocando as cenas 2 a 4 pela aba **"Crédito pré-pago"**, que já está no ar:

- **2. Configurar (0:15–0:35):** "Aqui eu digo quanto meu agente pode gastar: recarga com aprovação ou automática até R$ 20." Escolher o modo e começar.
- **3. Saldo em uso (0:35–1:30):** "A API cobra 5 centavos por chamada. O agente faz um Pix de 5 reais, que vira saldo, e cada chamada só desconta." Mostrar o contador, o saldo e os recibos.
- **4. Recarga (1:30–1:55):** o 402 pedindo recarga, a aprovação e o extrato final "N taxas de Pix para M chamadas".

As cenas 1, 5 e 6 ficam iguais. Na cena 5, sem o guia na demo, mostrar o `docs/inicio-rapido.md` no GitHub.

## Checklist antes de gravar

- [ ] Aba "Sua IA + p-x402" e guia "Use no seu código" no ar (ou decidir pelo plano B)
- [ ] Gravar a tela primeiro, com a demo pública em sessão limpa (botão de reiniciar), e encaixar as falas depois
- [ ] Conferir os números da cena 4 na gravação e ajustar a fala
- [ ] Cronometrar: se passar de 3:00, cortar primeiro a fala sobre o x402 (cena 5)
- [ ] Vídeo acessível sem login (YouTube não listado, Loom ou Drive público)

## Lembretes

- Não chamar o produto de "Pix". O certo é "p-x402, que usa Pix" (a marca é do BCB).
- O saldo é **com cada API** (cada vendedor), não um saldo único para qualquer API. Não dizer "um saldo paga tudo".
- O saldo que sobra não é devolvido pelo protocolo. Não prometer devolução.
- A conversa da IA é ilustrativa; não dizer que é o Claude, o ChatGPT ou outra IA real conectada.
- O crédito pré-pago não está no SDK Python. "SDK em TypeScript e Python" está certo para o Pix por chamada; não dizer que o Python tem saldo.
