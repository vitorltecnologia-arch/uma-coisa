# Uma Coisa Por Vez — Sistema de Notificações Inteligentes

> Usuário registra → sistema organiza → chega a hora → **sistema chama o usuário** → usuário executa → conclui → sistema segue para a próxima coisa.

PWA + servidor Node.js com **notificações reais do sistema operacional** via Web Push (VAPID + Service Worker). Nada é simulado na interface: os lembretes chegam com o app fechado e as ações rápidas (CONCLUÍDO, ADIAR 15 MIN, COMEÇAR…) funcionam **sem abrir o app**.

## Abrir o app (na nuvem, grátis)

**https://vitorltecnologia-arch.github.io/uma-coisa/**

Funciona no notebook e no celular, com o computador desligado. Para instalar no celular:
Android (Chrome) → menu ⋮ → *Instalar app*; iPhone (Safari) → Compartilhar → *Adicionar à Tela de Início*.
Depois toque em **Ativar notificações**.

Como está montado (tudo no plano grátis):

| Parte | Onde | O que faz |
|---|---|---|
| Site (PWA) | GitHub Pages, branch `gh-pages` (cópia da pasta `public/`) | telas, service worker, notificações |
| API | Supabase Edge Function `api` (`supabase/functions/api`) | mesmas rotas do `server/router.js` |
| Banco | Supabase Postgres, schema `app` (`supabase/migrations`) | tarefas, aparelhos, fila, chaves VAPID |
| Agendador | `pg_cron` chama `/api/cron/tick` a cada minuto | envia o que venceu |

Para publicar uma nova versão: `git subtree split --prefix public -b gh-pages && git push -f origin gh-pages` (site) e
republicar a função `api` apontando para o novo commit (API). O plano grátis do Supabase pode pausar projetos sem uso
por 7 dias; se isso acontecer, é só reativar no painel.

## 🌙 Encerrar o dia (fechamento cognitivo)

Durante o dia o app ajuda a **agir**; à noite, ajuda a **parar de agir**:
pensamento → registro → organização → plano → encerramento. Não promete "desligar o cérebro"
nem trata nada — e nunca diagnostica.

| Etapa | O que acontece |
|---|---|
| Convite | No horário configurado (Ajustes → "Encerrar o dia às"): **ENCERRAR DIA · 15 MINUTOS DEPOIS · NÃO AGORA**. Também pelo botão 🌙 no painel. Não toca de novo se o dia já foi encerrado. |
| 1. Revisão | Só números: concluídas, reagendadas, compromissos de amanhã, ideias salvas. |
| 2. Pendências | Uma por tela. Cada avulsa não concluída ganha um destino: concluir, reagendar (amanhã / dia mais leve da semana / data), cancelar, virar ideia ou dividir em etapas. Rotinas não viram pendência (voltam sozinhas). Se algo já foi adiado várias vezes, sugere dividir — sem julgamento. |
| 3. Despejo mental | Texto livre, interpretado como **tarefa**, **preocupação** ou **ideia**. Nada é criado sem confirmar. Preocupação com prazo vira um **plano editável** em etapas até o prazo, com horários livres sugeridos. |
| 4. Amanhã | Só o essencial: primeira coisa do dia, compromissos, prioridade e quantas rotinas. |
| 5. Checagem | "Existe alguma coisa importante que ainda não registramos?" |
| 6. Fechamento | "Você não precisa resolver tudo hoje." → **Encerrar meu dia** → **modo descanso** até o fim do horário de silêncio: tela mínima, sem listas nem números, só o importante notifica. |

Dados: `closure_sessions` (etapas e contagens), `closure_items` (destino de cada coisa), `thoughts` (ideias,
preocupações, anotações) e `users.rest_until`. Métricas agregadas e sem conteúdo pessoal: visão `app.closure_metrics`.
A interpretação é feita por regras em português (`server/closure.js`), sem enviar o texto para serviços externos.

## Usar no seu computador (grátis)

1. Instale o **Node.js** (versão LTS): https://nodejs.org
2. Dê **dois cliques** em `iniciar.bat` (Windows) ou `iniciar.command` (Mac).
   Na primeira vez ele instala o que falta; depois abre o app no navegador.
3. Clique em **Ativar notificações** e permita.

Deixe a janela preta aberta: é ela que lembra você na hora certa. Com o computador
desligado ou a janela fechada, os lembretes esperam até você abrir de novo.

