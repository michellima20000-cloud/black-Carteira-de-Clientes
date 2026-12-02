# WhatsApp via gateway Evolution Go

Este documento explica como usar o **Evolution Go** como provedor de WhatsApp
Web (QR Code) no Carteira de Clientes — a mesma abordagem do projeto
`zap-crm-br`, que **não** usa Baileys: o pareamento acontece dentro de um
gateway auto-hospedado e o backend só fala HTTP com ele.

## Como os provedores se comparam

| | Baileys (padrão) | Evolution Go |
|---|---|---|
| Onde o WhatsApp fica conectado | dentro do backend (processo Node) | no gateway (container próprio) |
| Infra extra | nenhuma | 1 container + Postgres (o gateway) |
| Sobrevive a deploy do backend | sim (credenciais no Postgres) | sim (a sessão fica no gateway) |
| Reconexão após queda | automática no backend | automática no gateway |
| Envio de mensagem | socket direto | `POST /send/text` |
| Mensagens recebidas | evento do socket | webhook `POST /whatsapp/evolution/webhook/:secret` |

Ambos expõem a **mesma API HTTP** para o frontend (`/whatsapp/qr`,
`/whatsapp/qr/start`, `/whatsapp/qr/pair`, `/whatsapp/qr/disconnect`), então
nenhuma tela muda ao trocar de provedor.

## 1. Subir o gateway Evolution Go

O gateway oficial (`evoapicloud/evolution-go`) é um container Go que precisa
de Postgres para guardar a sessão do WhatsApp. Um exemplo mínimo:

```yaml
services:
  evolution:
    image: evoapicloud/evolution-go:latest
    restart: unless-stopped
    ports:
      - '8080:8080'
    environment:
      SERVER_URL: http://0.0.0.0:8080
      SERVER_PORT: '8080'
      AUTHENTICATION_API_KEY: ${EVOLUTION_GLOBAL_API_KEY}
      DATABASE_ENABLED: 'true'
      DATABASE_CONNECTION_URI: postgresql://evolution:senha@postgres:5432/evolution
      DATABASE_CONNECTION_NAME: evolution
      # Grava os arquivos da sessão em disco persistente
      STORE_MESSAGES: 'false'
    volumes:
      - evolution-data:/evolution
    depends_on:
      - postgres

  postgres:
    image: postgres:16-alpine
    restart: unless-stopped
    environment:
      POSTGRES_USER: evolution
      POSTGRES_PASSWORD: senha
      POSTGRES_DB: evolution
    volumes:
      - evolution-db:/var/lib/postgresql/data

volumes:
  evolution-data:
  evolution-db:
```

Depois de subir, confira:

```bash
curl http://SEU_GATEWAY:8080/            # deve responder
curl http://SEU_GATEWAY:8080/swagger/index.html
```

> O gateway precisa de **URL pública** (o backend registra o webhook nele) e
> de **disco persistente**: sem volume, a sessão do WhatsApp se perde a cada
> restart do container.

## 2. Configurar o backend

No Render (ou no `.env` local):

```
WHATSAPP_PROVIDER=evolution
EVOLUTION_API_URL=https://evo.seudominio.com.br
EVOLUTION_GLOBAL_API_KEY=<a mesma chave de AUTHENTICATION_API_KEY do gateway>
EVOLUTION_WEBHOOK_PUBLIC_URL=https://black-carteira-de-clientes.onrender.com
```

Regras:

- `EVOLUTION_API_URL` sem barra no final.
- `EVOLUTION_WEBHOOK_PUBLIC_URL` deve apontar para a API pública. Sem ela o
  backend usa `API_BASE_URL`; se nenhuma das duas existir, o pareamento é
  bloqueado com a mensagem `WHATSAPP_EVOLUTION_NO_WEBHOOK_URL`.
- Se `WHATSAPP_PROVIDER=evolution` mas faltarem `EVOLUTION_API_URL` ou
  `EVOLUTION_GLOBAL_API_KEY`, o backend **cai para o Baileys** e registra um
  aviso no log (o WhatsApp continua funcionando).

## 3. Fluxo de pareamento

1. O usuário abre **Conectar WhatsApp → QR Code** e clica em *Gerar QR Code*.
2. O backend chama `POST /instance/create` no gateway (com a chave global) e
   guarda o token da instância criptografado no Postgres
   (tabela `evolution_instances`).
3. O backend chama `POST /instance/connect` registrando o webhook
   `https://<api>/whatsapp/evolution/webhook/<segredo>` e os eventos
   `MESSAGE`, `SEND_MESSAGE`, `READ_RECEIPT`, `CONNECTION` e `QRCODE`.
4. O frontend faz polling de `GET /whatsapp/qr`; o backend lê
   `GET /instance/qr` no gateway (com cache de 15s, porque cada leitura leva
   ~3s) e devolve o QR Code.
5. Depois do escaneamento, `GET /instance/status` devolve
   `connected: true` e `loggedIn: true` → a tela mostra *Conectado*.
6. As mensagens recebidas chegam no webhook do gateway, são normalizadas
   (`src/modules/whatsapp/evolution/evolution-payload.ts`) e gravadas na
   conversa pelo mesmo `TenantStore` usado pelo Baileys.
7. O envio de mensagem usa `POST /send/text` com o token da instância.

Alternativa ao QR: **Gerar código de pareamento** na mesma tela — o backend
chama `POST /instance/pair` e devolve o código de 8 dígitos para digitar no
celular (`Aparelhos conectados → Conectar com número de telefone`).

## 4. O que o backend guarda

Tabela `evolution_instances` (uma linha por conta):

| Coluna | Conteúdo |
|---|---|
| `accountId` | dono da instância |
| `remoteInstanceId` / `remoteInstanceName` | identificadores no gateway |
| `instanceTokenEncrypted` | token da instância (AES-256-GCM) |
| `webhookSecretEncrypted` | segredo do webhook (AES-256-GCM) |
| `status` / `phoneNumber` | estado e número conectado |

A tabela é criada pela migration `20261202000000_add_evolution_instances` e
também pelo *schema guard* (`src/shared/db/schema-guard.ts`), que roda no boot
da API — importante porque o Render nem sempre executa `prisma migrate deploy`.

## 5. Diagnóstico

```bash
curl https://black-carteira-de-clientes.onrender.com/health | jq
```

- `provider: "evolution"` no log de boot confirma que o gateway foi escolhido.
- `WHATSAPP_EVOLUTION_NOT_CONFIGURED` → faltam `EVOLUTION_API_URL` ou
  `EVOLUTION_GLOBAL_API_KEY`.
- `WHATSAPP_EVOLUTION_NO_WEBHOOK_URL` → falta `EVOLUTION_WEBHOOK_PUBLIC_URL`.
- 401/403 do gateway → a `EVOLUTION_GLOBAL_API_KEY` não bate com a do
  container.

## Referência

- Projeto de referência: `brunopelatieri/zap-crm-br`
  (`src/lib/evolution/*` e `src/app/api/channels/evolution/*`).
- Gateway: [Evolution API / Evolution Go](https://evolution-api.com).
