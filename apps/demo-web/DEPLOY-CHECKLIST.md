# Checklist de deploy da demo pública

Passo a passo para pôr `apps/demo-web` no ar na Fly.io, com o AbacatePay em **modo de teste**. Cada passo diz quem roda:

- **Rafael**: login, qualquer comando com segredo, qualquer coisa num painel. Roda no próprio terminal ou navegador.
- **sessão**: seguro para a sessão do Claude rodar depois do login, sem ver segredo. Passos que criam recurso pago ou mudam a demo no ar só rodam com o "sim" do Rafael.

Todos os comandos rodam da raiz do repositório. Os segredos ficam em `~/.config/p-x402-demo/`, fora do repositório, e nenhum comando abaixo os mostra na tela.

Custo esperado na Fly.io: uma máquina `shared-cpu-1x` com 512 MB ligada o tempo todo (alguns dólares por mês, cobrados por segundo) e um volume de 1 GB (centavos por mês). Para apagar tudo, veja [Desfazer tudo](#desfazer-tudo).

## 0. CLI da Fly (sessão, com o sim do Rafael)

```bash
brew install flyctl
```

Instala o `flyctl` pela fórmula oficial do Homebrew (`homebrew/core`, código em github.com/superfly/flyctl). Esperado: `fly version` mostra `fly v0.x.y`. Desfazer: `brew uninstall flyctl`.

## 1. Conta e login (Rafael)

```bash
fly auth login
```

Abre o navegador. Crie a conta se ainda não tiver e **adicione um cartão** (plano Free, em https://fly.io/trial): sem cartão, a conta fica em teste e a Fly para a máquina a cada 5 minutos (`Trial machine stopping` em `fly logs`). O plano Free inclui US$ 5 de uso por mês e passa para Pay As You Go sem desligar nada se passar disso. Esperado: `successfully logged in as <seu e-mail>`. Confira com `fly auth whoami`. Desfazer: `fly auth logout`.

## 2. App (sessão, com o sim do Rafael)

```bash
fly apps create p-x402-demo
```

Esperado: `New app created: p-x402-demo`. Se o nome estiver ocupado, escolha outro e troque `app` em `apps/demo-web/fly.toml` e o nome nos comandos abaixo. Desfazer: `fly apps destroy p-x402-demo` (apaga máquinas, volume, segredos e certificados do app).

## 3. Volume (sessão, com o sim do Rafael)

```bash
fly volumes create px402_data --app p-x402-demo --region gru --size 1 --yes
```

Esperado: uma tabela com `ID vol_...`, `Name px402_data`, `Size 1GB`, `Region gru`. O aviso sobre "only one volume" é esperado: a demo usa uma máquina só. Desfazer: `fly volumes list --app p-x402-demo`, depois `fly volumes destroy <vol_id> --yes`.

## 4. Segredos locais e segredo de admin (Rafael)

Gera os segredos em arquivos só seus, sem mostrar o valor:

```bash
mkdir -p ~/.config/p-x402-demo && chmod 700 ~/.config/p-x402-demo && (umask 077 && openssl rand -hex 32 > ~/.config/p-x402-demo/admin-secret && openssl rand -hex 32 > ~/.config/p-x402-demo/webhook-secret) && ls ~/.config/p-x402-demo
```

Esperado: `admin-secret  webhook-secret`. Depois grava o de admin na Fly, sem ainda reiniciar nada:

```bash
fly secrets set --app p-x402-demo --stage DEMO_ADMIN_SECRET="$(cat ~/.config/p-x402-demo/admin-secret)"
```

Esperado: `Secrets have been staged, but not set on VMs`. Desfazer: `fly secrets unset --app p-x402-demo DEMO_ADMIN_SECRET`.

## 5. Primeiro deploy, com o PSP simulado (sessão, com o sim do Rafael)

```bash
fly deploy . --config apps/demo-web/fly.toml --dockerfile apps/demo-web/Dockerfile --ha=false
```

A imagem é construída no builder remoto da Fly; não precisa de Docker local. `--ha=false` mantém uma máquina só, porque as sessões vivem na memória do processo. Esperado, no fim: `Visit your newly deployed app at https://p-x402-demo.fly.dev/` e a máquina `started` com o check `passing`. Confira com `fly status --app p-x402-demo` (uma máquina, região `gru`). Desfazer: `fly apps destroy p-x402-demo`, ou voltar a uma versão anterior com `fly releases --app p-x402-demo --image` e `fly deploy --image <imagem anterior> --config apps/demo-web/fly.toml --ha=false`.

## 6. Smoke test no mock (sessão)

```bash
bun run demo:web:smoke https://p-x402-demo.fly.dev mock
```

Esperado, uma linha `ok` por item e `SMOKE OK` no fim:

```text
ok     GET /health (...) provider=mock store=sqlite
ok     GET / (página)
ok     GET /facilitator/supported
ok     SSE /api/eventos
ok     compra em um clique (...) em ... ms
ok     compra passo a passo (...) em ... ms
ok     reiniciar a sessão
ok     webhook sem segredo responde 401
ok     reset admin sem segredo responde 401
pulado reset admin com segredo (DEMO_ADMIN_SECRET não está no ambiente)
SMOKE OK
```

O script sai com código 1 se algo falhar. Abra também https://p-x402-demo.fly.dev no navegador e faça uma compra.

## 7. AbacatePay em modo de teste (Rafael)

Com a conta do AbacatePay em **modo de teste** (dev mode), copie a chave de API de teste do painel. Nunca use a chave de produção. Num terminal de verdade, cole a chave quando o `read` pedir; ela não aparece na tela nem fica no histórico:

```bash
printf 'Chave de TESTE do AbacatePay: ' && read -rs K && echo && fly secrets set --app p-x402-demo ABACATEPAY_API_KEY="$K" ABACATEPAY_WEBHOOK_SECRET="$(cat ~/.config/p-x402-demo/webhook-secret)"; unset K
```

Onde não dá para digitar numa pergunta (por exemplo um comando com `!` no Claude Code), copie a chave e use a área de transferência:

```bash
fly secrets set --app p-x402-demo ABACATEPAY_API_KEY="$(pbpaste)" ABACATEPAY_WEBHOOK_SECRET="$(cat ~/.config/p-x402-demo/webhook-secret)"
```

Esperado: a Fly reinicia a máquina (`Updating existing machines ... ✔ Machine ... update succeeded`). Desfazer: `fly secrets unset --app p-x402-demo ABACATEPAY_API_KEY ABACATEPAY_WEBHOOK_SECRET` (volta ao mock).

## 8. Smoke test no AbacatePay (sessão)

```bash
bun run demo:web:smoke https://p-x402-demo.fly.dev abacatepay
```

Esperado: `provider=abacatepay store=sqlite` e `SMOKE OK`. Sem o webhook cadastrado (passo 11) a compra funciona, porque o facilitator consulta a cobrança no AbacatePay quando o agente tenta de novo; só fica mais lenta. Se falhar com `provider is mock`, a chave não chegou; com erro do PSP, veja `fly logs --app p-x402-demo`.

## 9. Domínio (opcional, não feito)

A demo não tem domínio próprio: `demo.p-x402.com` nunca foi configurado e não resolve. O endereço final é https://p-x402-demo.fly.dev, usado no webhook (passo 11), no teste final e no link da landing. Para um domínio no futuro: `fly certs add <domínio> --app p-x402-demo`, o registro DNS que o comando pedir (`CNAME` para `p-x402-demo.fly.dev`, proxy desligado) e `fly certs show <domínio> --app p-x402-demo`.

## 10. Smoke test no endereço final (sessão)

```bash
bun run demo:web:smoke https://p-x402-demo.fly.dev abacatepay
```

Esperado: `SMOKE OK`.

## 11. Webhook do AbacatePay (Rafael, no painel)

Só depois do passo 10, porque um webhook do AbacatePay não pode ser editado depois de criado. Copie o segredo para a área de transferência sem mostrá-lo:

```bash
pbcopy < ~/.config/p-x402-demo/webhook-secret
```

No painel, com a conta em modo de teste: Integração → Webhooks → Criar (versão v2):

- Endereço: `https://p-x402-demo.fly.dev/facilitator/webhooks/pix`
- Eventos: `transparent.completed`, `transparent.disputed`, `transparent.refunded`
- Segredo: cole o que o `pbcopy` copiou.

Desfazer: apagar o webhook no painel. Para trocar o endereço, crie outro e apague o antigo. Apague também os webhooks antigos que apontam para túneis do `trycloudflare.com`.

## 12. Teste final (Rafael)

O smoke completo, com o reset de admin (zera as sessões de todos os visitantes):

```bash
DEMO_ADMIN_SECRET="$(cat ~/.config/p-x402-demo/admin-secret)" bun run demo:web:smoke https://p-x402-demo.fly.dev abacatepay
```

Esperado: `ok     reset admin com segredo` e `SMOKE OK`. Para confirmar que o webhook chega: no modo passo a passo, depois de "Pagar o Pix (simulado)", o momento 3 mostra "o PSP confirmou" antes de clicar em "Mandar o comprovante"; sem webhook, só aparece depois. Em https://p-x402-demo.fly.dev, faça uma compra em "Ver a compra acontecer" e outra em "Fazer passo a passo", confirme "PSP agora: AbacatePay, modo de teste" e que o momento 3 diz "o PSP confirmou em" menos de 1 s, sinal de que o webhook chega. O smoke também confere que o reenvio do mesmo comprovante é recusado.

## 13. Link na landing (colega que cuida do site)

Na landing https://p-x402.com, o link **"Ver demo ao vivo"** aponta para https://p-x402-demo.fly.dev.

## Operação

O código ficou congelado da entrega de 30 de novembro até a final presencial de 12 de dezembro, quando o desenvolvimento voltou.

- **Estado**: `fly status --app p-x402-demo` e `fly checks list --app p-x402-demo` (sessão).
- **Logs**: `fly logs --app p-x402-demo` (sessão).
- **Crédito pré-pago**: ligado pelo `fly.toml` (`DEMO_CREDIT = "on"` em `[env]`), por isso a página abre na aba "Crédito pré-pago". Até a versão v11 ele vinha de um segredo da Fly com o mesmo valor, que pode continuar lá: um segredo vale mais que o `[env]`. Para desligar sem mudar o arquivo: `fly secrets set --app p-x402-demo DEMO_CREDIT=off` (sessão, com o sim); `fly secrets unset --app p-x402-demo DEMO_CREDIT` volta ao valor do arquivo.
- **Reinício**: `fly machine restart <id> --app p-x402-demo` (sessão, com o sim). Sessões e compras em andamento se perdem; as cobranças ficam no SQLite do volume, e a página reconecta sozinha.
- **AbacatePay fora do ar ou chave recusada**: volta para o PSP simulado sem mudar código (sessão, com o sim):

  ```bash
  fly secrets set --app p-x402-demo PX402_PROVIDER=mock
  ```

  A máquina reinicia e a página mostra "PSP simulado". Confira com `bun run demo:web:smoke https://p-x402-demo.fly.dev mock`. Para voltar ao AbacatePay:

  ```bash
  fly secrets unset --app p-x402-demo PX402_PROVIDER
  ```

## Desfazer tudo

1. `fly apps destroy p-x402-demo` (sessão, com o sim): apaga máquina, volume, segredos e certificado.
2. Webhook no painel do AbacatePay (Rafael).
3. Registro `demo` no Cloudflare (quem administra o DNS).
4. `rm -r ~/.config/p-x402-demo` (Rafael).
5. `brew uninstall flyctl`, se quiser.