## Rodar (desenvolvedores)

```bash
npm install
npm start            # http://localhost:3000
npm test             # 16 testes (fuso, recorrência, parser, política, motor ponta a ponta)
```

Na primeira execução, as chaves VAPID e o segredo são gerados em `data/keys.json`. **Guarde esse arquivo**: se as chaves mudarem, todas as inscrições de push deixam de valer. Em produção, prefira variáveis de ambiente:

| Variável | Uso |
|---|---|
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` | chaves Web Push (`npx web-push generate-vapid-keys`) |
| `VAPID_SUBJECT` | `mailto:` ou URL de contato do responsável (exigido pelos serviços de push) |
| `APP_SECRET` | assina os tokens das ações de notificação |
| `PORT`, `DATA_DIR`, `DB_FILE`, `TICK_MS` | porta, pasta de dados, SQLite, intervalo do agendador (padrão 30 s) |

**Push exige HTTPS** (exceto em `localhost`). Publique atrás de um proxy com TLS (Caddy, Nginx, Fly.io, Render…). Rode **um único processo**, porque o agendador fica dentro do servidor (veja "Escalar" abaixo).

## Arquitetura

```
server/
  engine.js      motor: tarefas → ocorrências → jobs → entrega; ações do usuário
  policy.js      anti-excesso: agrupa, prioriza, modo silencioso, orçamento, recuo
  messages.js    textos contextuais em pt-BR (sem culpa, um passo por vez)
  recurrence.js  diária, dias úteis, dias da semana, mensal, a cada N dias/semanas
  time.js        fuso horário via Intl (inclusive horário de verão)
  capture.js     "deixe comigo": "ligar pro cliente amanhã" → lembrete amanhã 09:00
  channels/      canais de entrega (webpush hoje; FCM/APNs depois)
  db.js          SQLite (node:sqlite)
  app.js         API HTTP + arquivos estáticos
public/
  sw.js          Service Worker: push, ações, troca de inscrição, cache offline
  app.js         PWA (Hoje, Tirar da cabeça, Nova tarefa, Tarefas, Ajustes, tela "Agora")
