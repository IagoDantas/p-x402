# DESIGN.md: p-x402

> Brief de design da landing page (`docs/index.html`, publicada em https://p-x402.com).
> Ordem de leitura: tokens no código (`:root` do `docs/index.html`) → este arquivo → skill antiwebslop.

## 1. Verdade do produto

- **Público:** jurados do Hack Brasil 2026 e devs que constroem agentes de IA ou vendem APIs no Brasil.
- **Propósito:** mostrar que uma API pode responder `402 Payment Required` com uma cobrança Pix e que um agente paga e recebe o recurso.
- **Restrições:** um arquivo estático num Cloudflare Worker, sem build, sem framework, sem script externo; português do Brasil; sem dados inventados (o recibo do hero é uma ilustração e está marcado como "simulação").
- **Sucesso significa:** na primeira tela o visitante entende 402 → Pix → 200 e abre a demo ao vivo.
- **Conteúdo real disponível:** spec x402 v2 e vetores de teste (`spec/test-vectors`), tarifas do AbacatePay (R$ 0,80 por Pix, mínimo R$ 1,00), nomes do time.
- **O que roda onde:** Pix por chamada roda na demo pública (pagamento simulado). Crédito pré-pago está no SDK TypeScript, com demo no terminal, e não está na demo pública. A página não pode dizer mais do que isso.

## 2. A ideia

A troca HTTP é impressa como um recibo de papel. O hero mostra o recibo de uma chamada paga: pedido, `402` com a cobrança Pix (carimbo vermelho "a pagar"), pagamento, `200` com recibo (carimbo verde-azulado "pago") e o total de R$ 5,00. Os nomes de headers e campos são os do protocolo (`PAYMENT-REQUIRED`, `PAYMENT-SIGNATURE`, `PAYMENT-RESPONSE`, `scheme`, `network`, `amount`, `payTo`, `extra.chargeId`, `extra.brCode`); os valores são fictícios.

Esse é o único momento de assinatura da página. O resto usa o mesmo vocabulário (papel, linhas pontilhadas, códigos de status em tamanho grande) e fica mais quieto.

| Superfície | Tipo | V | M | D |
|---|---|---|---|---|
| Landing (`docs/index.html`) | persuade | 8 | 3 | 4 |

## 3. Direção visual e proibições

- Dois campos que se alternam por seção: **campo** verde-petróleo e **papel** frio. A ordem é campo (hero) → papel (#problema) → campo (números do Pix) → papel (#como) → campo (#conta) → papel (#seguranca) → campo (#video) → papel (#time) → campo (final e rodapé).
- Cantos retos em tudo. O único raio é o dos carimbos (6px).
- Borda serrilhada de papel só em dois lugares: o recibo do hero e a conta de tarifas. Não usar em divisas de seção.
- Códigos de status como tipografia grande: `GET`, `402`, `PIX`, `200`.
- **Marca Pix:** o Pix é marca do Banco Central do Brasil. A página usa uma família verde-azulada própria e nunca o logotipo do Pix, o losango, algo parecido com ele, nem selo do Banco Central. O recibo se chama "Recibo da chamada" e leva a etiqueta "Simulação" para não parecer comprovante de banco. A frase do rodapé sobre a marca fica.
- Proibido: glow, blob com blur, grid de fundo, gradiente decorativo, cards arredondados com faixa de acento, emoji como ícone, kicker acima de título, itálico de efeito, sombra decorativa.
- Os números 01–04 de "Como funciona" e 1–4 do recibo são uma sequência real (os passos do protocolo).

## 4. Tokens de cor

```design-tokens
fonts: Big Shoulders Display, Schibsted Grotesk, IBM Plex Mono
colors: #072a2e, #041c1f, #155159, #03181a, #eef4f1, #dce7e3, #1b2f31, #3a5250, #4e6664, #5eebd6, #e7f1ee, #a9c9c4, #d9452b, #b5361f, #ff8a73, #0e8c7e, #0a6b61, #cfe3df, #ffc7a8, #8fb3ae, #b9cbc7
radii: 0, 6px
```

| Token | Valor | Papel |
|---|---|---|
| `--field` / `--field-2` / `--field-3` | #072a2e / #041c1f / #155159 | campo verde-petróleo, fundo de código, código inline no campo |
| `--paper` / `--paper-2` | #eef4f1 / #dce7e3 | papel e sombra de papel |
| `--print` / `--print-2` / `--print-soft` | #1b2f31 / #3a5250 / #4e6664 | tinta sobre papel: títulos, corpo, rótulos |
| `--on-field` / `--on-field-2` | #e7f1ee / #a9c9c4 | texto sobre o campo: ênfase e corpo |
| `--cyan` | #5eebd6 | acento: "É Pix.", botão da demo no nav, números do Pix, o Pix em trânsito |
| `--due` / `--due-text` / `--due-on-field` | #d9452b / #b5361f / #ff8a73 | estado 402 e tarifa ruim (carimbo, texto pequeno, sobre o campo) |
| `--paid` / `--paid-text` | #0e8c7e / #0a6b61 | estado 200 e tarifa boa (carimbo e números grandes, texto pequeno) |

Vermelho e verde-azulado são cores de estado, não decoração: 402 a pagar e 200 pago.

## 5. Tipografia

Três papéis, cada um com uma fonte, todas servidas de `docs/fonts` (subconjunto latino, woff2, licença SIL OFL). Não há pedido a servidor de fontes de terceiros; se um arquivo falhar, a pilha de fallback do sistema assume.

| Papel | Fonte | Uso |
|---|---|---|
| Display | Big Shoulders Display 800/900, caixa alta | h1, h2, citação, códigos de status, valores, nomes |
| Texto | Schibsted Grotesk 400/500/700 | corpo, ledes, h3 |
| Dados | IBM Plex Mono 400/500/600 | recibo, headers HTTP, código, rótulos, botões |

Escala: display `clamp(52px, 7.4vw, 112px)` · h2 `clamp(44px, 6.2vw, 92px)` · lede `clamp(17px, 1.45vw, 19px)` · corpo 17px (16px no celular) · rótulos mono 12–13px. Entrelinha de display .88–.9. Ligaduras desligadas (`=>` continua `=>`).

## 6. Espaço e layout

- Largura máxima 1280px, gutter 40px (18px no celular).
- Seções com 120px de respiro (84px no celular). Cabeçalho de seção em duas colunas 1.3fr / .7fr, título à esquerda e lede à direita.
- Listas (travas, passos, números, time) são tabelas de papel: fio de 2px em cima e embaixo, divisórias pontilhadas, sem cards.
- Quebras: 1080px (uma coluna no hero, grades 2×2) e 720px (tudo em uma coluna).

## 7. Componentes

- **Recibo** (`.tape`): papel com borda serrilhada, linhas com pontilhado entre chave e valor, carimbos `402` e `200`, total.
- **Conta** (`.bill`): mesma folha de papel; cada linha tem rótulo, medidor e percentual grande. A linha de R$ 0,05 é hachurada (não existe, fica abaixo do mínimo); a de 8% usa a tinta neutra; a de 4% usa o verde-azulado.
- **Vídeo** (`.poster`): um cartaz próprio com link para o YouTube. O player só carrega no clique; sem JavaScript o link abre o YouTube. A página não faz nenhum pedido a terceiros ao carregar.
- **Via** (`.slip`): bloco do campo sobre o papel, para os dois trechos de código.
- **Botões:** retangulares, mono. Primário em papel (vira ciano no hover); secundário com contorno; terciário sublinhado. O link "Ver demo ao vivo" é o primário no nav, no hero e no final.

## 8. Motion

- Movimento principal: o recibo do hero imprime linha a linha uma vez ao carregar (cerca de 5 s) e os carimbos batem. Não repete sozinho; o botão "Imprimir de novo" repete.
- Sem JavaScript ou com `prefers-reduced-motion`, o recibo já está inteiro na página e nada se move. Nenhum conteúdo depende de JavaScript para aparecer.
- Os riscos vermelhos de #problema são ligados à rolagem: descendo, o risco é traçado na proporção em que o bloco sobe na tela; subindo, recolhe do mesmo jeito. O texto nunca fica escondido.
- Os quatro passos de #como sobem e aparecem na proporção da rolagem, um depois do outro, e ficam completos quando a tabela chega ao centro da tela.
- A seção que está saindo por cima da tela perde o foco (blur de até 8px) na proporção em que sai; voltando, fica nítida de novo.
- Tudo isso só roda com JavaScript e sem `prefers-reduced-motion`; sem eles a página fica completa e parada.
- Botões: `scale(.98)` no `:active`.

## 9. Conteúdo

- Voz: direta, concreta, números reais.
- Time: Iago Dantas, Rafael Marcondes, Henrique Sanches.
- As seções, sua ordem e os ids (`#inicio`, `#problema`, `#como`, `#conta`, `#seguranca`, `#video`, `#time`) seguem o roteiro do vídeo e não mudam.

## 11. Decision log

### 2026-11-30: Recibo impresso em campo verde-petróleo
- **Context:** a página anterior (fundo quase preto, um acento verde, Space Grotesk + Inter) era correta e esquecível; o log do hero mostrava headers como `chave=valor` e um webhook que o cliente não enxerga.
- **Decision:** a troca HTTP vira um recibo de papel com carimbos 402 e 200; paleta verde-azulada própria; Big Shoulders Display + Schibsted Grotesk + IBM Plex Mono servidas do próprio site; seções alternando campo e papel.
- **Why:** recibo é um objeto que todo brasileiro lê em segundos (cobrado, depois pago) e carrega o detalhe real do protocolo para quem é dev. Três direções foram prototipadas (recibo, minimal com numeral gigante, dinheiro em movimento); o recibo foi a mais lembrada e a que melhor aguentava a página inteira.
- **Do not:** voltar ao preto com acento neon; usar o logotipo ou o losango do Pix; chamar o recibo de "comprovante"; fazer conteúdo depender de JavaScript; carregar fontes de terceiros.
- **Surfaces:** marketing
- **Refs:** `docs/index.html`, `docs/fonts/`

### 2026-11-25: Decoração removida
- **Context:** página tinha halo verde, grid de fundo, blob girando com blur, ponto piscando e glow em botões.
- **Decision:** remover tudo; ênfase só por tamanho, peso, cor do acento e espaço.
- **Why:** era o visual padrão de landing de IA e competia com o conteúdo.
- **Do not:** reintroduzir spotlight, glow ou blur decorativo.
- **Surfaces:** marketing
- **Refs:** `docs/index.html`
