# Módulo WhatsApp & Atendimento Humano

Implementado na **Fase 5**:

- **Conversas e Atendimento**:
  - `GET /conversations`: listagem paginada com filtros por status (`BOT`, `AGUARDANDO_HUMANO`, `EM_ATENDIMENTO`, `FINALIZADA`), atendente (`assignedUserId`), cliente e busca.
  - `GET /conversations/:id`: detalhes da conversa com cliente e responsável.
  - `GET /conversations/:id/messages`: histórico ordenado de mensagens.
  - `POST /conversations/:id/messages`: atendente envia mensagem (`OUTBOUND`), atualiza a conversa e enfileira em `outgoing-messages`.
  - `PATCH /conversations/:id/status`: transição de estado da conversa.
  - `PATCH /conversations/:id/assign`: atribuição ou transferência para atendente da conta.

- **Respostas Rápidas (`QuickReply`)**:
  - `GET /quick-replies`: listagem de respostas rápidas por tenant.
  - `POST /quick-replies`: cadastro com gatilho e texto.
  - `PATCH /quick-replies/:id`: edição.
  - `DELETE /quick-replies/:id`: exclusão (`OWNER` ou `ADMIN`).

- **Blocklist**:
  - `GET /blocklist`: números bloqueados da conta.
  - `POST /blocklist`: inclusão de telefone bloqueado com motivo.
  - `DELETE /blocklist/:id`: remoção da blocklist.

- **Webhooks**:
  - `GET /webhooks/whatsapp/:accountId`: handshake de validação do Meta Cloud API (`hub.challenge`).
  - `POST /webhooks/whatsapp/:accountId`: recebimento de mensagens inbound, idempotência por `externalId`, checagem de blocklist, criação/atualização de cliente e conversa e enfileiramento em `incoming-messages`.

- **Conexão do WhatsApp (`WhatsappConfig`)**:
  - `GET /whatsapp/config`: status da conexão, URL do webhook, telefone, Phone Number ID e o verify token (apenas OWNER/ADMIN). O access token nunca é devolvido — apenas uma dica mascarada (`••••1234`).
  - `PUT /whatsapp/config`: salva/atualiza número, Phone Number ID, access token e verify token (OWNER/ADMIN). O token e o verify token são criptografados com AES-256-GCM antes de ir para o banco.
  - `POST /whatsapp/config/test`: valida o access token contra a Graph API da Meta (OWNER/ADMIN).
  - `DELETE /whatsapp/config`: desconecta o WhatsApp da conta (OWNER/ADMIN).
  - O handshake do webhook compara o `hub.verify_token` com o valor descriptografado, aceitando também configurações legadas em texto puro.

- **WhatsApp Web por QR Code (`WhatsappSessionManager`)**:
  - `GET /whatsapp/qr`: estado da sessão (QR Code, status, número, persistência) + o provedor ativo.
  - `POST /whatsapp/qr/start`: inicia a sessão e devolve o QR Code (não reinicia uma sessão já ativa — o QR em uso não é invalidado).
  - `POST /whatsapp/qr/refresh`: gera um QR Code novo.
  - `POST /whatsapp/qr/pair`: código de pareamento de 8 dígitos (alternativa ao QR Code, para quem não consegue usar a câmera).
  - `POST /whatsapp/qr/disconnect`: encerra a sessão e apaga as credenciais (OWNER/ADMIN).
  - As credenciais (Baileys) são gravadas criptografadas no Postgres (`whatsapp_sessions`), então o QR não precisa ser lido de novo a cada deploy.

- **Provedor alternativo: gateway Evolution Go** (`src/modules/whatsapp/evolution/`):
  - Mesmo contrato HTTP do QR Code, com o pareamento acontecendo no gateway (abordado do projeto `zap-crm-br`).
  - `POST /whatsapp/evolution/webhook/:secret`: mensagens inbound do gateway.
  - Ativado com `WHATSAPP_PROVIDER=evolution` + `EVOLUTION_API_URL` + `EVOLUTION_GLOBAL_API_KEY`.
  - Detalhes, docker-compose do gateway e diagnóstico: `docs/whatsapp-evolution.md`.