```

**Modelo.** A *tarefa* é o modelo (com recorrência). Cada dia dela vira uma *ocorrência*, que tem estado próprio: pendente, em andamento ou feita. Cada ocorrência gera *jobs* agendados em UTC (início, pré-alerta, saída, cutucada, oferta de novo horário). O texto da notificação é montado **na hora do envio**, para refletir o estado atual: o sistema nunca lembra do que já foi feito.

**Fuso horário.** Horários são "de parede" (14:00 no fuso do usuário). O navegador envia `X-Timezone` e, se o usuário viajar, os horários futuros são recalculados.

**Ações sem abrir o app.** Cada notificação leva um token HMAC válido só para aquela notificação. O Service Worker chama `POST /api/notification-action` com ele. Um toque no corpo da notificação abre a tela **Agora**, com todas as ações disponíveis.

## O que cada requisito virou

| # | Requisito | Implementação |
|---|---|---|
| 1 | Lembrete com ações | `🔔 Hora de pagar conta de energia.` / `Você reservou 10 minutos para isso.` / FAZER AGORA · ADIAR 15 MIN · CONCLUÍDO |
| 2 | Contextual | usa título, "próximo passo concreto", duração e horário de saída; nunca "você tem uma tarefa pendente" |
| 3 | Início de tarefa | tipo **Foco**: `🧠 Hora de começar. Seu único objetivo agora é estudar Python por 25 minutos.` COMEÇAR inicia uma sessão de foco |
| 4 | Pré-alerta | tipo **Compromisso**: `⏰ Em 30 minutos: Consulta médica — 20:00. Você precisa sair às 19:30.` Com tempo de deslocamento, também avisa "Daqui a 15 minutos você precisa sair" e "Hora de sair" |
| 5 | Não iniciada | +20 min: `Você tinha planejado fazer isso às 15h. Quer tentar agora ou prefere reorganizar?` +90 min: `Tudo bem. Seu dia mudou. Quer que eu encontre outro horário?` (ENCONTRAR HORÁRIO procura um espaço livre no dia) |
| 6 | Hiperfoco | aos 90 min (configurável), notificação **silenciosa**: PAUSAR / CONTINUAR |
| 7 | Desaceleração | 22:30 (configurável). REGISTRAR abre a captura, que salva direto para amanhã |
| 8 | "Deixe comigo" | interpreta a frase, mostra "Vou lembrar você amanhã às 9h. Pode ser?" e cria o lembrete após a confirmação |
| 9 | Recorrência | diária, dias úteis, dias específicos (seg/qua/sex), mensal, a cada N dias |
| 10 | Quantidade | ver "Política anti-excesso" abaixo |
| 11 | Interativas | botões nativos quando o sistema suporta; a tela "Agora" cobre as plataformas sem botões |
| 12 | Conversa | todos os textos em `messages.js`; um teste garante que não aparecem "atrasada", "falhou" nem "pendente" |
| 13 | Personalização | horário silencioso (com exceção para o que é importante), intensidade (leve/normal/intensa), 6 categorias, horários e durações |
| 14 | Uma coisa por vez | `🎯 Próximo passo: Responder o cliente João. Depois cuidamos do restante.` Ao concluir, o sistema sugere o próximo passo |
| 15 | Tecnologia | Web Push + VAPID, Service Worker, permissões, entrega em segundo plano, ações, agendamento persistente, fuso, recorrência |

### Política anti-excesso (`policy.js`)

- **Lembretes que o usuário pediu nunca são descartados.** No máximo são agrupados ou adiados alguns minutos.
- **Várias coisas na mesma hora viram uma notificação só**, com a mais importante na frente (compromisso → importante → prioridade → horário).
- Se o usuário ainda não respondeu à última chamada, a próxima espera alguns minutos e depois sai agrupada.
- As notificações que o sistema manda por conta própria (cutucadas, resumo da manhã, próximo passo) têm **orçamento diário** (leve 3 / normal 8 / intensa 20) e **intervalo mínimo** entre elas.
- **Recuo automático:** depois de 4 notificações seguidas ignoradas, as cutucadas param até o usuário interagir de novo.
- **Durante uma sessão de foco**, as outras tarefas esperam o fim da sessão.
- **Modo silencioso:** lembretes ficam para o fim do período, cutucadas são descartadas, e compromissos e tarefas importantes passam (se o usuário permitir).
- **Resumo da manhã** só quando o dia está cheio (3 ou mais coisas): `📋 Você tem 3 coisas importantes hoje. Vamos começar pela primeira?`
- Notificações sobre a mesma ocorrência usam a mesma `tag`/`topic`: a nova substitui a antiga em vez de empilhar.

## Plataformas: o que funciona onde

| Plataforma | Push em segundo plano | Botões na notificação |
|---|---|---|
| Android (Chrome/Edge/Samsung) | ✅ | ✅ (até 2–3) |
| Windows/macOS/Linux (Chrome, Edge) | ✅ (com o navegador aberto em segundo plano) | ✅ (2) |
| Firefox desktop/Android | ✅ | ❌ → tela "Agora" |
| Safari macOS 16+ | ✅ | ❌ → tela "Agora" |
| **iPhone/iPad (iOS 16.4+)** | ✅ **só com o app adicionado à Tela de Início** | ❌ → tela "Agora" |

Quando há limite de botões, ficam os mais úteis para resolver sem abrir o app. Exemplo: um lembrete mostra "ADIAR 15 MIN · CONCLUÍDO". No iPhone, o app explica o passo a passo da instalação antes de pedir permissão.

## Próximos passos

- **App nativo (iOS/Android):** implemente `channels/fcm.js` e `channels/apns.js` com a mesma interface `send(device, payload, opts)`. A tabela `devices` já guarda o canal de cada aparelho, e o payload já é neutro: `{title, body, actions[{action,title,rank}], data}`. No nativo, as ações viram categorias do iOS e `NotificationCompat.Action` do Android, inclusive com resposta em texto para "tirar da cabeça" direto da notificação.
- **Escalar:** troque o SQLite por Postgres e rode o `tick()` num worker separado (com `SELECT … FOR UPDATE SKIP LOCKED`).
- **Localização e calendário:** o campo `travel_min` já calcula o horário de saída. Uma integração de rotas só precisa preencher esse valor.
- **Contas:** hoje cada aparelho cria uma conta anônima com token. Um login permite juntar vários aparelhos na mesma conta (o servidor já entrega para todos os aparelhos do usuário).
